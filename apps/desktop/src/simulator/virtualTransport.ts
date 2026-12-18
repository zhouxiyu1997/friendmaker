import { EventEmitter } from "node:events";

import {
  CobsFrameDecoder,
  encodeAckWireFrame,
  encodeEventWireFrame,
  encodePongWireFrame,
  V2AckStatus,
  V2BtState,
  V2CtrlOp,
  V2ExecFlag,
  V2FrameType,
  V2_DEFAULT_QUEUE,
  V2_DEFAULT_WINDOW,
  type V2BtStateValue,
  type V2Frame,
} from "../protocol/framingV2.js";
import { parseSequencedFrame } from "../protocol/sequencing.js";
import type { SerialPortHardwareIdentity, SerialPortInfo } from "../serial/listPorts.js";
import type { SerialPortFactory, SerialPortLike } from "../serial/sender.js";
import { SimulatedDevice, type SimulatedDeviceOptions } from "./device.js";

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FaultInjectionConfig {
  seed?: number;
  txBitFlipRate?: number;
  rxBitFlipRate?: number;
  dropAckRate?: number;
  dropExecRate?: number;
  latencyJitterMs?: number;
  commandExecDelayMs?: number;
  failBaudAbove?: number;
  legacyV1Only?: boolean;
  startInBootloader?: boolean;
  disconnectAtExecCounts?: number[];
  reenumeratePathOnDisconnect?: string;
  rebootAtExecCounts?: number[];
  btDropAtExecCounts?: number[];
  btCongestionAtExecCounts?: number[];
  interleaveIdfLogRate?: number;
  v2AutoRevertMs?: number;
  hupclResetOnClose?: boolean;
}

interface QueuedV2Command {
  sessionId: number;
  seq: number;
  command: string;
}

export interface VirtualEsp32Stats {
  framesRx: number;
  framesTx: number;
  corruptRxFrames: number;
  injectedTxBitFlips: number;
  injectedRxBitFlips: number;
  injectedDroppedAcks: number;
  injectedDroppedExecs: number;
  injectedDisconnects: number;
  injectedReboots: number;
  injectedBtDrops: number;
  duplicateCommandsIgnored: number;
  oobCtrlOpsHandled: number;
  maxQueueDepthObserved: number;
  resets: number;
  revertsToV1: number;
}

export class VirtualEsp32Firmware {
  readonly device: SimulatedDevice;
  readonly stats: VirtualEsp32Stats = {
    framesRx: 0,
    framesTx: 0,
    corruptRxFrames: 0,
    injectedTxBitFlips: 0,
    injectedRxBitFlips: 0,
    injectedDroppedAcks: 0,
    injectedDroppedExecs: 0,
    injectedDisconnects: 0,
    injectedReboots: 0,
    injectedBtDrops: 0,
    duplicateCommandsIgnored: 0,
    oobCtrlOpsHandled: 0,
    maxQueueDepthObserved: 0,
    resets: 0,
    revertsToV1: 0,
  };

  private readonly rng: () => number;
  private readonly faults: FaultInjectionConfig;
  private readonly windowSize = V2_DEFAULT_WINDOW;
  private readonly queueCapacity = V2_DEFAULT_QUEUE;
  private readonly decoder = new CobsFrameDecoder();

  private mode: "v1" | "v2" = "v1";
  private uartBaud = 115200;
  private quietMode = false;
  private paused = false;
  private inBootloader: boolean;
  private btState: V2BtStateValue = V2BtState.READY;
  private btDrops = 0;
  private startedAt = Date.now();

  private currentSessionId = 0;
  private ackedSeq = 0;
  private execSeq = 0;
  private commandQueue: QueuedV2Command[] = [];
  private v1LineBuffer = "";
  private activePort: VirtualSerialPort | null = null;
  private execTimer: NodeJS.Timeout | null = null;
  private autoRevertTimer: NodeJS.Timeout | null = null;
  private executedCountTotal = 0;
  private triggeredDisconnects = new Set<number>();
  private triggeredReboots = new Set<number>();
  private triggeredBtDrops = new Set<number>();
  private triggeredCongestions = new Set<number>();
  private onDisconnectInjected?: (nextPath?: string) => void;

