import { EventEmitter } from "node:events";

import type { ReadlineParser } from "@serialport/parser-readline";
import { SerialPort } from "serialport";

import {
  btStateName,
  CobsFrameDecoder,
  decodeAckPayload,
  decodePongPayload,
  encodeCmdWireFrame,
  encodeCtrlWireFrame,
  encodePingWireFrame,
  parseHelloCapabilities,
  parseProtoV2Ack,
  sessionIdHexToU32,
  u32ToSessionIdHex,
  V2AckStatus,
  V2BtState,
  V2CtrlOp,
  V2ExecFlag,
  V2FrameType,
  V2_AUTO_REVERT_MS,
  V2_BAUD_LADDER,
  V2_DEFAULT_WINDOW,
  type BtLinkStateName,
  type HelloCapabilities,
  type V2AckPayload,
  type V2CtrlOpValue,
  type V2Frame,
  type V2PongPayload,
} from "../protocol/framingV2.js";
import { getLineCommandMetrics, parsePolyCommand, POLY_DIRECTION_DELTAS } from "../protocol/lineMetrics.js";
import {
  createBasicPaletteTimingState,
  estimateBasicPaletteConfigDurationMs,
  estimateColorSelectDurationMs,
  estimatePaletteConfigDurationMs,
  resetBasicPaletteTimingState,
  updateBasicPaletteTimingState,
  type BasicPaletteTimingState,
} from "../protocol/paletteTiming.js";
import {
  createSessionId,
  formatSequencedCommand,
  parseSequencedAck,
  type SequencedAck,
} from "../protocol/sequencing.js";
import {
  DEFAULT_SAFE_INPUT_TIMING,
  estimateFillCommandDurationMs,
  isControllerInputReportFailure,
  parseFillCommand,
  parseInputConfigCommand,
  parseTimingCommand,
  type InputTiming,
} from "../protocol/timing.js";
import type { ProgressUpdate, SenderControls } from "../types.js";
import { preferSerialPath } from "./listPorts.js";

const ACK_LINE_PREFIXES = ["OK ", "ERR "] as const;
const DEVICE_LINE_PREFIXES = ["INFO ", "WARN ", "BOOT ", "rst:"] as const;
// ESP-IDF 日志格式：`W (4652) BT_HCI: ...`（含 V verbose、数字/连字符 tag 及 ANSI 颜色前缀）。
const ESP_IDF_LOG_PREFIX_RE = /^[IWEDV] \(\d+\) [A-Za-z0-9_-]+:/u;
const EMBEDDED_ESP_IDF_LOG_RE = /[IWEDV] \(\d+\) [A-Za-z0-9_-]+:/u;
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()][0-2A-Z])/gu;
const ROM_BOOTLOADER_BANNER_RE = /waiting for download/iu;

// Default 0 disables destructive idle auto-disconnect (which previously risked DTR/RTS resets).
export const DEFAULT_SERIAL_SESSION_IDLE_TIMEOUT_MS = 0;
export const SERIAL_OPEN_RESET_DETECT_WINDOW_MS = 400;
export const SERIAL_OPEN_BOOT_TIMEOUT_MS = 10_000;
export const SERIAL_OPEN_POST_BOOT_SETTLE_MS = 250;
export const SERIAL_OPEN_CONTROL_LINE_SETTLE_MS = 150;
export const SERIAL_OPEN_READY_PROBE_TIMEOUT_MS = 3_000;
export const SERIAL_OPEN_RESET_PULSE_MS = 120;
export const SERIAL_WRITE_TIMEOUT_MS = 2_000;
export const MAX_SERIAL_LINE_BYTES = 4_096;
export const V2_HELLO_PROBE_TIMEOUT_MS = 1_500;
export const V2_PROTO_UPGRADE_TIMEOUT_MS = 1_500;
export const V2_HOT_PING_TIMEOUT_MS = 350;
export const V2_PING_TIMEOUT_MS = 500;
export const V2_HEARTBEAT_INTERVAL_MS = 500;
export const V2_LIVENESS_TIMEOUT_MS = 2_500;
export const V2_ACK_RESEND_MS = 400;
export const V2_BAUD_SWITCH_SETTLE_MS = 25;

const PASSIVE_DEVICE_LINE_BUFFER_LIMIT = 200;
const CONTROLLER_SEND_REPORT_FAILURE_THRESHOLD = 10;
const PALETTE_CONFIG_ACK_TIMEOUT_FLOOR_MS = 90_000;
const PALETTE_CONFIG_ACK_TIMEOUT_CEILING_MS = 300_000;
const BARE_BUTTON_TOKENS = new Set([
  "A",
  "B",
  "X",
  "Y",
  "L",
  "R",
  "ZL",
  "ZR",
  "PLUS",
  "+",
  "MINUS",
  "-",
  "HOME",
  "CAPTURE",
  "CAP",
  "LS",
  "L3",
  "RS",
  "R3",
  "DUP",
  "UP",
  "DDOWN",
  "DOWN",
  "DLEFT",
  "LEFT",
  "DRIGHT",
  "RIGHT",
  "LR",
  "L+R",
]);

export interface SerialPortLike extends EventEmitter {
  readonly path: string;
  readonly isOpen: boolean;
  open(callback?: (error?: Error | null) => void): void;
  close(callback?: (error?: Error | null) => void): void;
  write(data: string | Buffer | Uint8Array, callback?: (error?: Error | null) => void): boolean;
  set(
    options: { dtr?: boolean; rts?: boolean; brk?: boolean },
    callback?: (error?: Error | null) => void,
  ): void;
  update?(
    options: { baudRate: number },
    callback?: (error?: Error | null) => void,
  ): void;
}

export type SerialPortFactory = (options: {
  path: string;
  baudRate: number;
  autoOpen: false;
  hupcl: false;
}) => SerialPortLike;

export interface TransportMetricsSnapshot {
  protocolVersion: 1 | 2;
  baudRate: number;
  windowSize: number;
  inFlightCount: number;
  rxCredits: number;
  ackedSeq: number;
  execSeq: number;
  rttMs: number | null;
  p95RttMs: number | null;
  retries: number;
  crcErrors: number;
  reconnects: number;
  btState: BtLinkStateName;
  btDrops: number;
  hidHz: number;
  uptimeMs: number;
  freeHeap: number;
  lastHeartbeatAt: number | null;
  bytesTx: number;
  bytesRx: number;
}

export interface SerialSessionOptions {
  portFactory?: SerialPortFactory;
  preferV2?: boolean;
  maxV2Baud?: number;
  quietV2?: boolean;
  allowResetPulse?: boolean;
  resumeSessionId?: string;
  resumeV2Baud?: number;
  resumeCapabilities?: HelloCapabilities;
  initialSequence?: number;
  heartbeatIntervalMs?: number;
  livenessTimeoutMs?: number;
  ackResendMs?: number;
  baudSwitchSettleMs?: number;
  autoRevertWaitMs?: number;
  controlLineSettleMs?: number;
  resetDetectWindowMs?: number;
  postBootSettleMs?: number;
  helloTimeoutMs?: number;
  hotPingTimeoutMs?: number;
  onMetrics?: (metrics: TransportMetricsSnapshot) => void;
  onDeviceEvent?: (line: string) => void;
}

export interface SerialCommandSendOptions {
  ackTimeoutMs: number;
  retries: number;
  onProgress?: (progress: ProgressUpdate) => Promise<void> | void;
  onDeviceLine?: (line: string) => void;
  onMetrics?: (metrics: TransportMetricsSnapshot) => void;
  beforeCommand?: () => Promise<void>;
  shouldStop?: () => boolean;
  onInterruptReady?: (interrupt: (() => void) | null) => void;
}

export interface SupervisedSessionHandle {
  readonly state: string;
  getSession(): SerialCommandSession | null;
  detachSession?(): SerialCommandSession | null;
  pause(): void;
  resume(): void;
  stop(): void;
  forceStop?(): void;
  close(): Promise<void>;
}

export interface SerialSessionSnapshot {
  connected: boolean;
  portPath: string | null;
  baudRate: number | null;
  busy: boolean;
  idleTimeoutMs: number;
  lastUsedAt: number | null;
  protocolVersion?: 1 | 2;
  transportMetrics?: TransportMetricsSnapshot | null;
  supervisorState?: string | null;
}

export class SerialLinkStallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SerialLinkStallError";
  }
}

export class SerialDisconnectedError extends Error {
  constructor(message = "Serial port disconnected.") {
    super(message);
    this.name = "SerialDisconnectedError";
  }
}

export class SerialBtLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SerialBtLinkError";
  }
}

function defaultPortFactory(options: {
  path: string;
  baudRate: number;
  autoOpen: false;
  hupcl: false;
}): SerialPortLike {
  return new SerialPort(options) as unknown as SerialPortLike;
}

function isRecognizedDeviceLine(line: string): boolean {
  if (line === "OK" || line === "ERR" || ACK_LINE_PREFIXES.some((prefix) => line.startsWith(prefix))) {
    return true;
  }

  return (
    DEVICE_LINE_PREFIXES.some((prefix) => line.startsWith(prefix)) || ESP_IDF_LOG_PREFIX_RE.test(line)
  );
}

export function sanitizeDeviceLine(rawLine: string | Buffer): string | null {
  const rawText = Buffer.isBuffer(rawLine) ? rawLine.toString("utf8") : rawLine;
  const cleanText = rawText
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .replace(/\r/g, "")
    .trim();

  if (cleanText.length === 0) {
    return null;
  }

  if (isRecognizedDeviceLine(cleanText)) {
    return cleanText;
  }

  const candidateIndexes = [...ACK_LINE_PREFIXES, ...DEVICE_LINE_PREFIXES]
    .map((prefix) => cleanText.lastIndexOf(prefix))
    .filter((index) => index >= 0);

  if (candidateIndexes.length === 0) {
    return null;
  }

  const candidate = cleanText.slice(Math.max(...candidateIndexes)).trim();
  return isRecognizedDeviceLine(candidate) ? candidate : null;
}

export function getEmbeddedDeviceLine(line: string): string | null {
  const candidateIndexes = DEVICE_LINE_PREFIXES.map((prefix) => line.indexOf(prefix)).filter(
    (index) => index > 0,
  );

  const idfMatch = line.match(EMBEDDED_ESP_IDF_LOG_RE);
  if (idfMatch?.index !== undefined && idfMatch.index > 0) {
    candidateIndexes.push(idfMatch.index);
  }

  if (candidateIndexes.length === 0) {
    return null;
  }

  const candidate = line.slice(Math.min(...candidateIndexes)).trim();
  return DEVICE_LINE_PREFIXES.some((prefix) => candidate.startsWith(prefix)) ||
    ESP_IDF_LOG_PREFIX_RE.test(candidate)
    ? candidate
    : null;
}

export function isCongestedControllerSendReportLine(line: string): boolean {
  const match =
    /^WARN bt hid event=send-report status=(\d+) reason=(\d+) report=(\d+)$/u.exec(line.trim());

  if (!match?.[1] || !match[2] || !match[3]) {
    return false;
  }

  return match[1] !== "0" && match[2] === "8" && match[3] === "48";
}

export function isDirectControllerInputReportFailureLine(line: string): boolean {
  const trimmed = line.trim();

  return (
    /^WARN bt send_report timeout report=48(?:\s|$)/u.test(trimmed) ||
    /^WARN bt send_report rejected status=\d+ reason=\d+ report=48(?:\s|$)/u.test(trimmed) ||
    /^WARN bt explicit_input blocked connected=(true|false) paired=(true|false) ready=(true|false)(?:\s|$)/u.test(
      trimmed,
    )
  );
}

export function parsePolyTotalSteps(command: string): number | null {
  const trimmed = command.trim();
  if (!trimmed.startsWith("POLY ")) {
    return null;
  }

  const tokens = trimmed.slice(5).trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }

  let totalSteps = 0;
  for (const token of tokens) {
    const match = /^(?:UR|UL|DR|DL|U|D|L|R)(\d+)$/u.exec(token);
    if (!match?.[1]) {
      return null;
    }
    const steps = Number.parseInt(match[1], 10);
    if (!Number.isFinite(steps) || steps <= 0) {
      return null;
    }
    totalSteps += steps;
  }

  return totalSteps;
}

function proportionalTimeout(rawDurationMs: number): number {
  return Math.ceil(rawDurationMs * 1.25) + 3_000;
}

