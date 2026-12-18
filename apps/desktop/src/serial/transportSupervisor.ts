import { V2CtrlOp } from "../protocol/framingV2.js";
import { isControllerInputReportFailure } from "../protocol/timing.js";
import type { ProgressUpdate, SenderControls } from "../types.js";
import {
  findMatchingPort,
  listPortInfos,
  preferSerialPath,
  type SerialPortHardwareIdentity,
  type SerialPortInfo,
} from "./listPorts.js";
import {
  SerialBtLinkError,
  SerialCommandSession,
  SerialDisconnectedError,
  SerialLinkStallError,
  type SerialSessionOptions,
  type TransportMetricsSnapshot,
} from "./sender.js";

export type SupervisorState =
  | "DISCONNECTED"
  | "PROBING"
  | "READY"
  | "STREAMING"
  | "RECONNECTING"
  | "RESYNCING"
  | "FAILED";

export interface SupervisorSnapshot {
  state: SupervisorState;
  portPath: string | null;
  hardwareKey: string | null;
  reconnectAttempts: number;
  totalReconnects: number;
  lastError: string | null;
  metrics: TransportMetricsSnapshot | null;
}

export interface TransportSupervisorOptions {
  listPorts?: () => Promise<SerialPortInfo[]>;
  sessionOptions?: SerialSessionOptions;
  reconnectGraceMs?: number;
  reconnectBackoffBaseMs?: number;
  reconnectBackoffMaxMs?: number;
  drainWaitTimeoutMs?: number;
  onStateChange?: (snapshot: SupervisorSnapshot) => void;
  onMetrics?: (metrics: TransportMetricsSnapshot) => void;
  onDeviceLine?: (line: string) => void;
}

export interface SupervisedSendOptions {
  path: string;
  baudRate: number;
  ackTimeoutMs: number;
  retries: number;
  existingSession?: SerialCommandSession | null;
  sessionOptions?: SerialSessionOptions;
  hardwareIdentity?: SerialPortHardwareIdentity;
  onProgress?: (progress: ProgressUpdate) => Promise<void> | void;
  onDeviceLine?: (line: string) => void;
  onMetrics?: (metrics: TransportMetricsSnapshot) => void;
  onStateChange?: (snapshot: SupervisorSnapshot) => void;
}

function sleepAbortable(ms: number, shouldAbort: () => boolean): Promise<void> {
  if (ms <= 0 || shouldAbort()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const poll = () => {
      if (shouldAbort()) {
        resolve();
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        resolve();
        return;
      }
      setTimeout(poll, Math.min(remaining, 25));
    };
    setTimeout(poll, Math.min(ms, 25));
  });
}

function isRecoverableTransportError(error: unknown): boolean {
  if (
    error instanceof SerialDisconnectedError ||
    error instanceof SerialLinkStallError ||
    error instanceof SerialBtLinkError
  ) {
    return true;
  }

  if (isControllerInputReportFailure(error)) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /liveness timeout|disconnected|closed|ENOENT|EIO|ENXIO|Timed out waiting for ACK|session changed|port is not open|not open/iu.test(
    message,
  );
}

export class TransportSupervisor implements SenderControls {
  private stateValue: SupervisorState = "DISCONNECTED";
  private session: SerialCommandSession | null = null;
  private currentPortPath: string | null = null;
  private hardwareIdentity: SerialPortHardwareIdentity | null = null;
  private reconnectAttempts = 0;
  private totalReconnects = 0;
  private lastError: string | null = null;
  private paused = false;
  private stopped = false;

  private readonly listPortsFn: () => Promise<SerialPortInfo[]>;
  private readonly reconnectGraceMs: number;
  private readonly reconnectBackoffBaseMs: number;
  private readonly reconnectBackoffMaxMs: number;
  private readonly drainWaitTimeoutMs: number;

  constructor(private readonly options: TransportSupervisorOptions = {}) {
    this.listPortsFn = options.listPorts ?? listPortInfos;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 60_000;
    this.reconnectBackoffBaseMs = options.reconnectBackoffBaseMs ?? 250;
    this.reconnectBackoffMaxMs = options.reconnectBackoffMaxMs ?? 4_000;
    this.drainWaitTimeoutMs = options.drainWaitTimeoutMs ?? 5_000;
  }

  get state(): SupervisorState {
    return this.stateValue;
  }

  getSession(): SerialCommandSession | null {
    return this.session;
  }

  detachSession(): SerialCommandSession | null {
    const current = this.session;
    this.session = null;
    return current;
  }