  constructor(
    deviceOptions: SimulatedDeviceOptions = {},
    faults: FaultInjectionConfig = {},
  ) {
    this.device = new SimulatedDevice(deviceOptions);
    this.faults = faults;
    this.rng = createMulberry32(faults.seed ?? 1337);
    this.inBootloader = faults.startInBootloader === true;
  }

  get currentMode(): "v1" | "v2" {
    return this.mode;
  }

  get currentBaud(): number {
    return this.uartBaud;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get queueDepth(): number {
    return this.commandQueue.length;
  }

  setDisconnectHook(hook: (nextPath?: string) => void): void {
    this.onDisconnectInjected = hook;
  }

  attachPort(port: VirtualSerialPort): void {
    this.activePort = port;
    if (this.inBootloader) {
      setTimeout(() => {
        this.emitToHost(Buffer.from("rst:0x1 (POWERON_RESET),boot:0x3 (DOWNLOAD_BOOT)\nwaiting for download\n", "utf8"));
      }, 5);
    }
  }

  detachPort(port: VirtualSerialPort): void {
    if (this.activePort === port) {
      this.activePort = null;
    }
  }

  hardReset(emitBootBanner = true): void {
    this.clearAutoRevertTimer();
    this.stopExecWorker();
    this.stats.resets += 1;
    this.mode = "v1";
    this.uartBaud = 115200;
    this.quietMode = false;
    this.paused = false;
    this.inBootloader = false;
    this.currentSessionId = 0;
    this.ackedSeq = 0;
    this.execSeq = 0;
    this.commandQueue = [];
    this.v1LineBuffer = "";
    this.decoder.reset();
    this.device.resetSequenceState();
    this.device.setCursor(0, 0);
    this.startedAt = Date.now();
    if (emitBootBanner) {
      this.emitToHost(
        Buffer.from("rst:0x1 (POWERON_RESET)\nBOOT switch-auto-draw board=esp32-virtual transport=simulated-device mock=false\n", "utf8"),
      );
    }
  }

  private get rxCredits(): number {
    return Math.max(0, Math.min(this.windowSize, this.queueCapacity - this.commandQueue.length));
  }

  private get execFlags(): number {
    let flags = V2ExecFlag.BONDED;
    if (this.paused) {
      flags |= V2ExecFlag.PAUSED;
    }
    if (this.commandQueue.length > 0) {
      flags |= V2ExecFlag.BUSY;
    }
    if (this.quietMode) {
      flags |= V2ExecFlag.QUIET;
    }
    return flags;
  }

  private clearAutoRevertTimer(): void {
    if (this.autoRevertTimer) {
      clearTimeout(this.autoRevertTimer);
      this.autoRevertTimer = null;
    }
  }

  private stopExecWorker(): void {
    if (this.execTimer) {
      clearTimeout(this.execTimer);
      this.execTimer = null;
    }
  }

  private maybeCorruptBytes(buf: Buffer, rate: number | undefined, isTxFromHost: boolean): Buffer {
    if (!rate || rate <= 0 || buf.length < 4) {
      return buf;
    }
    if (this.rng() < rate) {
      const copy = Buffer.from(buf);
      // Corrupt an interior payload/header byte (not the 0x00 delimiters).
      const targetIndex = 1 + Math.floor(this.rng() * Math.max(1, copy.length - 2));
      copy[targetIndex] = (copy[targetIndex] ?? 0) ^ 0x40;
      if (isTxFromHost) {
        this.stats.injectedTxBitFlips += 1;
      } else {
        this.stats.injectedRxBitFlips += 1;
      }
      return copy;
    }
    return buf;
  }

  private emitToHost(rawData: Buffer, options: { allowCorrupt?: boolean; isAck?: boolean; isExec?: boolean } = {}): void {
    const port = this.activePort;
    if (!port || !port.isOpen) {
      return;
    }

    // Drop packets if host baud doesn't match firmware UART baud or simulated cable can't sustain high baud.
    if (port.currentBaudRate !== this.uartBaud) {
      return;
    }
    if (this.faults.failBaudAbove && this.uartBaud > this.faults.failBaudAbove) {
      return;
    }

    if (options.isAck && this.faults.dropAckRate && this.rng() < this.faults.dropAckRate) {
      this.stats.injectedDroppedAcks += 1;
      return;
    }
    if (options.isExec && this.faults.dropExecRate && this.rng() < this.faults.dropExecRate) {
      this.stats.injectedDroppedExecs += 1;
      return;
    }

    const payload = options.allowCorrupt
      ? this.maybeCorruptBytes(rawData, this.faults.rxBitFlipRate, false)
      : rawData;
    this.stats.framesTx += 1;

    const jitterMs = this.faults.latencyJitterMs
      ? Math.floor(this.rng() * this.faults.latencyJitterMs)
      : 0;

    if (jitterMs > 0) {
      setTimeout(() => {
        if (port.isOpen) {
          port.deliverFromDevice(payload);
        }
      }, jitterMs);
    } else {
      queueMicrotask(() => {
        if (port.isOpen) {
          port.deliverFromDevice(payload);
        }
      });
    }
  }

  receiveFromHost(rawChunk: Buffer, hostBaudRate: number): void {
    if (this.inBootloader) {
      return;
    }
    if (hostBaudRate !== this.uartBaud) {
      return;
    }
    if (this.faults.failBaudAbove && this.uartBaud > this.faults.failBaudAbove) {
      return;
    }

    if (this.mode === "v2") {
      const maybeCorrupted = this.maybeCorruptBytes(rawChunk, this.faults.txBitFlipRate, true);
      const decoded = this.decoder.push(maybeCorrupted);
      this.stats.corruptRxFrames += decoded.corruptCount + decoded.overflowCount;

      for (const frame of decoded.frames) {
        this.stats.framesRx += 1;
        this.clearAutoRevertTimer();
        this.handleV2Frame(frame);
      }
      return;
    }

    this.v1LineBuffer += rawChunk.toString("utf8");
    const lines = this.v1LineBuffer.split("\n");
    this.v1LineBuffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r/g, "").trim();
      if (line.length > 0) {
        this.handleV1Line(line);
      }
    }
  }

  private handleV1Line(line: string): void {
    if (line === "HELLO") {
      if (this.faults.legacyV1Only) {
        this.emitToHost(Buffer.from("ERR unknown command\n", "utf8"));
      } else {
        this.emitToHost(
          Buffer.from(
            "OK PROTO=2 MAX_BAUD=921600 WINDOW=16 QUEUE=64 CAPS=COBS,CRC16,POLY,FILL,FAST_PALETTE,QUIET,OOB_CTRL,DIAG,HOLD_STEP,BT_PROFILE\n",
            "utf8",
          ),
        );
      }
      return;
    }

    const protoMatch = /^PROTO\s+V2\s+(\d+)\s+([01])$/iu.exec(line);
    if (protoMatch?.[1] && protoMatch[2] && !this.faults.legacyV1Only) {
      const nextBaud = Number.parseInt(protoMatch[1], 10);
      const nextQuiet = protoMatch[2] === "1";
      if (![115200, 230400, 460800, 921600].includes(nextBaud)) {
        this.emitToHost(Buffer.from("ERR invalid baud\n", "utf8"));
        return;
      }

      this.emitToHost(Buffer.from(`OK PROTO V2 ${nextBaud} ${nextQuiet ? 1 : 0}\n`, "utf8"));
      const autoRevertMs = this.faults.v2AutoRevertMs ?? 3_000;
      setTimeout(() => {
        this.uartBaud = nextBaud;
        this.quietMode = nextQuiet;
        this.mode = "v2";
        this.decoder.reset();
        this.v1LineBuffer = "";
        if (nextBaud !== 115200) {
          this.clearAutoRevertTimer();
          this.autoRevertTimer = setTimeout(() => {
            this.stats.revertsToV1 += 1;
            this.uartBaud = 115200;
            this.mode = "v1";
            this.quietMode = false;
            this.decoder.reset();
          }, autoRevertMs);
        }
      }, 10);
      return;
    }

    const seqFrame = parseSequencedFrame(line);
    if (!seqFrame) {
      const res = this.device.executeRawCommand(line);
      let out = res.lines.map((item) => `${item}\n`).join("");
      out += res.ok ? "OK\n" : `ERR ${res.error ?? "unknown error"}\n`;
      this.emitToHost(Buffer.from(out, "utf8"));
      return;
    }

    void this.device
      .executeCommand(line, { commandIndex: seqFrame.sequence, ackDelayMs: 0 })
      .then((response) => {
        let out = "";
        if (this.faults.interleaveIdfLogRate && this.rng() < this.faults.interleaveIdfLogRate) {
          out += `\u001b[0;33mW (4652) BT_HCI: hci evt recv\u001b[0m${response.ack}\n`;
        } else {
          out += response.lines.map((item) => `${item}\n`).join("");
          out += `${response.ack}\n`;
        }
        this.emitToHost(Buffer.from(out, "utf8"));
      });
  }

  private handleV2Frame(frame: V2Frame): void {
    if (frame.type === V2FrameType.PING) {
      const pongWire = encodePongWireFrame(this.currentSessionId, frame.seq, {
        status: V2AckStatus.OK,
        ackedSeq: this.ackedSeq,
        execSeq: this.execSeq,
        rxCredits: this.rxCredits,
        btState: this.btState,
        execFlags: this.execFlags,
        text: "",
        uptimeMs: Math.max(0, Date.now() - this.startedAt),
        freeHeap: 148_000,
        btDrops: this.btDrops,
        hidHz: 60,
      });
      this.emitToHost(pongWire, { allowCorrupt: true });
      return;
    }

    if (frame.type === V2FrameType.CTRL) {
      this.stats.oobCtrlOpsHandled += 1;
      const op = frame.payload[0] ?? 0;
      if (op === V2CtrlOp.PAUSE) {
        this.paused = true;
      } else if (op === V2CtrlOp.RESUME) {
        this.paused = false;
        this.scheduleExecWorker();
      } else if (op === V2CtrlOp.ABORT) {
        this.paused = false;
        this.commandQueue = [];
        this.ackedSeq = this.execSeq;
        this.stopExecWorker();
      } else if (op === V2CtrlOp.QUIET_ON) {
        this.quietMode = true;
      } else if (op === V2CtrlOp.QUIET_OFF) {
        this.quietMode = false;
      }

      const ackWire = encodeAckWireFrame(V2FrameType.ACK, frame.sessionId, frame.seq, {
        status: V2AckStatus.OK,
        ackedSeq: this.ackedSeq,
        execSeq: this.execSeq,
        rxCredits: this.rxCredits,
        btState: this.btState,
        execFlags: this.execFlags,
        text: "",
      });
      this.emitToHost(ackWire, { allowCorrupt: false });
      // As on the ESP32, send the ACK at the old baud before reverting.
      if (op === V2CtrlOp.EXIT_V2) {
        this.mode = "v1";
        this.uartBaud = 115200;
        this.quietMode = false;
        this.decoder.reset();
      }
      return;
    }

    if (frame.type === V2FrameType.CMD) {
      const command = Buffer.from(frame.payload).toString("utf8").trim();

      // Session reset if new session starts at seq=1
      if (frame.sessionId !== this.currentSessionId) {
        if (frame.seq !== 1) {
          this.emitToHost(
            encodeAckWireFrame(V2FrameType.ACK, frame.sessionId, frame.seq, {
              status: V2AckStatus.ERR,
              ackedSeq: this.ackedSeq,
              execSeq: this.execSeq,
              rxCredits: this.rxCredits,
              btState: this.btState,
              execFlags: this.execFlags,
              text: "sequence expected 1 for new session",
            }),
            { allowCorrupt: true, isAck: true },
          );
          return;
        }
        this.currentSessionId = frame.sessionId;
        this.ackedSeq = 0;
        this.execSeq = 0;
        this.commandQueue = [];
      }

      // Duplicate seq dedup (idempotent)
      if (frame.seq <= this.ackedSeq) {
        this.stats.duplicateCommandsIgnored += 1;
        this.emitToHost(
          encodeAckWireFrame(V2FrameType.ACK, this.currentSessionId, frame.seq, {
            status: V2AckStatus.DUP,
            ackedSeq: this.ackedSeq,
            execSeq: this.execSeq,
            rxCredits: this.rxCredits,
            btState: this.btState,
            execFlags: this.execFlags,
            text: "",
          }),
          { allowCorrupt: true, isAck: true },
        );
        return;
      }

      // Out-of-order seq > ackedSeq + 1: drop so host retransmits missing gap cleanly.
      if (frame.seq > this.ackedSeq + 1) {
        return;
      }

      if (this.commandQueue.length >= this.queueCapacity) {
        this.emitToHost(
          encodeAckWireFrame(V2FrameType.ACK, this.currentSessionId, frame.seq, {
            status: V2AckStatus.FULL,
            ackedSeq: this.ackedSeq,
            execSeq: this.execSeq,
            rxCredits: 0,
            btState: this.btState,
            execFlags: this.execFlags,
            text: "queue full",
          }),
          { allowCorrupt: true, isAck: true },
        );
        return;
      }

      this.commandQueue.push({ sessionId: frame.sessionId, seq: frame.seq, command });
      this.ackedSeq = frame.seq;
      if (this.commandQueue.length > this.stats.maxQueueDepthObserved) {
        this.stats.maxQueueDepthObserved = this.commandQueue.length;
      }

      this.emitToHost(
        encodeAckWireFrame(V2FrameType.ACK, this.currentSessionId, frame.seq, {
          status: V2AckStatus.OK,
          ackedSeq: this.ackedSeq,
          execSeq: this.execSeq,
          rxCredits: this.rxCredits,
          btState: this.btState,
          execFlags: this.execFlags,
          text: "",
        }),
        { allowCorrupt: true, isAck: true },
      );

      this.scheduleExecWorker();
    }
  }

  private scheduleExecWorker(): void {
    if (this.execTimer || this.paused || this.commandQueue.length === 0) {
      return;
    }

    const delayMs = this.faults.commandExecDelayMs ?? 1;
    this.execTimer = setTimeout(() => {
      this.execTimer = null;
      this.executeNextQueuedCommand();
    }, delayMs);
  }

  private executeNextQueuedCommand(): void {
    if (this.paused || this.commandQueue.length === 0) {
      return;
    }

    const item = this.commandQueue.shift();
    if (!item) {
      return;
    }

    // Check fault injection triggers right before executing this command
    const nextExecNumber = this.executedCountTotal + 1;

    if (
      this.faults.btCongestionAtExecCounts?.includes(nextExecNumber) &&
      !this.triggeredCongestions.has(nextExecNumber)
    ) {
      this.triggeredCongestions.add(nextExecNumber);
      this.emitToHost(
        encodeEventWireFrame(
          this.currentSessionId,
          item.seq,
          "WARN bt hid event=send-report status=1 reason=8 report=48",
        ),
      );
    }

    if (
      this.faults.btDropAtExecCounts?.includes(nextExecNumber) &&
      !this.triggeredBtDrops.has(nextExecNumber)
    ) {
      this.triggeredBtDrops.add(nextExecNumber);
      this.stats.injectedBtDrops += 1;
      this.btDrops += 1;
      this.btState = V2BtState.DISC;
      this.device.setBtReady(false);
    }

    const result = this.device.executeRawCommand(item.command);
    if (item.command === "BT RESET LAST-PEER" || item.command === "BT RESET") {
      this.btState = V2BtState.READY;
      this.device.setBtReady(true);
    }

    if (!result.ok) {
      this.ackedSeq = this.execSeq;
      this.emitToHost(
        encodeAckWireFrame(V2FrameType.EXEC, this.currentSessionId, item.seq, {
          status: V2AckStatus.ERR,
          ackedSeq: this.ackedSeq,
          execSeq: this.execSeq,
          rxCredits: this.rxCredits,
          btState: this.btState,
          execFlags: this.execFlags,
          text: result.error ?? "execution error",
        }),
        { allowCorrupt: false },
      );
      this.commandQueue = [];
      return;
    }

    this.executedCountTotal += 1;
    this.execSeq = item.seq;

    if (!this.quietMode) {
      for (const line of result.lines) {
        this.emitToHost(encodeEventWireFrame(this.currentSessionId, item.seq, line));
      }
    }

    // Check USB disconnect or unexpected reboot fault triggers after completing command
    if (
      this.faults.rebootAtExecCounts?.includes(this.executedCountTotal) &&
      !this.triggeredReboots.has(this.executedCountTotal)
    ) {
      this.triggeredReboots.add(this.executedCountTotal);
      this.stats.injectedReboots += 1;
      this.hardReset(true);
      this.activePort?.simulateUnexpectedDisconnect();
      return;
    }

    if (
      this.faults.disconnectAtExecCounts?.includes(this.executedCountTotal) &&
      !this.triggeredDisconnects.has(this.executedCountTotal)
    ) {
      this.triggeredDisconnects.add(this.executedCountTotal);
      this.stats.injectedDisconnects += 1;
      this.onDisconnectInjected?.(this.faults.reenumeratePathOnDisconnect);
      this.activePort?.simulateUnexpectedDisconnect();
      // Continue draining queued items locally while USB is unplugged (just like real ESP32!).
      if (this.commandQueue.length > 0 && !this.paused) {
        this.scheduleExecWorker();
      }
      return;
    }

    this.emitToHost(
      encodeAckWireFrame(V2FrameType.EXEC, this.currentSessionId, item.seq, {
        status: V2AckStatus.OK,
        ackedSeq: this.ackedSeq,
        execSeq: this.execSeq,
        rxCredits: this.rxCredits,
        btState: this.btState,
        execFlags: this.execFlags,
        text: "",
      }),
      { allowCorrupt: true, isExec: true },
    );

    if (this.commandQueue.length > 0 && !this.paused) {
      this.scheduleExecWorker();
    }
  }
}