export function waitForAck(
  parser: Pick<ReadlineParser, "on" | "off"> | EventEmitter,
  port: Pick<SerialPort, "isOpen" | "on" | "off">,
  timeoutMs: number,
  expected: {
    sessionId: string;
    sequence: number;
  },
  options?: {
    onDeviceLine?: (line: string) => void;
    onInterruptReady?: (interrupt: (() => void) | null) => void;
  },
): Promise<"OK"> {
  return new Promise((resolve, reject) => {
    if (!port.isOpen) {
      reject(new Error("Execution stopped."));
      return;
    }

    let settled = false;
    let congestedControllerSendReportCount = 0;

    const finish = (callback: () => void) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanup();
      callback();
    };

    const timeoutId = setTimeout(() => {
      finish(() => reject(new Error(`Timed out waiting for ACK after ${timeoutMs}ms.`)));
    }, timeoutMs);

    const handleSequencedAck = (ack: SequencedAck) => {
      if (ack.sessionId !== expected.sessionId || ack.sequence !== expected.sequence) {
        options?.onDeviceLine?.(
          `WARN ignored ack session=${ack.sessionId} seq=${ack.sequence} expected=${expected.sessionId}:${expected.sequence}`,
        );
        return;
      }

      if (ack.type === "ok") {
        finish(() => resolve("OK"));
        return;
      }

      finish(() => reject(new Error(`Device returned ERR ${ack.sessionId} ${ack.sequence} ${ack.message}`)));
    };

    const onData = (rawLine: string | Buffer) => {
      const line = sanitizeDeviceLine(rawLine);

      if (!line) {
        return;
      }

      const ack = parseSequencedAck(line);

      if (ack) {
        handleSequencedAck(ack);
        return;
      }

      if (line === "OK" || line === "ERR" || line.startsWith("OK ") || line.startsWith("ERR ")) {
        const embeddedDeviceLine = getEmbeddedDeviceLine(line);

        if (embeddedDeviceLine) {
          const cleanLine = line.slice(0, line.indexOf(embeddedDeviceLine)).trim();
          const cleanAck = parseSequencedAck(cleanLine);
          if (cleanAck) {
            options?.onDeviceLine?.(embeddedDeviceLine);
            handleSequencedAck(cleanAck);
            return;
          }
          options?.onDeviceLine?.(`WARN ignored malformed serial line=${line}`);
          options?.onDeviceLine?.(embeddedDeviceLine);
          return;
        }

        finish(() =>
          reject(
            new Error(
              `Device returned an unsequenced or malformed ACK: ${line}. Reflash the ESP32 firmware for the SEQ protocol.`,
            ),
          ),
        );
        return;
      }

      const tailAckIndex = Math.max(line.lastIndexOf("OK "), line.lastIndexOf("ERR "));

      if (tailAckIndex > 0) {
        const tailAck = parseSequencedAck(line.slice(tailAckIndex));

        if (tailAck) {
          const leadingDeviceLine = line.slice(0, tailAckIndex).trim();

          if (leadingDeviceLine.length > 0) {
            options?.onDeviceLine?.(leadingDeviceLine);
          }

          handleSequencedAck(tailAck);
          return;
        }
      }

      if (isDirectControllerInputReportFailureLine(line)) {
        finish(() => reject(new Error("controller input report failed")));
        return;
      }

      if (isCongestedControllerSendReportLine(line)) {
        congestedControllerSendReportCount += 1;

        if (congestedControllerSendReportCount >= CONTROLLER_SEND_REPORT_FAILURE_THRESHOLD) {
          finish(() => reject(new Error("controller input report failed")));
          return;
        }
      }

      options?.onDeviceLine?.(line);
    };

    const onClose = () => {
      finish(() => reject(new SerialDisconnectedError("Execution stopped.")));
    };

    const onError = (error: Error) => {
      finish(() => reject(error));
    };

    const onInterrupt = () => {
      finish(() => reject(new Error("Execution stopped.")));
    };

    const cleanup = () => {
      clearTimeout(timeoutId);
      parser.off("data", onData);
      port.off("close", onClose);
      port.off("error", onError);
      options?.onInterruptReady?.(null);
    };

    options?.onInterruptReady?.(onInterrupt);
    parser.on("data", onData);
    port.on("close", onClose);
    port.on("error", onError);
  });
}

export function getAckTimeoutForCommand(
  command: string,
  baseTimeoutMs: number,
  timing: InputTiming = DEFAULT_SAFE_INPUT_TIMING,
  basicPaletteState: BasicPaletteTimingState = createBasicPaletteTimingState(),
): number {
  const trimmed = command.trim();
  const stepMs = timing.buttonPressMs + timing.inputDelayMs;
  const simplePressTimeoutMs = 1_000 + stepMs;
  const boundedTimeout = (computedTimeoutMs: number) => Math.max(baseTimeoutMs, computedTimeoutMs);

  if (
    trimmed.startsWith("CFG INPUT ") ||
    trimmed.startsWith("T ") ||
    trimmed === "HELLO" ||
    trimmed.startsWith("PROTO V2") ||
    trimmed.startsWith("BT PROFILE") ||
    trimmed === "BT STATUS" ||
    trimmed === "I"
  ) {
    return baseTimeoutMs;
  }

  if (trimmed === "P" || trimmed.startsWith("BTN ") || BARE_BUTTON_TOKENS.has(trimmed)) {
    return boundedTimeout(simplePressTimeoutMs);
  }

  if (trimmed.startsWith("HOLD ")) {
    const match = /^HOLD\s+\S+\s+(\d+)$/u.exec(trimmed);
    if (!match?.[1]) {
      return boundedTimeout(simplePressTimeoutMs);
    }

    const holdMs = Number.parseInt(match[1], 10);
    return boundedTimeout(proportionalTimeout(holdMs + timing.inputDelayMs));
  }

  if (trimmed.startsWith("TAP ")) {
    const match = /^TAP\s+\S+\s+(\d+)$/u.exec(trimmed);
    if (!match?.[1]) {
      return boundedTimeout(simplePressTimeoutMs);
    }

    const count = Number.parseInt(match[1], 10);
    return boundedTimeout(proportionalTimeout(count * stepMs));
  }

  if (trimmed.startsWith("STICK ")) {
    const match = /^STICK\s+(-?\d+)\s+(-?\d+)\s+(\d+)$/u.exec(trimmed);
    if (!match?.[3]) {
      return boundedTimeout(simplePressTimeoutMs);
    }

    const holdMs = Number.parseInt(match[3], 10);
    return boundedTimeout(proportionalTimeout(holdMs + timing.inputDelayMs));
  }

  if (trimmed.startsWith("W ")) {
    const match = /^W\s+(\d+)$/u.exec(trimmed);
    if (!match?.[1]) {
      return baseTimeoutMs;
    }

    const waitMs = Number.parseInt(match[1], 10);
    return boundedTimeout(1_000 + waitMs);
  }

  if (trimmed === "H") {
    return Math.max(baseTimeoutMs, 1_000 + timing.homeMs * 2 + timing.inputDelayMs);
  }

  if (trimmed === "FILL" || trimmed.startsWith("FILL ")) {
    const parsedFill = parseFillCommand(trimmed);
    if (!parsedFill) {
      return Math.max(baseTimeoutMs, 10_000);
    }

    const durationMs = estimateFillCommandDurationMs(parsedFill, timing);
    return Math.max(baseTimeoutMs, proportionalTimeout(durationMs));
  }

  if (trimmed === "BT RESET" || trimmed === "BT RESET LAST-PEER") {
    return Math.max(baseTimeoutMs, 20_000);
  }

  if (trimmed === "BT CLEAR-PEER") {
    return Math.max(baseTimeoutMs, 10_000);
  }

  if (trimmed.startsWith("M ")) {
    const match = /^M\s+(-?\d+)\s+(-?\d+)(?:\s+([DH]))?$/u.exec(trimmed);
    if (!match || match[1] === undefined || match[2] === undefined) {
      return baseTimeoutMs;
    }

    const dx = Number.parseInt(match[1], 10);
    const dy = Number.parseInt(match[2], 10);
    const mode = match[3];
    const steps =
      mode === "D" ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.abs(dx) + Math.abs(dy);

    return Math.max(baseTimeoutMs, proportionalTimeout(steps * stepMs));
  }

  if (trimmed.startsWith("L ")) {
    const match = /^L\s+(-?\d+)\s+(-?\d+)(?:\s+(\d+))?$/u.exec(trimmed);
    if (!match || match[1] === undefined || match[2] === undefined) {
      return baseTimeoutMs;
    }

    const dx = Number.parseInt(match[1], 10);
    const dy = Number.parseInt(match[2], 10);
    const stride = match[3] === undefined ? 1 : Number.parseInt(match[3], 10);
    const metrics = getLineCommandMetrics(dx, dy, stride);

    return Math.max(baseTimeoutMs, proportionalTimeout(metrics.actionCount * stepMs));
  }

  if (trimmed.startsWith("POLY ")) {
    const totalSteps = parsePolyTotalSteps(trimmed);
    if (totalSteps === null) {
      return baseTimeoutMs;
    }

    const rawDurationMs = timing.buttonPressMs + totalSteps * stepMs + timing.inputDelayMs;
    return Math.max(baseTimeoutMs, proportionalTimeout(rawDurationMs));
  }

  if (trimmed === "BC RESET") {
    return Math.max(baseTimeoutMs, 4_000);
  }

  if (trimmed.startsWith("C ")) {
    const match = /^C\s+(-?\d+)$/u.exec(trimmed);
    if (!match?.[1]) {
      return Math.max(baseTimeoutMs, 20_000);
    }

    return Math.max(
      baseTimeoutMs,
      estimateColorSelectDurationMs(Number.parseInt(match[1], 10), timing, {
        includeTimeoutMargin: true,
      }),
    );
  }

  if (trimmed.startsWith("BC ")) {
    const match = /^BC\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/u.exec(trimmed);
    if (!match?.[1] || !match[2] || !match[3]) {
      return Math.max(baseTimeoutMs, 20_000);
    }

    return Math.max(
      baseTimeoutMs,
      estimateBasicPaletteConfigDurationMs(
        Number.parseInt(match[1], 10),
        Number.parseInt(match[2], 10),
        Number.parseInt(match[3], 10),
        timing,
        {
          basicPaletteState,
          includeTimeoutMargin: true,
        },
      ),
    );
  }

  if (trimmed.startsWith("PC ")) {
    const match = /^PC\s+(-?\d+)\s+#([0-9a-f]{6})$/iu.exec(trimmed);
    if (!match?.[1] || !match[2]) {
      return Math.max(baseTimeoutMs, 20_000);
    }

    const slotIndex = Number.parseInt(match[1], 10);
    const hex = match[2];
    const red = Number.parseInt(hex.slice(0, 2), 16);
    const green = Number.parseInt(hex.slice(2, 4), 16);
    const blue = Number.parseInt(hex.slice(4, 6), 16);
    const estimatedTimeoutMs = estimatePaletteConfigDurationMs(slotIndex, red, green, blue, timing, {
      includeTimeoutMargin: true,
    });
    const finiteTimeoutCandidates = [baseTimeoutMs, estimatedTimeoutMs].filter((timeoutMs) =>
      Number.isFinite(timeoutMs),
    );

    return Math.min(
      PALETTE_CONFIG_ACK_TIMEOUT_CEILING_MS,
      Math.max(PALETTE_CONFIG_ACK_TIMEOUT_FLOOR_MS, ...finiteTimeoutCandidates),
    );
  }

  return baseTimeoutMs;
}

export function updateBasicPaletteStateForCommand(
  command: string,
  basicPaletteState: BasicPaletteTimingState,
): void {
  const trimmed = command.trim();

  if (trimmed === "BC RESET") {
    resetBasicPaletteTimingState(basicPaletteState);
    return;
  }

  const match = /^BC\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/u.exec(trimmed);

  if (!match?.[1] || !match[2] || !match[3]) {
    return;
  }

  updateBasicPaletteTimingState(
    basicPaletteState,
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  );
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Execution stopped."));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Execution stopped."));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function writeBytes(
  port: SerialPortLike,
  payload: string | Buffer | Uint8Array,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number> {
  const timeoutMs = options.timeoutMs ?? SERIAL_WRITE_TIMEOUT_MS;
  const signal = options.signal;
  const byteLength = typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.length;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Execution stopped."));
      return;
    }

    if (!port.isOpen) {
      reject(new SerialDisconnectedError("Serial session is not open."));
      return;
    }

    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      port.off("close", onClose);
      port.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (cb: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      cb();
    };

    const onClose = () => finish(() => reject(new SerialDisconnectedError("Serial port closed during write.")));
    const onError = (error: Error) => finish(() => reject(error));
    const onAbort = () => finish(() => reject(new Error("Execution stopped.")));
    const timer = setTimeout(() => {
      finish(() => reject(new SerialLinkStallError(`Serial write timed out after ${timeoutMs}ms.`)));
    }, timeoutMs);

    port.on("close", onClose);
    port.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      port.write(payload, (error) => {
        if (error) {
          finish(() => reject(error));
          return;
        }
        finish(() => resolve(byteLength));
      });
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))));
    }
  });
}