  snapshot(): SupervisorSnapshot {
    return {
      state: this.stateValue,
      portPath: this.currentPortPath,
      hardwareKey: this.hardwareIdentity?.hardwareKey ?? null,
      reconnectAttempts: this.reconnectAttempts,
      totalReconnects: this.totalReconnects,
      lastError: this.lastError,
      metrics: this.session?.getMetrics() ?? null,
    };
  }

  pause(): void {
    this.paused = true;
    if (this.session?.protocolVersion === 2 && this.session.isConnected) {
      void this.session.sendControlOp(V2CtrlOp.PAUSE);
    }
  }

  resume(): void {
    this.paused = false;
    if (this.session?.protocolVersion === 2 && this.session.isConnected) {
      void this.session.sendControlOp(V2CtrlOp.RESUME);
    }
  }

  stop(): void {
    this.paused = false;
    this.stopped = true;
    const active = this.session;
    if (active?.protocolVersion === 2 && active.isConnected) {
      void active.sendControlOp(V2CtrlOp.ABORT);
      return;
    }
    void active?.close().catch(() => undefined);
  }

  forceStop(): void {
    this.stop();
  }

  async close(): Promise<void> {
    this.stopped = true;
    const active = this.session;
    this.session = null;
    await active?.close().catch(() => undefined);
    this.setState("DISCONNECTED");
  }