export class VirtualSerialPort extends EventEmitter implements SerialPortLike {
  readonly path: string;
  private openFlag = false;
  private baudRate: number;
  private readonly hupcl: boolean;
  private dtr = false;
  private rts = false;

  constructor(
    private readonly firmware: VirtualEsp32Firmware,
    options: { path: string; baudRate: number; hupcl?: boolean },
  ) {
    super();
    this.path = options.path;
    this.baudRate = options.baudRate;
    this.hupcl = options.hupcl ?? true;
  }

  get isOpen(): boolean {
    return this.openFlag;
  }

  get currentBaudRate(): number {
    return this.baudRate;
  }

  open(callback?: (error?: Error | null) => void): void {
    queueMicrotask(() => {
      this.openFlag = true;
      this.firmware.attachPort(this);
      callback?.(null);
    });
  }

  close(callback?: (error?: Error | null) => void): void {
    queueMicrotask(() => {
      const wasOpen = this.openFlag;
      this.openFlag = false;
      this.firmware.detachPort(this);
      if (wasOpen && this.hupcl) {
        this.firmware.hardReset(false);
      }
      if (wasOpen) {
        this.emit("close");
      }
      callback?.(null);
    });
  }

  write(data: string | Buffer | Uint8Array, callback?: (error?: Error | null) => void): boolean {
    if (!this.openFlag) {
      const error = new Error("Port is not open.");
      queueMicrotask(() => callback?.(error));
      return false;
    }

    const chunk = Buffer.isBuffer(data)
      ? data
      : typeof data === "string"
        ? Buffer.from(data, "utf8")
        : Buffer.from(data);

    queueMicrotask(() => {
      if (!this.openFlag) {
        callback?.(new Error("Port closed during write."));
        return;
      }
      this.firmware.receiveFromHost(chunk, this.baudRate);
      callback?.(null);
    });
    return true;
  }