function writeLine(
  port: SerialPortLike,
  line: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number> {
  return writeBytes(port, `${line}\n`, options);
}

function setPortSignals(
  port: SerialPortLike,
  options: {
    dtr?: boolean;
    rts?: boolean;
    brk?: boolean;
  },
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Execution stopped."));
      return;
    }

    port.set(options, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function updatePortBaudRate(port: SerialPortLike, baudRate: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof port.update !== "function") {
      resolve();
      return;
    }

    port.update({ baudRate }, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function openPort(port: SerialPortLike, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Execution stopped."));
      return;
    }

    if (port.isOpen) {
      resolve();
      return;
    }

    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error("Execution stopped."));
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    port.open((error) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) {
        if (!error && port.isOpen) {
          void closePort(port).catch(() => undefined);
        }
        return;
      }
      settled = true;
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function closePort(port: SerialPortLike): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!port.isOpen) {
      resolve();
      return;
    }

    port.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function isUnsequencedAckLine(line: string): boolean {
  return line === "OK" || line === "ERR" || line.startsWith("OK ") || line.startsWith("ERR ");
}

function isPassiveDeviceLine(line: string): boolean {
  return !parseSequencedAck(line) && !isUnsequencedAckLine(line);
}

/**
 * Bounded ASCII line splitter that safely caps partial lines without leaking memory
 * and can be cleanly swapped to binary COBS framing on the same serial port listener.
 */
class BoundedLineEmitter extends EventEmitter {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;

  constructor(maxBytes = MAX_SERIAL_LINE_BYTES) {
    super();
    this.maxBytes = maxBytes;
  }

  reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
  }

  push(chunk: Buffer): void {
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] === 0x0a) {
        const tail = chunk.subarray(start, index);
        const lineBuf =
          this.chunks.length > 0 ? Buffer.concat([...this.chunks, tail]) : tail;
        this.chunks = [];
        this.bufferedBytes = 0;
        start = index + 1;
        this.emit("data", lineBuf.toString("utf8"));
      }
    }

    if (start < chunk.length) {
      const remainder = chunk.subarray(start);
      if (this.bufferedBytes + remainder.length > this.maxBytes) {
        const combined =
          this.chunks.length > 0 ? Buffer.concat([...this.chunks, remainder]) : remainder;
        const truncated = combined.subarray(combined.length - this.maxBytes);
        this.chunks = [Buffer.from(truncated)];
        this.bufferedBytes = truncated.length;
        this.emit("data", truncated.toString("utf8"));
        this.chunks = [];
        this.bufferedBytes = 0;
      } else {
        this.chunks.push(Buffer.from(remainder));
        this.bufferedBytes += remainder.length;
      }
    }
  }
}

async function stabilizeFreshSerialSession(
  lineEmitter: EventEmitter,
  port: SerialPortLike,
  options: {
    detectWindowMs: number;
    bootTimeoutMs: number;
    postBootSettleMs: number;
    signal?: AbortSignal;
    onDeviceLine?: (line: string) => void;
  },
): Promise<{ sawBoot: boolean; sawBootloaderBanner: boolean }> {
  const startedAt = Date.now();
  let sawActivity = false;
  let sawBoot = false;
  let sawBootloaderBanner = false;
  let lastActivityAt = startedAt;

  const onData = (rawLine: string | Buffer) => {
    const rawText = Buffer.isBuffer(rawLine) ? rawLine.toString("utf8") : rawLine;
    if (ROM_BOOTLOADER_BANNER_RE.test(rawText)) {
      sawBootloaderBanner = true;
    }

    const line = sanitizeDeviceLine(rawLine);
    if (!line) {
      return;
    }

    sawActivity = true;
    lastActivityAt = Date.now();
    if (line.startsWith("BOOT ")) {
      sawBoot = true;
    }
    options.onDeviceLine?.(line);
  };

  lineEmitter.on("data", onData);

  try {
    while (port.isOpen) {
      if (options.signal?.aborted) {
        throw new Error("Execution stopped.");
      }

      const elapsedMs = Date.now() - startedAt;
      const idleMs = Date.now() - lastActivityAt;

      if (sawBootloaderBanner) {
        return { sawBoot, sawBootloaderBanner };
      }

      if (!sawActivity && elapsedMs >= options.detectWindowMs) {
        return { sawBoot, sawBootloaderBanner };
      }

      if (sawBoot && idleMs >= options.postBootSettleMs) {
        return { sawBoot, sawBootloaderBanner };
      }

      if (sawActivity && !sawBoot && elapsedMs >= options.bootTimeoutMs) {
        options.onDeviceLine?.(
          `WARN serial_session=stabilize_timeout boot_seen=false wait_ms=${options.bootTimeoutMs}`,
        );
        return { sawBoot, sawBootloaderBanner };
      }

      await abortableDelay(25, options.signal);
    }

    throw new SerialDisconnectedError("Serial session is not open.");
  } finally {
    lineEmitter.off("data", onData);
  }
}