  private setState(
    nextState: SupervisorState,
    sendCallbacks?: { onStateChange?: (snapshot: SupervisorSnapshot) => void },
  ): void {
    this.stateValue = nextState;
    const snap = this.snapshot();
    this.options.onStateChange?.(snap);
    sendCallbacks?.onStateChange?.(snap);
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.paused && !this.stopped) {
      await sleepAbortable(25, () => this.stopped || !this.paused);
    }
  }

  private async captureHardwareIdentity(
    requestedPath: string,
    explicit?: SerialPortHardwareIdentity,
  ): Promise<SerialPortHardwareIdentity | null> {
    let identity = explicit;
    if (!identity) {
      try {
        const ports = await this.listPortsFn();
        identity = ports.find((port) => preferSerialPath(port.path) === requestedPath);
      } catch {
        // The selected path is usable for the initial connection only.
        return null;
      }
    }
    return identity?.serialNumber?.trim() || identity?.pnpId?.trim() || identity?.locationId?.trim()
      ? identity
      : null;
  }

  private async resolvePortPathForReconnect(): Promise<string | null> {
    if (!this.hardwareIdentity) {
      return null;
    }

    try {
      const ports = await this.listPortsFn();
      const matched = findMatchingPort(ports, this.hardwareIdentity);
      if (matched) {
        this.hardwareIdentity = matched;
        this.currentPortPath = matched.path;
        return matched.path;
      }
      return null;
    } catch {
      return null;
    }
  }

  async send(commands: string[], sendOptions: SupervisedSendOptions): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.currentPortPath = preferSerialPath(sendOptions.path);
    this.hardwareIdentity = await this.captureHardwareIdentity(
      this.currentPortPath,
      sendOptions.hardwareIdentity,
    );

    const logLine = (line: string) => {
      this.options.onDeviceLine?.(line);
      sendOptions.onDeviceLine?.(line);
    };
    const emitMetrics = (metrics: TransportMetricsSnapshot) => {
      this.options.onMetrics?.(metrics);
      sendOptions.onMetrics?.(metrics);
    };

    const createSession = (
      portPath: string,
      overrideOptions: Partial<SerialSessionOptions> = {},
    ): SerialCommandSession => {
      const merged: SerialSessionOptions = {
        ...this.options.sessionOptions,
        ...sendOptions.sessionOptions,
        ...overrideOptions,
        onMetrics: (metrics) => {
          this.options.sessionOptions?.onMetrics?.(metrics);
          sendOptions.sessionOptions?.onMetrics?.(metrics);
          emitMetrics(metrics);
        },
        onDeviceEvent: (line) => {
          this.options.sessionOptions?.onDeviceEvent?.(line);
          sendOptions.sessionOptions?.onDeviceEvent?.(line);
          logLine(line);
        },
      };
      const nextSession = new SerialCommandSession(portPath, sendOptions.baudRate, merged);
      nextSession.setReconnectCount(this.totalReconnects);
      return nextSession;
    };

    let completedCount = 0;
    let lastKnownSessionId: string | undefined;
    let lastKnownV2Baud: number | undefined;
    let seqOffsetForMainBatch = 0;

    // Initial open (or adopt existing healthy session on the same port & configured baud)
    const reusable = sendOptions.existingSession;
    if (
      reusable &&
      reusable.isConnected &&
      reusable.portPath === this.currentPortPath &&
      reusable.baudRate === sendOptions.baudRate
    ) {
      this.session = reusable;
      this.session.setReconnectCount(this.totalReconnects);
      logLine(
        `INFO serial_session=reuse port=${this.currentPortPath} baud=${reusable.activeBaudRate} proto=${reusable.protocolVersion}`,
      );
    } else {
      this.setState("PROBING", sendOptions);
      this.session = createSession(this.currentPortPath);
      await this.session.open(logLine);
    }
    lastKnownSessionId = this.session.currentSessionId;
    if (this.session.protocolVersion === 2) {
      lastKnownV2Baud = this.session.activeBaudRate;
    }
    this.setState("READY", sendOptions);

    while (completedCount < commands.length && !this.stopped) {
      const session = this.session;
      if (!session || !session.isConnected) {
        throw new SerialDisconnectedError("Supervisor session missing.");
      }

      const batchStartIndex = completedCount;
      const remaining = commands.slice(batchStartIndex);
      seqOffsetForMainBatch = session.currentSequence - 1;
      lastKnownSessionId = session.currentSessionId;
      if (session.protocolVersion === 2) {
        lastKnownV2Baud = session.activeBaudRate;
      }

      this.setState("STREAMING", sendOptions);

      try {
        await session.send(remaining, {
          ackTimeoutMs: sendOptions.ackTimeoutMs,
          retries: sendOptions.retries,
          onProgress: async ({ index, command }) => {
            const absoluteCompleted = batchStartIndex + index;
            if (absoluteCompleted > completedCount) {
              completedCount = absoluteCompleted;
              await sendOptions.onProgress?.({
                index: completedCount,
                total: commands.length,
                command,
              });
            }
          },
          onDeviceLine: logLine,
          onMetrics: emitMetrics,
          beforeCommand: () => this.waitWhilePaused(),
          shouldStop: () => this.stopped,
        });

        if (this.stopped) {
          throw new Error("Execution stopped.");
        }

        this.setState("READY", sendOptions);
        return;
      } catch (error) {
        if (error instanceof Error && error.message === "Execution stopped.") {
          this.setState("READY", sendOptions);
          throw new Error("Execution stopped.");
        }

        const reason = error instanceof Error ? error.message : String(error);
        const btFailure = error instanceof SerialBtLinkError || isControllerInputReportFailure(error);

        // A Bluetooth reconnect or a reboot does not re-center the game's cursor.
        // Only a live, unchanged USB session has a trustworthy position.
        if (btFailure || (session.protocolVersion === 1 && isRecoverableTransportError(error))) {
          this.lastError = `${reason} 请重新进入绘图页，确认光标居中、画笔和色盘已复位后再继续。`;
          this.setState("FAILED", sendOptions);
          throw new Error(this.lastError, { cause: error });
        }
        if (this.stopped || !isRecoverableTransportError(error)) {
          this.lastError = reason;
          this.setState("FAILED", sendOptions);
          throw error;
        }

        if (!this.hardwareIdentity) {
          if (session.isConnected) await session.sendControlOp(V2CtrlOp.ABORT);
          this.lastError = "无法确认原设备身份，请检查设备已停笔，重新选择串口后再继续。";
          this.setState("FAILED", sendOptions);
          throw new Error(this.lastError, { cause: error });
        }

        // Enter RECONNECTING state and attempt transparent recovery within grace window.
        this.lastError = reason;
        this.setState("RECONNECTING", sendOptions);
        logLine(
          `WARN supervisor=reconnecting completed=${completedCount}/${commands.length} reason=${reason}`,
        );

        const caps = session.currentCapabilities;
        const timeouts = session.pendingTimeouts();
        const priorAccepted = session.lastAckedSeq;
        await session.close({ preserveDeviceSession: true });
        this.session = null;

        const deadline = Date.now() + this.reconnectGraceMs;
        let delayMs = this.reconnectBackoffBaseMs;
        let reconnectedSession: SerialCommandSession | null = null;

        while (!this.stopped && Date.now() < deadline) {
          this.reconnectAttempts += 1;

          const candidatePath = await this.resolvePortPathForReconnect();
          if (candidatePath) {
            const candidate = createSession(candidatePath, {
              ...(lastKnownSessionId ? { resumeSessionId: lastKnownSessionId } : {}),
              ...(lastKnownV2Baud ? { resumeV2Baud: lastKnownV2Baud } : {}),
              ...(caps ? { resumeCapabilities: caps } : {}),
            });
            try {
              await candidate.open(logLine);
              reconnectedSession = candidate;
              break;
            } catch (openError) {
              await candidate.close().catch(() => undefined);
              const openMsg = openError instanceof Error ? openError.message : String(openError);
              logLine(
                `WARN supervisor=reconnect_attempt_failed attempt=${this.reconnectAttempts} port=${candidatePath} reason=${openMsg}`,
              );
            }
          } else {
            logLine(
              `WARN supervisor=port_not_found attempt=${this.reconnectAttempts} hardwareKey=${this.hardwareIdentity?.hardwareKey ?? "-"}`,
            );
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            break;
          }
          await sleepAbortable(Math.min(delayMs, remainingMs), () => this.stopped);
          delayMs = Math.min(this.reconnectBackoffMaxMs, delayMs * 2);
        }

        if (this.stopped) {
          await reconnectedSession?.close({ preserveDeviceSession: true });
          throw new Error("串口已断开，无法确认设备已经停笔，请检查原设备。");
        }

        if (!reconnectedSession) {
          this.setState("FAILED", sendOptions);
          throw new SerialDisconnectedError(
            `Auto-reconnect timed out after ${this.reconnectGraceMs}ms: ${reason} 未确认停笔，请检查原设备。`,
          );
        }

        this.totalReconnects += 1;
        reconnectedSession.setReconnectCount(this.totalReconnects);
        this.session = reconnectedSession;
        this.currentPortPath = reconnectedSession.portPath;
        this.setState("RESYNCING", sendOptions);

        const current = reconnectedSession;
        const isOriginalSession = () =>
          current.protocolVersion === 2 &&
          current.lastObservedDeviceSessionId === lastKnownSessionId;
        const requireManualResume = async (): Promise<never> => {
          if (isOriginalSession()) {
            await current.sendControlOp(V2CtrlOp.ABORT);
          } else {
            await current.close({ preserveDeviceSession: true });
          }
          this.lastError = "无法确认原绘制进度。请检查设备已停笔，重新进入绘图页，确认光标居中、画笔和色盘已复位后再继续。";
          this.setState("FAILED", sendOptions);
          throw new Error(this.lastError);
        };
        if (!isOriginalSession() || current.btState !== "READY") {
          return requireManualResume();
        }

        // Drain the accepted prefix. Never give a new sequence to an accepted command.
        const accepted = current.lastAckedSeq;
        const confirmed = seqOffsetForMainBatch + completedCount - batchStartIndex;
        // A previous ACK rolling back means the board flushed commands while USB was down.
        if (
          current.lastExecutedSeq < confirmed ||
          accepted < priorAccepted ||
          accepted >= session.currentSequence
        ) {
          return requireManualResume();
        }
        // A long POLY or palette edit can exceed the default drain timeout on its own.
        const nextDeadline = () =>
          Date.now() + Math.max(this.drainWaitTimeoutMs, timeouts.get(current.lastExecutedSeq + 1) ?? 0);
        let deadlineWithoutProgress = nextDeadline();
        while (current.lastExecutedSeq < accepted) {
          if (this.stopped) {
            await current.abortAndConfirm();
            throw new Error("Execution stopped.");
          }
          if (this.paused) {
            await this.waitWhilePaused();
            deadlineWithoutProgress = nextDeadline();
            continue;
          }
          const prior = current.lastExecutedSeq;
          const pong = await current.ping();
          if (!pong || !isOriginalSession() || current.btState !== "READY" || pong.ackedSeq !== accepted) {
            return requireManualResume();
          }
          if (pong.execSeq > prior) deadlineWithoutProgress = nextDeadline();
          if (Date.now() >= deadlineWithoutProgress) return requireManualResume();
          if (pong.execSeq < accepted) await sleepAbortable(40, () => this.stopped);
        }
        if (current.lastExecutedSeq !== accepted) return requireManualResume();
        const drainedEnd = batchStartIndex + accepted - seqOffsetForMainBatch;
        current.syncAfterHotResume(session, commands.slice(completedCount, drainedEnd));
        while (completedCount < drainedEnd) {
          completedCount += 1;
          await sendOptions.onProgress?.({
            index: completedCount,
            total: commands.length,
            command: commands[completedCount - 1]!,
          });
        }
        logLine(
          `INFO supervisor=hot_resync_ok port=${current.portPath} completed=${completedCount}/${commands.length} next_seq=${current.currentSequence}`,
        );
      }
    }
    if (this.stopped) throw new Error("Execution stopped.");
    this.setState("READY", sendOptions);
  }
}
