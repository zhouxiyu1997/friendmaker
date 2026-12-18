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

export interface RecoveryPrefixResult {
  prefixCommands: string[];
  resumeCommandIndex?: number;
}

export interface TransportSupervisorOptions {
  listPorts?: () => Promise<SerialPortInfo[]>;
  sessionOptions?: SerialSessionOptions;
  reconnectGraceMs?: number;
  reconnectBackoffBaseMs?: number;
  reconnectBackoffMaxMs?: number;
  btReconnectTimeoutMs?: number;
  btPollIntervalMs?: number;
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
  buildRecoveryPrefix?: (completedCommandCount: number) => Promise<RecoveryPrefixResult> | RecoveryPrefixResult;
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
  private readonly btReconnectTimeoutMs: number;
  private readonly btPollIntervalMs: number;
  private readonly drainWaitTimeoutMs: number;

  constructor(private readonly options: TransportSupervisorOptions = {}) {
    this.listPortsFn = options.listPorts ?? listPortInfos;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 60_000;
    this.reconnectBackoffBaseMs = options.reconnectBackoffBaseMs ?? 250;
    this.reconnectBackoffMaxMs = options.reconnectBackoffMaxMs ?? 4_000;
    this.btReconnectTimeoutMs = options.btReconnectTimeoutMs ?? 15_000;
    this.btPollIntervalMs = options.btPollIntervalMs ?? 250;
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
    this.stopped = true;
    const active = this.session;
    if (active?.protocolVersion === 2 && active.isConnected) {
      void active
        .sendControlOp(V2CtrlOp.ABORT)
        .then((ack) => {
          if (!ack && this.session === active && active.isConnected) {
            return active.close().catch(() => undefined);
          }
          return undefined;
        })
        .catch(() => active.close().catch(() => undefined));
      return;
    }
    void active?.close().catch(() => undefined);
  }

  forceStop(): void {
    this.stopped = true;
    void this.session?.close().catch(() => undefined);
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
  ): Promise<SerialPortHardwareIdentity> {
    if (explicit) {
      return explicit;
    }

    const preferredPath = preferSerialPath(requestedPath);
    try {
      const ports = await this.listPortsFn();
      const matched = ports.find((port) => preferSerialPath(port.path) === preferredPath);
      if (matched) {
        return matched;
      }
    } catch {
      // Fall back to path-only identity if listing fails.
    }

    return { path: preferredPath };
  }

  private async resolvePortPathForReconnect(): Promise<string | null> {
    if (!this.hardwareIdentity) {
      return this.currentPortPath;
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
      return this.currentPortPath;
    }
  }

  private async ensureBtReadyAfterReconnect(
    session: SerialCommandSession,
    sendOptions: SupervisedSendOptions,
    logLine: (line: string) => void,
  ): Promise<void> {
    if (session.protocolVersion === 2 && session.btState === "READY") {
      return;
    }

    logLine(`WARN supervisor=bt_recover state=${session.btState} action=BT_RESET_LAST_PEER`);
    await session.send(["BT RESET LAST-PEER"], {
      ackTimeoutMs: Math.max(sendOptions.ackTimeoutMs, 20_000),
      retries: 1,
      onDeviceLine: logLine,
      shouldStop: () => this.stopped,
    });

    if (session.protocolVersion !== 2) {
      return;
    }

    const deadline = Date.now() + this.btReconnectTimeoutMs;
    while (!this.stopped && Date.now() < deadline) {
      const pong = await session.ping();
      if (pong && session.btState === "READY") {
        logLine("INFO supervisor=bt_ready");
        return;
      }
      await sleepAbortable(this.btPollIntervalMs, () => this.stopped);
    }

    if (this.stopped) {
      throw new Error("Execution stopped.");
    }

    throw new SerialBtLinkError("Bluetooth controller did not reach READY state during auto-recovery.");
  }