async function waitForLinePredicate<T>(
  lineEmitter: EventEmitter,
  port: SerialPortLike,
  timeoutMs: number,
  matcher: (line: string, rawText: string) => T | null,
  options: {
    signal?: AbortSignal;
    onDeviceLine?: (line: string) => void;
  } = {},
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Execution stopped."));
      return;
    }

    if (!port.isOpen) {
      reject(new SerialDisconnectedError("Serial session is not open."));
      return;
    }

    let settled = false;

    const cleanup = () => {
      clearTimeout(timeoutId);
      lineEmitter.off("data", onData);
      port.off("close", onClose);
      port.off("error", onError);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (cb: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      cb();
    };

    const timeoutId = setTimeout(() => {
      finish(() => resolve(null));
    }, timeoutMs);

    const onData = (rawLine: string | Buffer) => {
      const rawText = Buffer.isBuffer(rawLine) ? rawLine.toString("utf8") : rawLine;
      const line = sanitizeDeviceLine(rawLine);
      if (!line) {
        return;
      }

      const matched = matcher(line, rawText);
      if (matched !== null) {
        finish(() => resolve(matched));
        return;
      }

      options.onDeviceLine?.(line);
    };

    const onClose = () => finish(() => reject(new SerialDisconnectedError("Serial session is not open.")));
    const onError = (error: Error) => finish(() => reject(error));
    const onAbort = () => finish(() => reject(new Error("Execution stopped.")));

    lineEmitter.on("data", onData);
    port.on("close", onClose);
    port.on("error", onError);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pulseRunModeReset(
  port: SerialPortLike,
  options: {
    controlLineSettleMs: number;
    signal?: AbortSignal;
    onDeviceLine?: (line: string) => void;
  },
): Promise<void> {
  await setPortSignals(port, { dtr: false, rts: true, brk: false }, options.signal);
  options.onDeviceLine?.(
    `INFO serial_session=reset_pulse dtr=false rts=true wait_ms=${SERIAL_OPEN_RESET_PULSE_MS}`,
  );
  await abortableDelay(SERIAL_OPEN_RESET_PULSE_MS, options.signal);
  await setPortSignals(port, { dtr: false, rts: false, brk: false }, options.signal);
  options.onDeviceLine?.(
    `INFO serial_session=reset_release dtr=false rts=false wait_ms=${options.controlLineSettleMs}`,
  );
  await abortableDelay(options.controlLineSettleMs, options.signal);
}

interface V2InFlightEntry {
  commandIndex: number;
  command: string;
  seq: number;
  sentAt: number;
  lastSentAt: number;
  execStartedAt: number | null;
  acked: boolean;
  executed: boolean;
  attempts: number;
  commandTimeoutMs: number;
}

interface PendingCtrlWait {
  resolve: (ack: V2AckPayload) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPongWait {
  resolve: (result: { frame: V2Frame; pong: V2PongPayload }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class SerialCommandSession {
  readonly portPath: string;
  readonly baudRate: number;

  private readonly sessionOptions: SerialSessionOptions;
  private readonly portFactory: SerialPortFactory;
  private port: SerialPortLike | null = null;
  private lineEmitter: BoundedLineEmitter | null = null;
  private readonly cobsDecoder = new CobsFrameDecoder();
  private streamMode: "v1" | "v2" = "v1";
  private protocolVersionValue: 1 | 2 = 1;
  private negotiatedBaudRateValue: number;
  private windowSizeValue = 1;
  private deviceQueueSize = 1;
  private capabilities: HelloCapabilities | null = null;

  private sessionId: string;
  private sessionIdNum: number;
  private sequence: number;
  private ctrlSeqCounter = 0;

  private inputTiming: InputTiming = { ...DEFAULT_SAFE_INPUT_TIMING };
  private readonly basicPaletteState: BasicPaletteTimingState = createBasicPaletteTimingState();

  private interruptAckWait: (() => void) | null = null;
  private openAbortController: AbortController | null = null;
  private lastUsedAtValue: number | null = null;
  private openingPromise: Promise<void> | null = null;
  private closingPromise: Promise<void> | null = null;
  private portDataHandler: ((chunk: Buffer | string) => void) | null = null;
  private portErrorHandler: ((error: Error) => void) | null = null;
  private portCloseHandler: (() => void) | null = null;
  private linePassiveHandler: ((rawLine: string | Buffer) => void) | null = null;
  private foregroundDeviceLineCaptureDepth = 0;
  private passiveDeviceLines: string[] = [];

  // V2 runtime state & telemetry
  private rxCredits = 1;
  private ackedSeq = 0;
  private execSeq = 0;
  private lastDeviceSessionId: number | null = null;
  private btStateCode: number = V2BtState.DISC;
  private execFlags = 0;
  private uptimeMs = 0;
  private freeHeap = 0;
  private btDrops = 0;
  private hidHz = 0;
  private retriesTotal = 0;
  private crcErrorsTotal = 0;
  private reconnectsTotal = 0;
  private bytesTxTotal = 0;
  private bytesRxTotal = 0;
  private lastHeartbeatAt: number | null = null;
  private lastValidRxAt = 0;
  private rttSamples: number[] = [];
  private latestRttMs: number | null = null;
  private pausedAt: number | null = null;
  private abortPending: Promise<V2AckPayload | null> | null = null;
  private v2Aborted = false;
  private activeInFlight = new Map<number, V2InFlightEntry>();
  private activeV2FrameListener: ((frame: V2Frame) => void) | null = null;
  private pendingCtrls = new Map<number, PendingCtrlWait>();
  private pendingPongs = new Map<number, PendingPongWait>();
  private idleHeartbeatTimer: NodeJS.Timeout | null = null;
  private isSending = false;

  constructor(path: string, baudRate: number, options: SerialSessionOptions = {}) {
    this.portPath = preferSerialPath(path);
    this.baudRate = baudRate;
    this.negotiatedBaudRateValue = baudRate;
    this.sessionOptions = options;
    this.portFactory = options.portFactory ?? defaultPortFactory;
    this.sessionId = options.resumeSessionId ?? createSessionId();
    this.sessionIdNum = sessionIdHexToU32(this.sessionId);
    this.sequence = options.initialSequence ?? 1;
  }

  get isConnected(): boolean {
    return this.port?.isOpen === true;
  }

  get lastUsedAt(): number | null {
    return this.lastUsedAtValue;
  }

  get protocolVersion(): 1 | 2 {
    return this.protocolVersionValue;
  }

  get activeBaudRate(): number {
    return this.negotiatedBaudRateValue;
  }

  get currentSessionId(): string {
    return this.sessionId;
  }

  get currentSequence(): number {
    return this.sequence;
  }

  get lastExecutedSeq(): number {
    return this.execSeq;
  }

  get deviceCapabilities(): ReadonlySet<string> {
    return this.capabilities?.caps ?? new Set<string>();
  }

  hasCapability(capability: string): boolean {
    return this.capabilities?.caps.has(capability.toUpperCase()) ?? false;
  }

  get lastAckedSeq(): number {
    return this.ackedSeq;
  }

  get lastObservedDeviceSessionId(): string | null {
    return this.lastDeviceSessionId !== null ? u32ToSessionIdHex(this.lastDeviceSessionId) : null;
  }

  get btState(): BtLinkStateName {
    return btStateName(this.btStateCode);
  }

  get currentCapabilities(): HelloCapabilities | null {
    return this.capabilities;
  }

  incrementReconnectCount(): void {
    this.reconnectsTotal += 1;
  }

  setReconnectCount(count: number): void {
    this.reconnectsTotal = count;
  }

  pendingTimeouts(): Map<number, number> {
    return new Map([...this.activeInFlight].map(([seq, entry]) => [seq, entry.commandTimeoutMs]));
  }

  syncAfterHotResume(previous: SerialCommandSession, drained: string[]): void {
    this.sequence = this.execSeq + 1;
    this.inputTiming = previous.inputTiming;
    this.basicPaletteState.slotRows = [...previous.basicPaletteState.slotRows];
    this.basicPaletteState.slotCols = [...previous.basicPaletteState.slotCols];
    for (const command of drained) this.updateTimingStateForCommand(command);
  }

  getMetrics(): TransportMetricsSnapshot {
    let p95RttMs: number | null = null;
    if (this.rttSamples.length > 0) {
      const sorted = [...this.rttSamples].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
      p95RttMs = sorted[idx] ?? null;
    }

    return {
      protocolVersion: this.protocolVersionValue,
      baudRate: this.negotiatedBaudRateValue,
      windowSize: this.windowSizeValue,
      inFlightCount: this.activeInFlight.size,
      rxCredits: this.rxCredits,
      ackedSeq: this.ackedSeq,
      execSeq: this.execSeq,
      rttMs: this.latestRttMs,
      p95RttMs,
      retries: this.retriesTotal,
      crcErrors: this.crcErrorsTotal,
      reconnects: this.reconnectsTotal,
      btState: btStateName(this.btStateCode),
      btDrops: this.btDrops,
      hidHz: this.hidHz,
      uptimeMs: this.uptimeMs,
      freeHeap: this.freeHeap,
      lastHeartbeatAt: this.lastHeartbeatAt,
      bytesTx: this.bytesTxTotal,
      bytesRx: this.bytesRxTotal,
    };
  }

  private emitMetrics(overrideCallback?: (metrics: TransportMetricsSnapshot) => void): void {
    const snapshot = this.getMetrics();
    overrideCallback?.(snapshot);
    this.sessionOptions.onMetrics?.(snapshot);
  }

  private recordRtt(rttMs: number): void {
    this.latestRttMs = rttMs;
    this.rttSamples.push(rttMs);
    if (this.rttSamples.length > 64) {
      this.rttSamples.shift();
    }
  }

  private nextCtrlSeq(): number {
    this.ctrlSeqCounter = (this.ctrlSeqCounter + 1) & 0x7fffffff;
    if (this.ctrlSeqCounter === 0) {
      this.ctrlSeqCounter = 1;
    }
    return (0x80000000 | this.ctrlSeqCounter) >>> 0;
  }

  async open(onDeviceLine?: (line: string) => void): Promise<void> {
    if (this.port?.isOpen && this.lineEmitter) {
      return;
    }

    if (this.openingPromise) {
      await this.openingPromise;
      return;
    }

    const openAbortController = new AbortController();
    this.openAbortController = openAbortController;
    const signal = openAbortController.signal;

    const preferV2 = this.sessionOptions.preferV2 !== false;
    const handshakeBaud = preferV2 && this.baudRate > 115200 ? 115200 : this.baudRate;
    const initialOpenBaud = this.sessionOptions.resumeV2Baud ?? handshakeBaud;
    const port = this.portFactory({
      path: this.portPath,
      baudRate: initialOpenBaud,
      autoOpen: false,
      hupcl: false,
    });
    const lineEmitter = new BoundedLineEmitter(MAX_SERIAL_LINE_BYTES);
    this.port = port;
    this.lineEmitter = lineEmitter;
    this.capabilities = null;
    this.protocolVersionValue = 1;
    this.streamMode = this.sessionOptions.resumeV2Baud ? "v2" : "v1";
    this.cobsDecoder.reset();
    this.attachPortLifecycleHandlers(port, lineEmitter);

    const openingPromise = (async () => {
      await openPort(port, signal);

      if (this.port !== port || !port.isOpen) {
        throw new SerialDisconnectedError("Serial session is not open.");
      }

      const controlSettleMs =
        this.sessionOptions.controlLineSettleMs ?? SERIAL_OPEN_CONTROL_LINE_SETTLE_MS;
      const detectWindowMs =
        this.sessionOptions.resetDetectWindowMs ?? SERIAL_OPEN_RESET_DETECT_WINDOW_MS;
      const postBootSettleMs =
        this.sessionOptions.postBootSettleMs ?? SERIAL_OPEN_POST_BOOT_SETTLE_MS;

      onDeviceLine?.(`INFO serial_session=open port=${this.portPath} baud=${initialOpenBaud}`);
      try {
        await setPortSignals(port, { dtr: false, rts: false, brk: false }, signal);
        onDeviceLine?.(
          `INFO serial_session=signals dtr=false rts=false wait_ms=${controlSettleMs}`,
        );
        await abortableDelay(controlSettleMs, signal);
      } catch (error) {
        if (signal.aborted) {
          throw new Error("Execution stopped.");
        }
        const message = error instanceof Error ? error.message : String(error);
        onDeviceLine?.(`WARN serial_session=signals_failed reason=${message}`);
      }

      // Hot-reconnect fast path: try V2 PING at previously negotiated baud BEFORE touching 115200/v1.
      if (this.sessionOptions.resumeV2Baud) {
        this.streamMode = "v2";
        this.cobsDecoder.reset();
        const hotPong = await this.tryV2Ping(
          port,
          this.sessionOptions.hotPingTimeoutMs ?? V2_HOT_PING_TIMEOUT_MS,
          signal,
        );
        if (hotPong) {
          this.protocolVersionValue = 2;
          this.negotiatedBaudRateValue = this.sessionOptions.resumeV2Baud;
          this.capabilities = this.sessionOptions.resumeCapabilities ?? null;
          this.windowSizeValue = Math.min(V2_DEFAULT_WINDOW, this.capabilities?.window ?? 1);
          this.applyPongTelemetry(hotPong.frame, hotPong.pong);
          onDeviceLine?.(
            `INFO serial_session=hot_resume proto=2 baud=${this.negotiatedBaudRateValue} exec_seq=${this.execSeq} bt=${this.btState}`,
          );
          this.lastUsedAtValue = Date.now();
          this.startIdleHeartbeat();
          this.emitMetrics();
          return;
        }

        // Device either reverted to 115200 or rebooted; drop back to v1 handshake baud.
        this.streamMode = "v1";
        lineEmitter.reset();
        await updatePortBaudRate(port, handshakeBaud);
        await abortableDelay(this.sessionOptions.baudSwitchSettleMs ?? V2_BAUD_SWITCH_SETTLE_MS, signal);
      }

      onDeviceLine?.(
        `INFO serial_session=stabilizing detect_ms=${detectWindowMs} boot_timeout_ms=${SERIAL_OPEN_BOOT_TIMEOUT_MS}`,
      );
      this.beginForegroundDeviceLineCapture();
      try {
        const stabilization = await stabilizeFreshSerialSession(lineEmitter, port, {
          detectWindowMs,
          bootTimeoutMs: SERIAL_OPEN_BOOT_TIMEOUT_MS,
          postBootSettleMs,
          signal,
          ...(onDeviceLine ? { onDeviceLine } : {}),
        });

        if (stabilization.sawBootloaderBanner) {
          onDeviceLine?.("WARN serial_session=rom_bootloader_detected action=pulse_run_reset");
          await pulseRunModeReset(port, {
            controlLineSettleMs: controlSettleMs,
            signal,
            ...(onDeviceLine ? { onDeviceLine } : {}),
          });
          await stabilizeFreshSerialSession(lineEmitter, port, {
            detectWindowMs,
            bootTimeoutMs: SERIAL_OPEN_BOOT_TIMEOUT_MS,
            postBootSettleMs,
            signal,
            ...(onDeviceLine ? { onDeviceLine } : {}),
          });
        }

        if (preferV2) {
          const upgraded = await this.tryNegotiateProtocolV2(port, lineEmitter, signal, onDeviceLine);
          if (upgraded) {
            this.lastUsedAtValue = Date.now();
            this.startIdleHeartbeat();
            this.emitMetrics();
            return;
          }
        }

        // Legacy v1 fallback probe (non-destructive: NEVER pulses reset unless explicitly requested).
        await this.probeV1Readiness(port, lineEmitter, signal, controlSettleMs, onDeviceLine);
      } finally {
        this.endForegroundDeviceLineCapture();
      }

      if (this.port !== port || !port.isOpen) {
        throw new SerialDisconnectedError("Serial session is not open.");
      }
      this.protocolVersionValue = 1;
      this.negotiatedBaudRateValue = handshakeBaud;
      this.windowSizeValue = 1;
      this.lastUsedAtValue = Date.now();
      this.emitMetrics();
    })();
    this.openingPromise = openingPromise;

    try {
      await openingPromise;
    } catch (error) {
      this.stopIdleHeartbeat();
      if (port.isOpen) {
        await closePort(port).catch(() => undefined);
      }

      if (this.port === port) {
        this.detachPortLifecycleHandlers(port, lineEmitter);
        this.passiveDeviceLines = [];
        this.foregroundDeviceLineCaptureDepth = 0;
        this.port = null;
        this.lineEmitter = null;
      } else {
        this.detachPortLifecycleHandlers(port, lineEmitter);
      }

      throw error;
    } finally {
      if (this.openingPromise === openingPromise) {
        this.openingPromise = null;
      }
      if (this.openAbortController === openAbortController) {
        this.openAbortController = null;
      }
    }
  }

  private async tryNegotiateProtocolV2(
    port: SerialPortLike,
    lineEmitter: BoundedLineEmitter,
    signal: AbortSignal,
    onDeviceLine?: (line: string) => void,
  ): Promise<boolean> {
    const helloTimeoutMs = this.sessionOptions.helloTimeoutMs ?? V2_HELLO_PROBE_TIMEOUT_MS;
    onDeviceLine?.(`INFO serial_session=probe command=HELLO timeout_ms=${helloTimeoutMs}`);

    const readHello = async () => {
      const capsWait = waitForLinePredicate<HelloCapabilities | "UNSUPPORTED">(
        lineEmitter,
        port,
        helloTimeoutMs,
        (line) => {
          const parsed = parseHelloCapabilities(line);
          if (parsed) {
            return parsed;
          }
          if (line === "ERR" || line.startsWith("ERR ")) {
            return "UNSUPPORTED";
          }
          return null;
        },
        { signal, ...(onDeviceLine ? { onDeviceLine } : {}) },
      );
      this.bytesTxTotal += await writeLine(port, "HELLO", { signal });
      return capsWait;
    };
    let caps = await readHello();
    if (!caps && !this.sessionOptions.resumeV2Baud) {
      // After a host crash a previously upgraded board can still be listening at high baud.
      // Only leave an idle v2 session. Never take over a running queue.
      this.streamMode = "v2";
      for (const baud of V2_BAUD_LADDER) {
        await updatePortBaudRate(port, baud);
        this.cobsDecoder.reset();
        await writeBytes(port, Buffer.from([0]), { signal, timeoutMs: V2_PING_TIMEOUT_MS });
        const active = await this.tryV2Ping(port, this.sessionOptions.hotPingTimeoutMs ?? V2_HOT_PING_TIMEOUT_MS, signal);
        if (!active) continue;
        if (active.pong.ackedSeq !== active.pong.execSeq || (active.pong.execFlags & V2ExecFlag.BUSY)) {
          throw new Error("设备仍在执行上一批指令，请确认停笔后再连接。");
        }
        this.protocolVersionValue = 2;
        const exit = await this.sendControlOp(V2CtrlOp.EXIT_V2);
        this.protocolVersionValue = 1;
        if (exit?.status !== V2AckStatus.OK) throw new Error("无法退出原串口会话，请重新连接设备。");
        break;
      }
      this.streamMode = "v1";
      lineEmitter.reset();
      await updatePortBaudRate(port, 115200);
      await abortableDelay(this.sessionOptions.baudSwitchSettleMs ?? V2_BAUD_SWITCH_SETTLE_MS, signal);
      caps = await readHello();
    }

    if (!caps || caps === "UNSUPPORTED") {
      onDeviceLine?.("INFO serial_session=v2_unavailable fallback=v1");
      return false;
    }

    this.capabilities = caps;
    const maxPreferredBaud =
      this.sessionOptions.maxV2Baud ??
      (this.baudRate > 115200 ? this.baudRate : 921600);
    const quietFlag = this.sessionOptions.quietV2 === false ? 0 : 1;
    const candidateBauds = V2_BAUD_LADDER.filter(
      (baud) => baud <= caps.maxBaud && baud <= maxPreferredBaud,
    );
    const ladder = candidateBauds.length > 0 ? candidateBauds : [115200];

    for (let index = 0; index < ladder.length; index += 1) {
      const targetBaud = ladder[index] ?? 115200;
      onDeviceLine?.(
        `INFO serial_session=proto_v2_upgrade baud=${targetBaud} quiet=${quietFlag} window=${Math.min(V2_DEFAULT_WINDOW, caps.window)}`,
      );
      this.streamMode = "v1";
      lineEmitter.reset();

      const protoAckWait = waitForLinePredicate(
        lineEmitter,
        port,
        V2_PROTO_UPGRADE_TIMEOUT_MS,
        (line) => parseProtoV2Ack(line),
        { signal, ...(onDeviceLine ? { onDeviceLine } : {}) },
      );
      this.bytesTxTotal += await writeLine(port, `PROTO V2 ${targetBaud} ${quietFlag}`, { signal });
      const protoAck = await protoAckWait;

      if (!protoAck || protoAck.baudRate !== targetBaud) {
        onDeviceLine?.(`WARN serial_session=proto_v2_ack_missing baud=${targetBaud}`);
        continue;
      }

      await abortableDelay(this.sessionOptions.baudSwitchSettleMs ?? V2_BAUD_SWITCH_SETTLE_MS, signal);
      await updatePortBaudRate(port, targetBaud);
      this.streamMode = "v2";
      this.cobsDecoder.reset();

      const pongResult =
        (await this.tryV2Ping(port, V2_PING_TIMEOUT_MS, signal)) ??
        (await this.tryV2Ping(port, V2_PING_TIMEOUT_MS, signal));

      if (pongResult) {
        this.protocolVersionValue = 2;
        this.negotiatedBaudRateValue = targetBaud;
        this.windowSizeValue = Math.min(V2_DEFAULT_WINDOW, Math.max(1, caps.window));
        this.deviceQueueSize = Math.max(this.windowSizeValue, caps.queue);
        this.applyPongTelemetry(pongResult.frame, pongResult.pong);
        onDeviceLine?.(
          `INFO serial_session=v2_ready baud=${targetBaud} window=${this.windowSizeValue} credits=${this.rxCredits} bt=${this.btState}`,
        );
        return true;
      }

      // Baud validation failed; revert host to 115200 and wait for ESP32 auto-revert before trying next baud.
      onDeviceLine?.(`WARN serial_session=v2_baud_failed baud=${targetBaud} action=fallback`);
      this.streamMode = "v1";
      lineEmitter.reset();
      await updatePortBaudRate(port, 115200);

      if (index < ladder.length - 1 && targetBaud !== 115200) {
        await this.waitForAutoRevertToV1(port, lineEmitter, signal, onDeviceLine);
      }
    }

    onDeviceLine?.("WARN serial_session=v2_negotiation_exhausted fallback=v1");
    return false;
  }

  private async waitForAutoRevertToV1(
    port: SerialPortLike,
    lineEmitter: BoundedLineEmitter,
    signal: AbortSignal,
    onDeviceLine?: (line: string) => void,
  ): Promise<void> {
    const deadline = Date.now() + (this.sessionOptions.autoRevertWaitMs ?? V2_AUTO_REVERT_MS + 750);
    while (Date.now() < deadline && port.isOpen) {
      if (signal.aborted) {
        throw new Error("Execution stopped.");
      }
      await abortableDelay(100, signal);
      const capsWait = waitForLinePredicate(
        lineEmitter,
        port,
        450,
        (line) => parseHelloCapabilities(line),
        { signal, ...(onDeviceLine ? { onDeviceLine } : {}) },
      );
      this.bytesTxTotal += await writeLine(port, "HELLO", { signal });
      const caps = await capsWait;
      if (caps) {
        this.capabilities = caps;
        return;
      }
    }
  }

  private async probeV1Readiness(
    port: SerialPortLike,
    lineEmitter: BoundedLineEmitter,
    signal: AbortSignal,
    controlLineSettleMs: number,
    onDeviceLine?: (line: string) => void,
  ): Promise<void> {
    const attemptProbe = async (phase: "initial" | "post-reset"): Promise<boolean> => {
      onDeviceLine?.(
        `INFO serial_session=probe phase=${phase} command=I timeout_ms=${SERIAL_OPEN_READY_PROBE_TIMEOUT_MS}`,
      );
      const matchWait = waitForLinePredicate(
        lineEmitter,
        port,
        SERIAL_OPEN_READY_PROBE_TIMEOUT_MS,
        (line) => {
          const ack = parseSequencedAck(line);
          if (ack && ack.type === "ok") {
            return true;
          }
          if (line === "OK" || line.startsWith("OK ")) {
            return true;
          }
          return null;
        },
        { signal, ...(onDeviceLine ? { onDeviceLine } : {}) },
      );
      this.bytesTxTotal += await writeLine(port, "I", { signal });
      const matched = await matchWait;

      if (!matched) {
        onDeviceLine?.(
          `WARN serial_session=probe_timeout phase=${phase} timeout_ms=${SERIAL_OPEN_READY_PROBE_TIMEOUT_MS}`,
        );
        return false;
      }

      onDeviceLine?.(`INFO serial_session=probe_ready phase=${phase}`);
      return true;
    };

    if (await attemptProbe("initial")) {
      return;
    }

    if (this.sessionOptions.allowResetPulse === true) {
      await pulseRunModeReset(port, {
        controlLineSettleMs,
        signal,
        ...(onDeviceLine ? { onDeviceLine } : {}),
      });
      await stabilizeFreshSerialSession(lineEmitter, port, {
        detectWindowMs: this.sessionOptions.resetDetectWindowMs ?? SERIAL_OPEN_RESET_DETECT_WINDOW_MS,
        bootTimeoutMs: SERIAL_OPEN_BOOT_TIMEOUT_MS,
        postBootSettleMs: this.sessionOptions.postBootSettleMs ?? SERIAL_OPEN_POST_BOOT_SETTLE_MS,
        signal,
        ...(onDeviceLine ? { onDeviceLine } : {}),
      });
      if (await attemptProbe("post-reset")) {
        return;
      }
    }

    throw new SerialLinkStallError(
      `Serial session did not become ready after ${SERIAL_OPEN_READY_PROBE_TIMEOUT_MS}ms.`,
    );
  }

  private async tryV2Ping(
    port: SerialPortLike,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ frame: V2Frame; pong: V2PongPayload } | null> {
    if (!port.isOpen || this.streamMode !== "v2") {
      return null;
    }

    const seq = this.nextCtrlSeq();
    const sentAt = Date.now();

    const waitPromise = new Promise<{ frame: V2Frame; pong: V2PongPayload } | null>((resolve) => {
      const onAbort = () => {
        const entry = this.pendingPongs.get(seq);
        if (entry) {
          clearTimeout(entry.timer);
          this.pendingPongs.delete(seq);
        }
        resolve(null);
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        this.pendingPongs.delete(seq);
        resolve(null);
      }, timeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingPongs.set(seq, {
        resolve: (result) => {
          signal?.removeEventListener("abort", onAbort);
          this.recordRtt(Math.max(0, Date.now() - sentAt));
          resolve(result);
        },
        reject: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(null);
        },
        timer,
      });
    });

    try {
      const wire = encodePingWireFrame(this.sessionIdNum, seq);
      this.bytesTxTotal += await writeBytes(port, wire, { timeoutMs, ...(signal ? { signal } : {}) });
    } catch {
      const entry = this.pendingPongs.get(seq);
      if (entry) {
        clearTimeout(entry.timer);
        this.pendingPongs.delete(seq);
      }
      return null;
    }

    return waitPromise;
  }

  async ping(timeoutMs = V2_PING_TIMEOUT_MS): Promise<V2PongPayload | null> {
    if (!this.port?.isOpen || this.protocolVersionValue !== 2) {
      return null;
    }

    const result = await this.tryV2Ping(this.port, timeoutMs);
    if (!result) {
      return null;
    }

    this.applyPongTelemetry(result.frame, result.pong);
    this.emitMetrics();
    return result.pong;
  }

  sendControlOp(op: V2CtrlOpValue, timeoutMs = 600): Promise<V2AckPayload | null> {
    if (op !== V2CtrlOp.ABORT) return this.requestControl(op, timeoutMs);
    // Stop, reset and an in-flight failure may all request the same queue flush.
    this.v2Aborted = true;
    this.abortPending ??= this.requestControl(op, timeoutMs);
    return this.abortPending;
  }

  private isStopped(ack: V2AckPayload | null): boolean {
    return ack?.status === V2AckStatus.OK && !(ack.execFlags & V2ExecFlag.BUSY) && ack.ackedSeq === ack.execSeq;
  }

  async abortAndConfirm(): Promise<void> {
    if (!this.isStopped(await this.sendControlOp(V2CtrlOp.ABORT))) {
      throw new Error("无法确认设备已经停笔，请检查设备和画布后再继续。");
    }
  }

  private async requestControl(op: V2CtrlOpValue, timeoutMs: number): Promise<V2AckPayload | null> {
    if (op === V2CtrlOp.PAUSE) {
      this.pausedAt ??= Date.now();
    } else if (op === V2CtrlOp.RESUME && this.pausedAt !== null) {
      const pausedMs = Date.now() - this.pausedAt;
      for (const entry of this.activeInFlight.values()) {
        if (entry.execStartedAt !== null) entry.execStartedAt += pausedMs;
        entry.lastSentAt += pausedMs;
      }
      this.lastValidRxAt = Date.now();
      this.pausedAt = null;
    }

    // A lost control frame leaves the accepted window running. Retry idempotent controls once
    // within the original budget, unless a later pause/resume/stop has superseded this request.
    const abort = op === V2CtrlOp.ABORT;
    const pauseOrResume = op === V2CtrlOp.PAUSE || op === V2CtrlOp.RESUME;
    const firstWait = abort || pauseOrResume ? Math.min(50, timeoutMs) : timeoutMs;
    const batch = this.activeV2FrameListener;
    let ack = await this.writeControlOp(op, firstWait);
    const stillCurrent = () => abort || (
      batch === this.activeV2FrameListener &&
      !this.v2Aborted &&
      (op === V2CtrlOp.PAUSE) === (this.pausedAt !== null)
    );
    if (!ack && this.isConnected && firstWait < timeoutMs && stillCurrent()) {
      this.retriesTotal++;
      ack = await this.writeControlOp(op, timeoutMs - firstWait);
    }
    if (abort || (pauseOrResume && ack?.status !== V2AckStatus.OK && stillCurrent())) {
      this.interruptAckWait?.();
    }
    return ack;
  }

  private async writeControlOp(op: V2CtrlOpValue, timeoutMs: number): Promise<V2AckPayload | null> {
    if (!this.port?.isOpen || this.protocolVersionValue !== 2) return null;
    const seq = this.nextCtrlSeq();
    const sentAt = Date.now();
    const waitPromise = new Promise<V2AckPayload | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCtrls.delete(seq);
        resolve(null);
      }, timeoutMs);

      this.pendingCtrls.set(seq, {
        resolve: (ack) => {
          this.recordRtt(Math.max(0, Date.now() - sentAt));
          resolve(ack);
        },
        reject: () => resolve(null),
        timer,
      });
    });

    try {
      const wire = encodeCtrlWireFrame(this.sessionIdNum, seq, op);
      this.bytesTxTotal += await writeBytes(this.port, wire, { timeoutMs });
    } catch {
      const pending = this.pendingCtrls.get(seq);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingCtrls.delete(seq);
      }
      return null;
    }

    const ack = await waitPromise;
    if (ack) {
      this.applyAckTelemetry(ack);
      if (op === V2CtrlOp.ABORT && ack.status === V2AckStatus.OK) {
        // The board discarded the accepted tail and rolled lastEnqueuedSeq back to lastExecSeq.
        this.sequence = ack.execSeq + 1;
        this.ackedSeq = this.execSeq = ack.execSeq;
        this.activeInFlight.clear();
      }
      this.emitMetrics();
    }
    return ack;
  }

  async close(options: { preserveDeviceSession?: boolean } = {}): Promise<void> {
    this.stopIdleHeartbeat();
    this.openAbortController?.abort();

    const port = this.port;
    const lineEmitter = this.lineEmitter;

    if (!port) {
      return;
    }

    if (this.closingPromise) {
      await this.closingPromise;
      return;
    }

    const openingPromise = this.openingPromise;
    this.closingPromise = (async () => {
      try {
        if (port.isOpen && !openingPromise && !options.preserveDeviceSession && this.protocolVersionValue === 2) {
          if (this.isSending) await this.sendControlOp(V2CtrlOp.ABORT);
          // Keep a possibly running queue in v2 so a later connection can detect it.
          if (!this.abortPending || this.isStopped(await this.abortPending)) {
            await this.sendControlOp(V2CtrlOp.EXIT_V2);
          }
        }
        this.interruptAckWait?.();
        this.interruptAckWait = null;
        this.rejectAllPendingV2Waits(new SerialDisconnectedError("Serial session closed."));
        // Close the descriptor immediately so any in-progress open/probe unblocks without waiting 26s.
        if (port.isOpen) {
          await closePort(port).catch(() => undefined);
        }

        if (openingPromise) {
          await Promise.race([openingPromise.catch(() => undefined), abortableDelay(100)]);
        }

        if (port.isOpen) {
          await closePort(port);
        }
      } finally {
        this.detachPortLifecycleHandlers(port, lineEmitter);
        this.passiveDeviceLines = [];
        this.foregroundDeviceLineCaptureDepth = 0;
        this.activeInFlight.clear();
        this.activeV2FrameListener = null;

        if (this.port === port) {
          this.port = null;
          this.lineEmitter = null;
        }

        if (this.openingPromise === openingPromise) {
          this.openingPromise = null;
        }

        this.closingPromise = null;
      }
    })();

    await this.closingPromise;
  }

  private rejectAllPendingV2Waits(error: Error): void {
    for (const [seq, pending] of this.pendingCtrls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingCtrls.delete(seq);
    }

    for (const [seq, pending] of this.pendingPongs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingPongs.delete(seq);
    }
  }

  private applyAckTelemetry(ack: V2AckPayload): void {
    this.rxCredits = ack.rxCredits;
    if (ack.ackedSeq > this.ackedSeq) {
      this.ackedSeq = ack.ackedSeq;
    }
    if (ack.execSeq > this.execSeq) {
      this.execSeq = ack.execSeq;
    }
    this.btStateCode = ack.btState;
    this.execFlags = ack.execFlags;
    this.lastValidRxAt = Date.now();
  }

  private applyPongTelemetry(frame: V2Frame, pong: V2PongPayload): void {
    this.lastDeviceSessionId = frame.sessionId;
    this.rxCredits = pong.rxCredits;
    // An idle board can still advertise the previous process's sequence numbers.
    const sameSession = frame.sessionId === this.sessionIdNum;
    this.ackedSeq = sameSession ? pong.ackedSeq : 0;
    this.execSeq = sameSession ? pong.execSeq : 0;
    this.btStateCode = pong.btState;
    this.execFlags = pong.execFlags;
    this.uptimeMs = pong.uptimeMs;
    this.freeHeap = pong.freeHeap;
    this.btDrops = pong.btDrops;
    this.hidHz = pong.hidHz;
    this.lastHeartbeatAt = Date.now();
    this.lastValidRxAt = this.lastHeartbeatAt;
  }

  private startIdleHeartbeat(): void {
    this.stopIdleHeartbeat();
    if (this.protocolVersionValue !== 2) {
      return;
    }
    const intervalMs = Math.max(1_000, (this.sessionOptions.heartbeatIntervalMs ?? V2_HEARTBEAT_INTERVAL_MS) * 4);
    this.idleHeartbeatTimer = setInterval(() => {
      if (this.isSending || !this.port?.isOpen || this.protocolVersionValue !== 2) {
        return;
      }
      void this.ping(V2_PING_TIMEOUT_MS);
    }, intervalMs);
    this.idleHeartbeatTimer.unref?.();
  }

  private stopIdleHeartbeat(): void {
    if (!this.idleHeartbeatTimer) {
      return;
    }
    clearInterval(this.idleHeartbeatTimer);
    this.idleHeartbeatTimer = null;
  }

  private handleIncomingV2Frame(frame: V2Frame): void {
    this.lastValidRxAt = Date.now();

    if (frame.type === V2FrameType.PONG) {
      const pong = decodePongPayload(frame.payload);
      if (!pong) {
        this.crcErrorsTotal += 1;
        return;
      }
      const pending = this.pendingPongs.get(frame.seq);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPongs.delete(frame.seq);
        pending.resolve({ frame, pong });
      }
      this.applyPongTelemetry(frame, pong);
      this.activeV2FrameListener?.(frame);
      this.emitMetrics();
      return;
    }

    if (frame.type === V2FrameType.ACK) {
      const ack = decodeAckPayload(frame.payload);
      if (!ack) {
        this.crcErrorsTotal += 1;
        return;
      }
      const pendingCtrl = this.pendingCtrls.get(frame.seq);
      if (pendingCtrl) {
        clearTimeout(pendingCtrl.timer);
        this.pendingCtrls.delete(frame.seq);
        pendingCtrl.resolve(ack);
        return;
      }
      this.activeV2FrameListener?.(frame);
      return;
    }

    if (frame.type === V2FrameType.EXEC) {
      this.activeV2FrameListener?.(frame);
      return;
    }

    if (frame.type === V2FrameType.EVENT) {
      const text = Buffer.from(frame.payload).toString("utf8").trim();
      if (text.length > 0) {
        this.sessionOptions.onDeviceEvent?.(text);
        if (this.foregroundDeviceLineCaptureDepth === 0) {
          this.passiveDeviceLines.push(text);
          if (this.passiveDeviceLines.length > PASSIVE_DEVICE_LINE_BUFFER_LIMIT) {
            this.passiveDeviceLines.splice(
              0,
              this.passiveDeviceLines.length - PASSIVE_DEVICE_LINE_BUFFER_LIMIT,
            );
          }
        }
        this.activeV2FrameListener?.(frame);
      }
    }
  }

  private attachPortLifecycleHandlers(port: SerialPortLike, lineEmitter: BoundedLineEmitter): void {
    this.portDataHandler = (rawChunk: Buffer | string) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
      this.bytesRxTotal += chunk.length;

      if (this.streamMode === "v2") {
        const decoded = this.cobsDecoder.push(chunk);
        this.crcErrorsTotal += decoded.corruptCount + decoded.overflowCount;
        for (const frame of decoded.frames) {
          this.handleIncomingV2Frame(frame);
        }
        return;
      }

      lineEmitter.push(chunk);
    };

    this.linePassiveHandler = (rawLine: string | Buffer) => {
      if (this.foregroundDeviceLineCaptureDepth > 0) {
        return;
      }

      const line = sanitizeDeviceLine(rawLine);
      if (!line || !isPassiveDeviceLine(line)) {
        return;
      }

      this.sessionOptions.onDeviceEvent?.(line);
      this.passiveDeviceLines.push(line);
      if (this.passiveDeviceLines.length > PASSIVE_DEVICE_LINE_BUFFER_LIMIT) {
        this.passiveDeviceLines.splice(
          0,
          this.passiveDeviceLines.length - PASSIVE_DEVICE_LINE_BUFFER_LIMIT,
        );
      }
    };

    this.portErrorHandler = () => {
      queueMicrotask(() => {
        if (this.port === port) {
          void this.close({ preserveDeviceSession: true }).catch(() => undefined);
        }
      });
    };

    this.portCloseHandler = () => {
      this.stopIdleHeartbeat();
      this.rejectAllPendingV2Waits(new SerialDisconnectedError("Serial port closed."));
      if (this.port === port) {
        this.detachPortLifecycleHandlers(port, lineEmitter);
        this.passiveDeviceLines = [];
        this.foregroundDeviceLineCaptureDepth = 0;
        this.port = null;
        this.lineEmitter = null;
        this.openingPromise = null;
      } else {
        this.detachPortLifecycleHandlers(port, lineEmitter);
      }
    };

    port.on("data", this.portDataHandler);
    port.on("error", this.portErrorHandler);
    port.on("close", this.portCloseHandler);
    lineEmitter.on("data", this.linePassiveHandler);
  }

  private detachPortLifecycleHandlers(
    port: SerialPortLike,
    lineEmitter: BoundedLineEmitter | null,
  ): void {
    if (this.portDataHandler) {
      port.off("data", this.portDataHandler);
      this.portDataHandler = null;
    }

    if (this.portErrorHandler) {
      port.off("error", this.portErrorHandler);
      this.portErrorHandler = null;
    }

    if (this.portCloseHandler) {
      port.off("close", this.portCloseHandler);
      this.portCloseHandler = null;
    }

    if (lineEmitter && this.linePassiveHandler) {
      lineEmitter.off("data", this.linePassiveHandler);
      this.linePassiveHandler = null;
    }

    lineEmitter?.removeAllListeners();
  }

  private beginForegroundDeviceLineCapture(): void {
    this.foregroundDeviceLineCaptureDepth += 1;
  }

  private endForegroundDeviceLineCapture(): void {
    if (this.foregroundDeviceLineCaptureDepth > 0) {
      this.foregroundDeviceLineCaptureDepth -= 1;
    }
  }

  private flushPassiveDeviceLines(onDeviceLine?: (line: string) => void): void {
    if (!onDeviceLine || this.passiveDeviceLines.length === 0) {
      return;
    }

    const pendingLines = this.passiveDeviceLines.splice(0, this.passiveDeviceLines.length);
    pendingLines.forEach((line) => onDeviceLine(line));
  }

  private updateTimingStateForCommand(command: string): void {
    const parsedCfg = parseInputConfigCommand(command);
    if (parsedCfg) {
      this.inputTiming = { ...this.inputTiming, ...parsedCfg };
    } else {
      const parsedT = parseTimingCommand(command, this.inputTiming.homeMs);
      if (parsedT) {
        this.inputTiming = { ...this.inputTiming, ...parsedT };
      }
    }
    updateBasicPaletteStateForCommand(command, this.basicPaletteState);
  }

  async send(commands: string[], options: SerialCommandSendOptions): Promise<void> {
    await this.open(options.onDeviceLine);

    if (!this.port?.isOpen || !this.lineEmitter) {
      throw new SerialDisconnectedError("Serial session is not open.");
    }

    if (this.abortPending) {
      await this.abortAndConfirm();
      this.abortPending = null;
    }
    // Preflight the whole plan before sending even the first setup/menu command.
    const legacyLines = new Map<number, string[]>();
    for (const [index, raw] of commands.entries()) {
      const command = raw.trim();
      if (/^FILL(?:\s|$)/u.test(command)) {
        if (!this.hasCapability("FILL")) {
          throw new Error("当前固件或串口模式不支持 FILL，请关闭油漆桶重新生成，或升级固件并启用 v2。");
        }
        if (!parseFillCommand(command)) throw new Error(`无效的油漆桶参数 ${command}`);
      } else if (/^POLY(?:\s|$)/u.test(command)) {
        const segments = parsePolyCommand(command);
        if (!segments) throw new Error(`无效的折线指令 ${command}`);
        if (this.hasCapability("POLY")) continue;
        if (this.protocolVersionValue !== 1 || segments.some(({ dir }) => dir.length !== 1)) {
          throw new Error("当前固件不支持此 POLY 指令，请升级固件并启用 v2。");
        }
        legacyLines.set(index, segments.map(({ dir, steps }) => {
          const { dx, dy } = POLY_DIRECTION_DELTAS[dir];
          return `L ${dx * steps} ${dy * steps}`;
        }));
      }
    }
    this.isSending = true;
    this.pausedAt = null;
    this.v2Aborted = false;

    try {
      this.flushPassiveDeviceLines(options.onDeviceLine);
      if (this.protocolVersionValue === 2) {
        await this.sendPipelinedV2(commands, options);
      } else {
        await this.sendStopAndWaitV1(commands, legacyLines, options);
      }
      this.flushPassiveDeviceLines(options.onDeviceLine);
    } finally {
      this.isSending = false;
      this.interruptAckWait = null;
      options.onInterruptReady?.(null);
      this.emitMetrics(options.onMetrics);
    }
  }

  private async sendStopAndWaitV1(
    commands: string[],
    legacyLines: Map<number, string[]>,
    options: SerialCommandSendOptions,
  ): Promise<void> {
    for (const [index, command] of commands.entries()) {
      for (const line of legacyLines.get(index) ?? [command]) {
        await this.sendV1Command(line, index, options);
      }
      await options.onProgress?.({
        index: index + 1,
        total: commands.length,
        command,
      });
    }
  }

  private async sendV1Command(command: string, index: number, options: SerialCommandSendOptions): Promise<void> {
    this.flushPassiveDeviceLines(options.onDeviceLine);
    await options.beforeCommand?.();

    if (options.shouldStop?.()) {
      throw new Error("Execution stopped.");
    }

    let attempt = 0;
    let sent = false;
    const commandSequence = this.sequence;
    const framedCommand = formatSequencedCommand(this.sessionId, commandSequence, command);

    while (!sent) {
      const port = this.port;
      const lineEmitter = this.lineEmitter;
      if (!port || !port.isOpen || !lineEmitter) {
        throw new SerialDisconnectedError("Serial session is not open.");
      }

      const attemptAbort = new AbortController();
      const abortAttempt = () => attemptAbort.abort();
      this.interruptAckWait = abortAttempt;
      options.onInterruptReady?.(abortAttempt);

      this.beginForegroundDeviceLineCapture();
      try {
        const sentAt = Date.now();
        const ackPromise = waitForAck(
          lineEmitter,
          port as unknown as SerialPort,
          getAckTimeoutForCommand(
            command,
            options.ackTimeoutMs,
            this.inputTiming,
            this.basicPaletteState,
          ),
          {
            sessionId: this.sessionId,
            sequence: commandSequence,
          },
          {
            ...(options.onDeviceLine ? { onDeviceLine: options.onDeviceLine } : {}),
            onInterruptReady: (interrupt) => {
              this.interruptAckWait = interrupt;
              options.onInterruptReady?.(interrupt);
            },
          },
        );
        this.bytesTxTotal += await writeLine(port, framedCommand, { signal: attemptAbort.signal });
        await ackPromise;
        this.recordRtt(Math.max(0, Date.now() - sentAt));
        sent = true;
      } catch (error) {
        if (options.shouldStop?.()) {
          throw new Error("Execution stopped.");
        }

        if (error instanceof SerialDisconnectedError || !this.port?.isOpen) {
          throw error;
        }

        if (isControllerInputReportFailure(error)) {
          throw error;
        }

        if (attempt >= options.retries) {
          throw error;
        }

        this.retriesTotal += 1;
        const message = error instanceof Error ? error.message : String(error);
        options.onDeviceLine?.(
          `WARN retry command=${index + 1} attempt=${attempt + 1} reason=${message}`,
        );
        attempt += 1;
      } finally {
        this.endForegroundDeviceLineCapture();
      }
    }

    this.ackedSeq = commandSequence;
    this.execSeq = commandSequence;
    this.updateTimingStateForCommand(command);
    this.sequence += 1;
    this.lastUsedAtValue = Date.now();
    this.emitMetrics(options.onMetrics);
  }

  private async sendPipelinedV2(
    commands: string[],
    options: SerialCommandSendOptions,
  ): Promise<void> {
    if (commands.length === 0) {
      return;
    }

    const port = this.port;
    if (!port || !port.isOpen) {
      throw new SerialDisconnectedError("Serial session is not open.");
    }

    const heartbeatIntervalMs = this.sessionOptions.heartbeatIntervalMs ?? V2_HEARTBEAT_INTERVAL_MS;
    const livenessTimeoutMs = this.sessionOptions.livenessTimeoutMs ?? V2_LIVENESS_TIMEOUT_MS;
    const ackResendMs = this.sessionOptions.ackResendMs ?? V2_ACK_RESEND_MS;

    const batchStartSeq = this.sequence;
    const batchEndSeq = batchStartSeq + commands.length - 1;
    let nextToSendIndex = 0;
    let highestReportedExecSeq = batchStartSeq - 1;
    const inFlight = this.activeInFlight;
    inFlight.clear();

    // Maintain a shadow timing model for calculating timeout ceilings as commands are queued.
    let dispatchTiming: InputTiming = { ...this.inputTiming };
    const dispatchBasicPalette: BasicPaletteTimingState = {
      slotRows: [...this.basicPaletteState.slotRows],
      slotCols: [...this.basicPaletteState.slotCols],
    };

    this.lastValidRxAt = Date.now();
    this.beginForegroundDeviceLineCapture();

    let settled = false;
    let progressChain: Promise<void> = Promise.resolve();
    let resolveBatch!: () => void;
    let rejectBatch!: (error: Error) => void;
    const batchPromise = new Promise<void>((resolve, reject) => {
      resolveBatch = resolve;
      rejectBatch = reject;
    });

    let schedulerTimer: NodeJS.Timeout | null = null;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let dispatchRunning = false;
    let dispatchRequested = false;

    const cleanup = () => {
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      this.activeV2FrameListener = null;
      port.off("close", onPortClose);
      port.off("error", onPortError);
      this.endForegroundDeviceLineCapture();
    };

    const failBatch = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectBatch(error);
    };

    const completeBatch = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      void progressChain.then(
        () => resolveBatch(),
        (err) => rejectBatch(err instanceof Error ? err : new Error(String(err))),
      );
    };

    const onPortClose = () => {
      if (options.shouldStop?.() || this.v2Aborted) {
        failBatch(new Error("Execution stopped."));
      } else {
        failBatch(new SerialDisconnectedError("Serial port closed while streaming."));
      }
    };

    const onPortError = (error: Error) => {
      failBatch(error);
    };

    const onInterrupt = () => {
      this.v2Aborted = true;
      failBatch(new Error("Execution stopped."));
    };

    this.interruptAckWait = onInterrupt;
    options.onInterruptReady?.(onInterrupt);
    port.on("close", onPortClose);
    port.on("error", onPortError);

    const advanceExecProgress = (newExecSeq: number) => {
      const clampedExecSeq = Math.min(newExecSeq, batchEndSeq);
      if (clampedExecSeq <= highestReportedExecSeq) {
        return;
      }

      const startSeq = highestReportedExecSeq + 1;
      highestReportedExecSeq = clampedExecSeq;

      for (let seq = startSeq; seq <= clampedExecSeq; seq += 1) {
        const entry = inFlight.get(seq);
        if (entry) {
          entry.executed = true;
          inFlight.delete(seq);
        }
        const cmdIndex = seq - batchStartSeq;
        const cmd = commands[cmdIndex];
        if (cmd !== undefined) {
          this.updateTimingStateForCommand(cmd);
          this.lastUsedAtValue = Date.now();
          progressChain = progressChain.then(() =>
            options.onProgress?.({ index: cmdIndex + 1, total: commands.length, command: cmd }),
          );
          // Observe persistence failures immediately, even if no more EXECs arrive.
          void progressChain.catch((error: unknown) =>
            failBatch(error instanceof Error ? error : new Error(String(error))),
          );
        }
      }

      this.emitMetrics(options.onMetrics);

      if (highestReportedExecSeq >= batchEndSeq && nextToSendIndex >= commands.length) {
        completeBatch();
      }
    };

    let lastGapCueAckedSeq = -1;
    let lastGapCueAt = 0;

    const sendEntryFrame = async (entry: V2InFlightEntry): Promise<void> => {
      if (settled) {
        return;
      }
      const activePort = this.port;
      if (!activePort || !activePort.isOpen) {
        throw new SerialDisconnectedError("Serial session is not open.");
      }

      const now = Date.now();
      entry.lastSentAt = now;
      if (entry.attempts === 0) {
        entry.sentAt = now;
      }
      entry.attempts += 1;

      const wire = encodeCmdWireFrame(this.sessionIdNum, entry.seq, entry.command);
      this.bytesTxTotal += await writeBytes(activePort, wire, { timeoutMs: SERIAL_WRITE_TIMEOUT_MS });
    };

    const pumpWindow = async () => {
      if (settled) {
        return;
      }
      if (dispatchRunning) {
        dispatchRequested = true;
        return;
      }
      dispatchRunning = true;

      try {
        do {
          dispatchRequested = false;

          if (options.shouldStop?.() || this.v2Aborted) {
            failBatch(new Error("Execution stopped."));
            return;
          }

          if (this.pausedAt !== null) {
            return;
          }

          // Allow external pause gate (e.g. SerialAckSender / ManagedSerialSessionSender).
          if (options.beforeCommand) {
            await options.beforeCommand();
            if (settled) {
              return;
            }
            if (options.shouldStop?.() || this.v2Aborted) {
              failBatch(new Error("Execution stopped."));
              return;
            }
          }

          const now = Date.now();

          // 1. Retransmit any unacked entries whose ACK resend timer expired (strictly ascending seq order).
          const unackedEntries = [...inFlight.values()]
            .filter((entry) => !entry.acked && !entry.executed)
            .sort((a, b) => a.seq - b.seq);
          for (const entry of unackedEntries) {
            if (settled || this.pausedAt !== null || this.v2Aborted || options.shouldStop?.()) {
              break;
            }
            if (entry.acked || entry.executed) {
              continue;
            }
            if (now - entry.lastSentAt >= ackResendMs) {
              if (entry.attempts > options.retries + 3) {
                failBatch(
                  new SerialLinkStallError(
                    `Command seq=${entry.seq} exceeded unacked resend limit (${entry.attempts}).`,
                  ),
                );
                return;
              }
              this.retriesTotal += 1;
              options.onDeviceLine?.(
                `WARN retry command=${entry.commandIndex + 1} seq=${entry.seq} attempt=${entry.attempts} reason=ack_timeout`,
              );
              await sendEntryFrame(entry);
            }
          }

          // 2. Fill remaining sliding window while credits are available.
          while (
            !settled &&
            this.pausedAt === null &&
            !this.v2Aborted &&
            !options.shouldStop?.() &&
            nextToSendIndex < commands.length &&
            inFlight.size < this.windowSizeValue &&
            this.rxCredits > 0
          ) {
            const cmdIndex = nextToSendIndex;
            const command = commands[cmdIndex];
            if (command === undefined) {
              break;
            }
            nextToSendIndex += 1;

            const seq = this.sequence;
            this.sequence += 1;
            const commandTimeoutMs = getAckTimeoutForCommand(
              command,
              options.ackTimeoutMs,
              dispatchTiming,
              dispatchBasicPalette,
            );
            const parsedCfg = parseInputConfigCommand(command);
            if (parsedCfg) {
              dispatchTiming = { ...dispatchTiming, ...parsedCfg };
            } else {
              const parsedT = parseTimingCommand(command, dispatchTiming.homeMs);
              if (parsedT) {
                dispatchTiming = { ...dispatchTiming, ...parsedT };
              }
            }
            updateBasicPaletteStateForCommand(command, dispatchBasicPalette);

            const entry: V2InFlightEntry = {
              commandIndex: cmdIndex,
              command,
              seq,
              sentAt: Date.now(),
              lastSentAt: 0,
              execStartedAt: null,
              acked: false,
              executed: false,
              attempts: 0,
              commandTimeoutMs,
            };
            inFlight.set(seq, entry);
            this.rxCredits = Math.max(0, this.rxCredits - 1);
            await sendEntryFrame(entry);
          }

          this.emitMetrics(options.onMetrics);
        } while (dispatchRequested && !settled);
      } catch (error) {
        failBatch(error instanceof Error ? error : new Error(String(error)));
      } finally {
        dispatchRunning = false;
      }
    };

    const handleStatusFrame = (frame: V2Frame, ack: V2AckPayload) => {
      if (frame.sessionId !== this.sessionIdNum && frame.sessionId !== 0) {
        failBatch(
          new SerialLinkStallError(
            `Device session changed unexpectedly (expected ${this.sessionId}, got ${u32ToSessionIdHex(frame.sessionId)}).`,
          ),
        );
        return;
      }

      this.applyAckTelemetry(ack);

      if (frame.type === V2FrameType.ACK) {
        const entry = inFlight.get(frame.seq);
        if (entry) {
          if (ack.status === V2AckStatus.OK || ack.status === V2AckStatus.DUP) {
            if (!entry.acked) {
              entry.acked = true;
              this.recordRtt(Math.max(0, Date.now() - entry.sentAt));
            }
          } else if (ack.status === V2AckStatus.FULL) {
            this.rxCredits = 0;
            entry.lastSentAt = 0; // Eligible for resend once credits replenish.
          } else if (ack.status === V2AckStatus.ABORTED) {
            failBatch(new Error("Execution stopped."));
            return;
          } else if (ack.status === V2AckStatus.ERR) {
            const reason = ack.text || "device command error";
            if (isControllerInputReportFailure(reason)) {
              failBatch(new SerialBtLinkError(`Device returned ERR ${this.sessionId} ${frame.seq} ${reason}`));
              return;
            }
            const isSequenceGapError =
              /sequence expected/iu.test(reason) && ack.ackedSeq < entry.seq;
            if (isSequenceGapError) {
              const now = Date.now();
              if (lastGapCueAckedSeq !== ack.ackedSeq || now - lastGapCueAt >= ackResendMs) {
                lastGapCueAckedSeq = ack.ackedSeq;
                lastGapCueAt = now;
                let queuedCount = 0;
                for (const pending of inFlight.values()) {
                  if (!pending.acked && !pending.executed && pending.seq > ack.ackedSeq) {
                    pending.lastSentAt = 0;
                    queuedCount += 1;
                  }
                }
                if (queuedCount > 0) {
                  options.onDeviceLine?.(
                    `WARN gap_retransmit acked_seq=${ack.ackedSeq} trigger_seq=${frame.seq} queued=${queuedCount} reason=${reason}`,
                  );
                }
              }
            } else {
              if (entry.attempts > options.retries) {
                failBatch(new Error(`Device returned ERR ${this.sessionId} ${frame.seq} ${reason}`));
                return;
              }
              this.retriesTotal += 1;
              options.onDeviceLine?.(
                `WARN retry command=${entry.commandIndex + 1} seq=${entry.seq} attempt=${entry.attempts} reason=${reason}`,
              );
              entry.acked = false;
              entry.lastSentAt = 0;
            }
          }
        }
      } else if (frame.type === V2FrameType.EXEC) {
        if (ack.status === V2AckStatus.ABORTED) {
          // Older boards flush the dependent tail before reporting the failed command.
          if (!this.v2Aborted && frame.seq > ack.execSeq + 1) return;
          failBatch(new Error(this.v2Aborted ? "Execution stopped." : "Device aborted execution."));
          return;
        }
        if (ack.status === V2AckStatus.ERR) {
          const reason = ack.text || "controller input report failed";
          if (isControllerInputReportFailure(reason)) {
            failBatch(new SerialBtLinkError(reason));
            return;
          }
          failBatch(new Error(`Device returned ERR ${this.sessionId} ${frame.seq} ${reason}`));
          return;
        }
      }

      // Cumulative acked_seq reconciliation: if an ACK frame was dropped, later ACK/EXEC/PONG covers it.
      if (ack.ackedSeq >= batchStartSeq) {
        for (const entry of inFlight.values()) {
          if (entry.seq <= ack.ackedSeq && !entry.acked) {
            entry.acked = true;
          }
        }
      }

      if (ack.execSeq >= batchStartSeq) {
        advanceExecProgress(ack.execSeq);
      }

      if (!settled) {
        void pumpWindow();
      }
    };

    this.activeV2FrameListener = (frame: V2Frame) => {
      if (settled) {
        return;
      }

      if (frame.type === V2FrameType.EVENT) {
        const text = Buffer.from(frame.payload).toString("utf8").trim();
        if (text.length > 0) {
          options.onDeviceLine?.(text);
          if (isDirectControllerInputReportFailureLine(text)) {
            failBatch(new SerialBtLinkError("controller input report failed"));
          }
        }
        return;
      }

      if (frame.type === V2FrameType.ACK || frame.type === V2FrameType.EXEC) {
        const ack = decodeAckPayload(frame.payload);
        if (ack) {
          handleStatusFrame(frame, ack);
        }
        return;
      }

      if (frame.type === V2FrameType.PONG) {
        const pong = decodePongPayload(frame.payload);
        if (pong) {
          handleStatusFrame(frame, pong);
        }
      }
    };

    // Tier-1 liveness heartbeat + Tier-2 execution watchdog & retransmit ticker.
    const tickIntervalMs = Math.min(50, Math.max(10, Math.floor(ackResendMs / 4)));
    schedulerTimer = setInterval(() => {
      if (settled) {
        return;
      }

      if (options.shouldStop?.() || this.v2Aborted) {
        failBatch(new Error("Execution stopped."));
        return;
      }

      const now = Date.now();

      // Tier 1: Liveness watchdog (while active and not paused).
      if (this.pausedAt === null && now - this.lastValidRxAt >= livenessTimeoutMs) {
        failBatch(
          new SerialLinkStallError(
            `Serial v2 link liveness timeout (${now - this.lastValidRxAt}ms without response).`,
          ),
        );
        return;
      }

      // ACK means queued. Only the first unexecuted command can be running.
      const head = inFlight.get(highestReportedExecSeq + 1);
      if (this.pausedAt === null && head?.acked) {
        head.execStartedAt ??= now;
        if (now - head.execStartedAt > head.commandTimeoutMs) {
          failBatch(new Error(
            `Timed out waiting for EXEC on command ${head.commandIndex + 1} (${head.command}) after ${head.commandTimeoutMs}ms.`,
          ));
          return;
        }
      }

      void pumpWindow();
    }, tickIntervalMs);

    heartbeatTimer = setInterval(() => {
      if (settled || !this.port?.isOpen) {
        return;
      }
      const now = Date.now();
      if (now - this.lastValidRxAt >= Math.floor(heartbeatIntervalMs * 0.8)) {
        void this.tryV2Ping(this.port, Math.min(V2_PING_TIMEOUT_MS, heartbeatIntervalMs));
      }
    }, heartbeatIntervalMs);

    void pumpWindow();
    try {
      await batchPromise;
    } catch (error) {
      // A disconnected link may still be hot-resumable. Do not discard its queue.
      if (this.v2Aborted || (this.isConnected && !(error instanceof SerialLinkStallError || error instanceof SerialDisconnectedError))) {
        await this.abortAndConfirm();
      }
      await progressChain;
      throw error;
    }
  }
}