  set(
    options: { dtr?: boolean; rts?: boolean; brk?: boolean },
    callback?: (error?: Error | null) => void,
  ): void {
    const prevRts = this.rts;
    if (options.dtr !== undefined) {
      this.dtr = options.dtr;
    }
    if (options.rts !== undefined) {
      this.rts = options.rts;
    }
    // Simulate ESP32 auto-reset circuit: falling edge of RTS while DTR=false triggers run-mode reset.
    if (prevRts && !this.rts && !this.dtr) {
      this.firmware.hardReset(true);
    }
    queueMicrotask(() => callback?.(null));
  }

  update(options: { baudRate: number }, callback?: (error?: Error | null) => void): void {
    this.baudRate = options.baudRate;
    queueMicrotask(() => callback?.(null));
  }

  deliverFromDevice(chunk: Buffer): void {
    if (!this.openFlag) {
      return;
    }
    this.emit("data", chunk);
  }

  simulateUnexpectedDisconnect(): void {
    if (!this.openFlag) {
      return;
    }
    this.openFlag = false;
    this.firmware.detachPort(this);
    queueMicrotask(() => {
      this.emit("error", new Error("USB device disconnected (EIO)"));
      this.emit("close");
    });
  }
}

export class VirtualUsbHub {
  readonly firmware: VirtualEsp32Firmware;
  private activePath: string;
  private readonly identity: Omit<SerialPortHardwareIdentity, "path">;