  async send(commands: string[], sendOptions: SupervisedSendOptions): Promise<void> {
    this.paused = false;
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
        if (this.stopped || (error instanceof Error && error.message === "Execution stopped.")) {
          this.setState("READY", sendOptions);
          throw new Error("Execution stopped.");
        }

        const reason = error instanceof Error ? error.message : String(error);
        const btFailure = error instanceof SerialBtLinkError || isControllerInputReportFailure(error);

        if (!isRecoverableTransportError(error)) {
          this.lastError = reason;
          this.setState("FAILED", sendOptions);
          throw error;
        }

        // Enter RECONNECTING state and attempt transparent recovery within grace window.
        this.lastError = reason;
        this.setState("RECONNECTING", sendOptions);
        logLine(
          `WARN supervisor=reconnecting completed=${completedCount}/${commands.length} reason=${reason}`,
        );

        const wasV2 = session.protocolVersion === 2;
        if (btFailure && wasV2 && session.isConnected) {
          // Clear queued commands cleanly before BT reset, keeping the link alive.
          await session.sendControlOp(V2CtrlOp.ABORT).catch(() => undefined);
        } else {
          await session.close().catch(() => undefined);
          this.session = null;
        }

        const deadline = Date.now() + this.reconnectGraceMs;
        let delayMs = this.reconnectBackoffBaseMs;
        let reconnectedSession: SerialCommandSession | null = null;

        while (!this.stopped && Date.now() < deadline) {
          this.reconnectAttempts += 1;

          // If BT failed on a still-open v2 session, reuse it directly.
          if (btFailure && this.session?.isConnected) {
            reconnectedSession = this.session;
            break;
          }

          const candidatePath = await this.resolvePortPathForReconnect();
          if (candidatePath) {
            const candidate = createSession(candidatePath, {
              ...(lastKnownSessionId ? { resumeSessionId: lastKnownSessionId } : {}),
              ...(lastKnownV2Baud ? { resumeV2Baud: lastKnownV2Baud } : {}),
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
          await reconnectedSession?.close().catch(() => undefined);
          throw new Error("Execution stopped.");
        }

        if (!reconnectedSession) {
          this.setState("FAILED", sendOptions);
          throw new SerialDisconnectedError(
            `Auto-reconnect timed out after ${this.reconnectGraceMs}ms: ${reason}`,
          );
        }

        this.totalReconnects += 1;
        reconnectedSession.setReconnectCount(this.totalReconnects);
        this.session = reconnectedSession;
        this.currentPortPath = reconnectedSession.portPath;
        this.setState("RESYNCING", sendOptions);

        const sameDeviceSession =
          !btFailure &&
          reconnectedSession.protocolVersion === 2 &&
          lastKnownSessionId !== undefined &&
          reconnectedSession.lastObservedDeviceSessionId === lastKnownSessionId &&
          reconnectedSession.btState === "READY";

        if (sameDeviceSession) {
          // Hot-resume: ESP32 stayed alive & BT stayed READY -> reconcile exec_seq/acked_seq with zero duplicates!
          const deviceExecSeq = reconnectedSession.lastExecutedSeq;
          let deviceAckedSeq = reconnectedSession.lastAckedSeq;

          const reconcileExecSeq = async (observedExecSeq: number) => {
            const absoluteExecuted = Math.min(
              commands.length,
              batchStartIndex + Math.max(0, observedExecSeq - seqOffsetForMainBatch),
            );
            while (completedCount < absoluteExecuted) {
              completedCount += 1;
              const cmd = commands[completedCount - 1] ?? "";
              await sendOptions.onProgress?.({
                index: completedCount,
                total: commands.length,
                command: cmd,
              });
            }
          };

          await reconcileExecSeq(deviceExecSeq);

          // Wait briefly for any commands already accepted into ESP32's ring buffer before disconnect to finish executing.
          const drainDeadline = Date.now() + this.drainWaitTimeoutMs;
          while (
            !this.stopped &&
            reconnectedSession.lastExecutedSeq < deviceAckedSeq &&
            Date.now() < drainDeadline
          ) {
            const pong = await reconnectedSession.ping();
            if (!pong) {
              break;
            }
            deviceAckedSeq = Math.max(deviceAckedSeq, pong.ackedSeq);
            await reconcileExecSeq(pong.execSeq);
            if (pong.execSeq >= deviceAckedSeq) {
              break;
            }
            await sleepAbortable(40, () => this.stopped);
          }

          // Start next sequence strictly after the highest sequence accepted by ESP32.
          const nextSeq = Math.max(deviceAckedSeq + 1, reconnectedSession.lastExecutedSeq + 1);
          // Re-instantiate session handle isn't needed; re-sync sequence directly via a tiny fresh wrapper?
          // Wait: SerialCommandSession starts at `initialSequence`, so we reopen only? No, keep the live port!
          // Let's advance sequence via a dedicated method on SerialCommandSession!
          reconnectedSession.syncSequenceAfterHotResume(nextSeq);
          logLine(
            `INFO supervisor=hot_resync_ok port=${reconnectedSession.portPath} completed=${completedCount}/${commands.length} next_seq=${nextSeq}`,
          );
          continue;
        }

        // Cold recovery: ESP32 rebooted OR BT link dropped -> ensure BT READY + run atomic cursor-rehome prefix!
        logLine(
          `INFO supervisor=cold_resync device_session=${reconnectedSession.lastObservedDeviceSessionId ?? "none"} expected=${lastKnownSessionId ?? "none"} bt=${reconnectedSession.btState}`,
        );
        // Fresh session id if device rebooted or was aborted on BT recovery.
        reconnectedSession.resetLogicalSession();
        await this.ensureBtReadyAfterReconnect(reconnectedSession, sendOptions, logLine);

        if (sendOptions.buildRecoveryPrefix) {
          const recovery = await sendOptions.buildRecoveryPrefix(completedCount);
          if (recovery.resumeCommandIndex !== undefined) {
            completedCount = Math.max(0, Math.min(commands.length, recovery.resumeCommandIndex));
          }
          if (recovery.prefixCommands.length > 0) {
            logLine(
              `INFO supervisor=running_recovery_prefix commands=${recovery.prefixCommands.length} resume_at=${completedCount}`,
            );
            await reconnectedSession.send(recovery.prefixCommands, {
              ackTimeoutMs: sendOptions.ackTimeoutMs,
              retries: sendOptions.retries,
              onDeviceLine: logLine,
              onMetrics: emitMetrics,
              beforeCommand: () => this.waitWhilePaused(),
              shouldStop: () => this.stopped,
            });
          }
        }
      }
    }
  }
}