export class SerialSessionManager {
  private session: SerialCommandSession | null = null;
  private activeSupervisor: SupervisedSessionHandle | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pendingOperations = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly sessionListeners = new Set<(snapshot: SerialSessionSnapshot) => void>();
  private readonly deviceEventListeners = new Set<(line: string) => void>();

  constructor(
    private readonly idleTimeoutMs = DEFAULT_SERIAL_SESSION_IDLE_TIMEOUT_MS,
    private readonly defaultSessionOptions: SerialSessionOptions = {},
  ) {}

  onSessionUpdate(listener: (snapshot: SerialSessionSnapshot) => void): () => void {
    this.sessionListeners.add(listener);
    return () => {
      this.sessionListeners.delete(listener);
    };
  }

  onDeviceEvent(listener: (line: string) => void): () => void {
    this.deviceEventListeners.add(listener);
    return () => {
      this.deviceEventListeners.delete(listener);
    };
  }

  private notifySessionUpdate(): void {
    const snap = this.snapshot();
    for (const listener of this.sessionListeners) {
      listener(snap);
    }
  }

  private resolveLiveSession(): SerialCommandSession | null {
    return this.activeSupervisor?.getSession() ?? this.session;
  }

  snapshot(): SerialSessionSnapshot {
    const liveSession = this.resolveLiveSession();
    return {
      connected: liveSession?.isConnected === true,
      portPath: liveSession?.portPath ?? null,
      baudRate: liveSession?.activeBaudRate ?? liveSession?.baudRate ?? null,
      busy: this.pendingOperations > 0,
      idleTimeoutMs: this.idleTimeoutMs,
      lastUsedAt: liveSession?.lastUsedAt ?? null,
      ...(liveSession
        ? {
            protocolVersion: liveSession.protocolVersion,
            transportMetrics: liveSession.getMetrics(),
          }
        : {
            transportMetrics: null,
          }),
      ...(this.activeSupervisor
        ? {
            supervisorState: this.activeSupervisor.state,
          }
        : {}),
    };
  }