  constructor(
    firmware: VirtualEsp32Firmware,
    initialPath = "COM4",
    identity: Omit<SerialPortHardwareIdentity, "path"> = {
      vendorId: "10c4",
      productId: "ea60",
      serialNumber: "FM-ESP32-0001",
      manufacturer: "Silicon Labs",
    },
  ) {
    this.firmware = firmware;
    this.activePath = initialPath;
    this.identity = identity;
    this.firmware.setDisconnectHook((nextPath) => {
      if (nextPath) {
        this.activePath = nextPath;
      }
    });
  }

  get currentPath(): string {
    return this.activePath;
  }

  reenumerate(newPath: string): void {
    this.activePath = newPath;
  }

  listPorts = async (): Promise<SerialPortInfo[]> => {
    return [
      {
        path: this.activePath,
        ...this.identity,
        hardwareKey: `sn:${this.identity.vendorId ?? "?"}:${this.identity.productId ?? "?"}:${this.identity.serialNumber ?? "0"}`,
        label: `${this.activePath}  ${this.identity.manufacturer ?? "ESP32"}`,
      },
    ];
  };

  createPortFactory = (): SerialPortFactory => {
    return ({ path, baudRate, hupcl }) => {
      if (path !== this.activePath) {
        const missingPort = new VirtualSerialPort(this.firmware, { path, baudRate, hupcl });
        missingPort.open = (callback) => {
          queueMicrotask(() => callback?.(new Error(`ENOENT: no such port ${path}`)));
        };
        return missingPort;
      }
      return new VirtualSerialPort(this.firmware, { path, baudRate, hupcl });
    };
  };
}