  getActiveSession(): SerialCommandSession | null {
    return this.resolveLiveSession();
  }

  createManagedSessionOptions(overrideOptions: SerialSessionOptions = {}): SerialSessionOptions {
    return {
      ...this.defaultSessionOptions,
      ...overrideOptions,
      onMetrics: (metrics) => {
        this.defaultSessionOptions.onMetrics?.(metrics);
        overrideOptions.onMetrics?.(metrics);
        this.notifySessionUpdate();
      },
      onDeviceEvent: (line) => {
        this.defaultSessionOptions.onDeviceEvent?.(line);
        overrideOptions.onDeviceEvent?.(line);
        for (const listener of this.deviceEventListeners) {
          listener(line);
        }
      },
    };
  }

  async pauseActive(): Promise<boolean> {
    if (this.activeSupervisor) {
      this.activeSupervisor.pause();
      this.notifySessionUpdate();
      return true;
    }
    if (!this.session || this.session.protocolVersion !== 2) {
      return false;
    }
    const ack = await this.session.sendControlOp(V2CtrlOp.PAUSE);
    return ack !== null;
  }

  async resumeActive(): Promise<boolean> {
    if (this.activeSupervisor) {
      this.activeSupervisor.resume();
      this.notifySessionUpdate();
      return true;
    }
    if (!this.session || this.session.protocolVersion !== 2) {
      return false;
    }
    const ack = await this.session.sendControlOp(V2CtrlOp.RESUME);
    return ack !== null;
  }

  async abortActive(): Promise<boolean> {
    if (this.activeSupervisor) {
      this.activeSupervisor.stop();
      this.notifySessionUpdate();
      return true;
    }
    if (!this.session || this.session.protocolVersion !== 2 || !this.session.isConnected) {
      return false;
    }
    const ack = await this.session.sendControlOp(V2CtrlOp.ABORT);
    return ack !== null;
  }

  async runSupervisedOperation<T>(
    supervisor: SupervisedSessionHandle,
    operation: (context: {
      existingSession: SerialCommandSession | null;
      sessionOptions: SerialSessionOptions;
      notifyUpdate: () => void;
    }) => Promise<{ result: T; session: SerialCommandSession | null }>,
  ): Promise<T> {
    this.pendingOperations += 1;
    this.clearIdleTimer();
    this.notifySessionUpdate();

    let operationResult: T | undefined;
    const queuedRun = this.queue.then(async () => {
      const previousSession = this.session;
      this.session = null;
      this.activeSupervisor = supervisor;
      this.notifySessionUpdate();

      let reclaimedSession: SerialCommandSession | null = null;
      let thrownError: unknown = null;
      try {
        const outcome = await operation({
          existingSession: previousSession,
          sessionOptions: this.createManagedSessionOptions(),
          notifyUpdate: () => this.notifySessionUpdate(),
        });
        operationResult = outcome.result;
        reclaimedSession = outcome.session;
      } catch (error) {
        thrownError = error;
        throw error;
      } finally {
        const detached = reclaimedSession ?? supervisor.detachSession?.() ?? supervisor.getSession();
        this.activeSupervisor = null;
        const isCleanV2Stop =
          thrownError instanceof Error &&
          thrownError.message === "Execution stopped." &&
          detached?.protocolVersion === 2 &&
          detached.isConnected;
        if ((thrownError === null || isCleanV2Stop) && detached?.isConnected) {
          this.session = detached;
        } else {
          this.session = null;
          await detached?.close().catch(() => undefined);
        }
        if (previousSession && previousSession !== detached && previousSession.isConnected) {
          await previousSession.close().catch(() => undefined);
        }
        this.notifySessionUpdate();
      }
    });

    this.queue = queuedRun.catch(() => undefined);

    try {
      await queuedRun;
      return operationResult as T;
    } finally {
      this.pendingOperations -= 1;
      if (this.pendingOperations === 0) {
        this.scheduleIdleClose();
      }
      this.notifySessionUpdate();
    }
  }

  async send(
    commands: string[],
    options: {
      path: string;
      baudRate: number;
      sessionOptions?: SerialSessionOptions;
    } & SerialCommandSendOptions,
  ): Promise<void> {
    this.pendingOperations += 1;
    this.clearIdleTimer();
    this.notifySessionUpdate();

    const queuedSend = this.queue.then(async () => {
      try {
        const session = await this.getSession(
          options.path,
          options.baudRate,
          options.onDeviceLine,
          options.sessionOptions,
        );
        await session.send(commands, options);
      } catch (error) {
        const isStoppedInV2 =
          error instanceof Error &&
          error.message === "Execution stopped." &&
          this.session?.protocolVersion === 2 &&
          this.session.isConnected;
        if (!isStoppedInV2) {
          await this.closeCurrentSession();
        }
        throw error;
      }
    });

    this.queue = queuedSend.catch(() => undefined);

    try {
      await queuedSend;
    } finally {
      this.pendingOperations -= 1;
      if (this.pendingOperations === 0) {
        this.scheduleIdleClose();
      }
      this.notifySessionUpdate();
    }
  }

  async disconnect(options: { force?: boolean } = {}): Promise<SerialSessionSnapshot> {
    if (this.pendingOperations > 0 && options.force !== true) {
      throw new Error("Serial session is busy.");
    }

    this.clearIdleTimer();
    const supervisor = this.activeSupervisor;
    if (supervisor) {
      await supervisor.close().catch(() => undefined);
    }
    await this.closeCurrentSession();
    const snap = this.snapshot();
    this.notifySessionUpdate();
    return snap;
  }

  private async getSession(
    path: string,
    baudRate: number,
    onDeviceLine?: (line: string) => void,
    sessionOptions?: SerialSessionOptions,
  ): Promise<SerialCommandSession> {
    const preferredPath = preferSerialPath(path);

    if (
      !this.session ||
      !this.session.isConnected ||
      this.session.portPath !== preferredPath ||
      this.session.baudRate !== baudRate
    ) {
      await this.closeCurrentSession();
      const mergedOptions: SerialSessionOptions = {
        ...this.defaultSessionOptions,
        ...sessionOptions,
        onMetrics: (metrics) => {
          this.defaultSessionOptions.onMetrics?.(metrics);
          sessionOptions?.onMetrics?.(metrics);
          this.notifySessionUpdate();
        },
        onDeviceEvent: (line) => {
          this.defaultSessionOptions.onDeviceEvent?.(line);
          sessionOptions?.onDeviceEvent?.(line);
          for (const listener of this.deviceEventListeners) {
            listener(line);
          }
        },
      };
      this.session = new SerialCommandSession(preferredPath, baudRate, mergedOptions);
      onDeviceLine?.(`INFO serial_session=create port=${preferredPath} baud=${baudRate}`);
    } else {
      onDeviceLine?.(`INFO serial_session=reuse port=${preferredPath} baud=${this.session.activeBaudRate}`);
    }

    return this.session;
  }

  private async closeCurrentSession(): Promise<void> {
    const session = this.session;
    this.session = null;
    await session?.close();
  }

  private scheduleIdleClose(): void {
    if (this.idleTimeoutMs <= 0 || !this.session?.isConnected) {
      return;
    }

    this.idleTimer = setTimeout(() => {
      void this.disconnect({ force: true });
    }, this.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) {
      return;
    }

    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

export class SerialAckSender implements SenderControls {
  private paused = false;
  private stopped = false;
  private activeSession: SerialCommandSession | null = null;
  private interruptAckWait: (() => void) | null = null;

  pause(): void {
    this.paused = true;
    if (this.activeSession?.protocolVersion === 2) {
      void this.activeSession.sendControlOp(V2CtrlOp.PAUSE);
    }
  }

  resume(): void {
    this.paused = false;
    if (this.activeSession?.protocolVersion === 2) {
      void this.activeSession.sendControlOp(V2CtrlOp.RESUME);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.activeSession?.protocolVersion === 2 && this.activeSession.isConnected) {
      void this.activeSession.sendControlOp(V2CtrlOp.ABORT).finally(() => {
        this.interruptAckWait?.();
        this.interruptAckWait = null;
      });
      return;
    }

    this.interruptAckWait?.();
    this.interruptAckWait = null;

    void this.activeSession?.close().catch(() => undefined);
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.paused && !this.stopped) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async send(
    commands: string[],
    options: {
      path: string;
      baudRate: number;
      ackTimeoutMs: number;
      retries: number;
      onProgress?: (progress: ProgressUpdate) => Promise<void> | void;
      onDeviceLine?: (line: string) => void;
      onMetrics?: (metrics: TransportMetricsSnapshot) => void;
      sessionOptions?: SerialSessionOptions;
    },
  ): Promise<void> {
    this.paused = false;
    this.stopped = false;

    const session = new SerialCommandSession(options.path, options.baudRate, options.sessionOptions);
    this.activeSession = session;

    try {
      await session.send(commands, {
        ackTimeoutMs: options.ackTimeoutMs,
        retries: options.retries,
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.onDeviceLine ? { onDeviceLine: options.onDeviceLine } : {}),
        ...(options.onMetrics ? { onMetrics: options.onMetrics } : {}),
        beforeCommand: () => this.waitWhilePaused(),
        shouldStop: () => this.stopped,
        onInterruptReady: (interrupt) => {
          this.interruptAckWait = interrupt;
        },
      });
    } finally {
      this.interruptAckWait = null;
      this.activeSession = null;
      await session.close();
    }
  }
}

export { V2CtrlOp, V2ExecFlag };
