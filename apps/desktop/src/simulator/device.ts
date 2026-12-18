import { DEFAULT_PALETTE_SLOT_CELLS, OFFICIAL_COLOR_GRID } from "../config/officialPalette.js";
import { getLineCommandMetrics } from "../protocol/lineMetrics.js";
import {
  createBasicPaletteTimingState,
  estimateBasicPaletteConfigDurationMs,
  estimateColorSelectDurationMs,
  estimatePaletteConfigDurationMs,
  resetBasicPaletteTimingState,
  updateBasicPaletteTimingState,
  type BasicPaletteTimingState,
} from "../protocol/paletteTiming.js";
import { parseSequencedFrame, type SequencedFrame } from "../protocol/sequencing.js";
import {
  DEFAULT_SAFE_INPUT_TIMING,
  estimateFillCommandDurationMs,
  parseFillCommand,
  parseInputConfigCommand,
  parseTimingCommand,
  type InputTiming,
} from "../protocol/timing.js";
import type { BrushShape, BrushSize, PolyDirection, PolySegment } from "../types.js";

const VALID_BUTTON_TOKENS = new Set([
  "A",
  "B",
  "X",
  "Y",
  "L",
  "R",
  "ZL",
  "ZR",
  "+",
  "PLUS",
  "-",
  "MINUS",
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

const BRUSH_SIZES_BY_COL: readonly BrushSize[] = [1, 3, 7, 13, 19, 27];

const POLY_DIR_DELTAS: Record<PolyDirection, { dx: number; dy: number }> = {
  U: { dx: 0, dy: -1 },
  D: { dx: 0, dy: 1 },
  L: { dx: -1, dy: 0 },
  R: { dx: 1, dy: 0 },
  UR: { dx: 1, dy: -1 },
  UL: { dx: -1, dy: -1 },
  DR: { dx: 1, dy: 1 },
  DL: { dx: -1, dy: 1 },
};

function parseMoveCommand(line: string): { dx: number; dy: number; mode: "discrete" | "diagonal" | "hold" } | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 3 && parts.length !== 4) {
    return null;
  }

  const dx = Number.parseInt(parts[1] ?? "", 10);
  const dy = Number.parseInt(parts[2] ?? "", 10);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    return null;
  }

  let mode: "discrete" | "diagonal" | "hold" = "discrete";
  if (parts.length === 4) {
    if (parts[3] === "D") {
      mode = "diagonal";
    } else if (parts[3] === "H") {
      mode = "hold";
    } else {
      return null;
    }
  }

  return { dx, dy, mode };
}

function parseLineCommand(line: string): { dx: number; dy: number; stride: number } | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 3 && parts.length !== 4) {
    return null;
  }

  const dx = Number.parseInt(parts[1] ?? "", 10);
  const dy = Number.parseInt(parts[2] ?? "", 10);
  const stride = parts.length === 4 ? Number.parseInt(parts[3] ?? "", 10) : 1;

  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(stride) || stride <= 0) {
    return null;
  }

  return { dx, dy, stride };
}

function parsePolyCommand(line: string): PolySegment[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("POLY ")) {
    return null;
  }

  const tokens = trimmed.slice(5).trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 32) {
    return null;
  }

  const segments: PolySegment[] = [];
  let totalSteps = 0;

  for (const token of tokens) {
    const match = /^(UR|UL|DR|DL|U|D|L|R)(\d+)$/u.exec(token);
    if (!match?.[1] || !match[2]) {
      return null;
    }
    const dir = match[1] as PolyDirection;
    const steps = Number.parseInt(match[2], 10);
    if (!Number.isFinite(steps) || steps <= 0) {
      return null;
    }
    totalSteps += steps;
    if (totalSteps > 512) {
      return null;
    }
    segments.push({ dir, steps });
  }

  return segments;
}

function parseStickCommand(line: string): { x: number; y: number; ms: number } | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 4 || parts[0] !== "STICK") {
    return null;
  }

  const x = Number.parseInt(parts[1] ?? "", 10);
  const y = Number.parseInt(parts[2] ?? "", 10);
  const ms = Number.parseInt(parts[3] ?? "", 10);

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(ms) ||
    x < -1 ||
    x > 1 ||
    y < -1 ||
    y > 1 ||
    (x === 0 && y === 0) ||
    ms <= 0
  ) {
    return null;
  }

  return { x, y, ms };
}

function parseButtonCommand(line: string): string | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 2 || parts[0] !== "BTN") {
    return null;
  }

  const token = parts[1] ?? "";
  return VALID_BUTTON_TOKENS.has(token) ? token : null;
}

function parseHoldCommand(line: string): { button: string; holdMs: number } | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 3 || parts[0] !== "HOLD") {
    return null;
  }
  const button = parts[1] ?? "";
  const holdMs = Number.parseInt(parts[2] ?? "", 10);
  if (!VALID_BUTTON_TOKENS.has(button) || !Number.isFinite(holdMs) || holdMs <= 0 || holdMs > 60_000) {
    return null;
  }
  return { button, holdMs };
}

function parseTapCommand(line: string): { button: string; count: number } | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 3 || parts[0] !== "TAP") {
    return null;
  }
  const button = parts[1] ?? "";
  const count = Number.parseInt(parts[2] ?? "", 10);
  if (!VALID_BUTTON_TOKENS.has(button) || !Number.isFinite(count) || count <= 0 || count > 2_000) {
    return null;
  }
  return { button, count };
}

function parseBasicColorCommand(line: string): { slotIndex: number; row: number; col: number } | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 4 || parts[0] !== "BC") {
    return null;
  }
  const slotIndex = Number.parseInt(parts[1] ?? "", 10);
  const row = Number.parseInt(parts[2] ?? "", 10);
  const col = Number.parseInt(parts[3] ?? "", 10);
  if (!Number.isFinite(slotIndex) || !Number.isFinite(row) || !Number.isFinite(col)) {
    return null;
  }
  return { slotIndex, row, col };
}

function parsePaletteConfigCommand(
  line: string,
): { slotIndex: number; hex: string; red: number; green: number; blue: number } | null {
  const match = /^PC\s+(-?\d+)\s+#?([0-9a-f]{6})$/iu.exec(line.trim());
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const slotIndex = Number.parseInt(match[1], 10);
  const hex = match[2].toUpperCase();
  return {
    slotIndex,
    hex: `#${hex}`,
    red: Number.parseInt(hex.slice(0, 2), 16),
    green: Number.parseInt(hex.slice(2, 4), 16),
    blue: Number.parseInt(hex.slice(4, 6), 16),
  };
}

function parseOneInt(line: string): number | null {
  const parts = line.trim().split(/\s+/u);
  if (parts.length !== 2) {
    return null;
  }

  const value = Number.parseInt(parts[1] ?? "", 10);
  return Number.isFinite(value) ? value : null;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SimulatedDeviceOptions {
  canvasWidth?: number;
  canvasHeight?: number;
  enableCanvasBounds?: boolean;
  initialCursor?: { x: number; y: number };
  initialBrushSize?: BrushSize;
  initialBrushShape?: BrushShape;
  brushPickerRemembersSelection?: boolean;
  clockMode?: "virtual" | "realtime";
}

export interface SimulatedDeviceResponse {
  ack: string;
  lines: string[];
  simulatedDurationMs?: number;
}

export interface SimulatedDeviceSnapshot {
  x: number;
  y: number;
  colorIndex: number;
  drawCount: number;
  fillCount: number;
  brushSize: BrushSize;
  brushShape: BrushShape;
  paused: boolean;
  ended: boolean;
  timing: InputTiming;
  simulatedTimeMs: number;
  totalCommandsExecuted: number;
  btProfile: string;
  btReady: boolean;
  slotColors: string[];
}

interface SimulatedDeviceState {
  x: number;
  y: number;
  colorIndex: number;
  drawCount: number;
  fillCount: number;
  brushSize: BrushSize;
  brushShape: BrushShape;
  paused: boolean;
  ended: boolean;
  timing: InputTiming;
  simulatedTimeMs: number;
  totalCommandsExecuted: number;
  btProfile: string;
  btReady: boolean;
  slotColors: string[];
  basicPaletteState: BasicPaletteTimingState;
  // Track brush menu navigation state (`X`, `X`, optional `M`/DPAD, `A`, `A`, `A`) for automatic virtual brush updates
  menuPhase: "canvas" | "menu_x1" | "brush_picker" | "brush_confirm_1" | "brush_confirm_2";
  brushCol: number;
  brushRow: number;
  hasSelectedBrushInPicker: boolean;
}

interface SequencedDeviceState {
  sessionId: string | null;
  lastSequence: number;
  lastCommand: string;
  lastAck: string;
}

export class SimulatedDevice {
  private readonly transportName = "simulated-device";
  private readonly injectedFailures = new Set<number>();
  private readonly canvasWidth: number;
  private readonly canvasHeight: number;
  private readonly enableCanvasBounds: boolean;
  private readonly brushPickerRemembersSelection: boolean;
  private readonly clockMode: "virtual" | "realtime";
  private readonly framebuffer: Int16Array;
  private readonly colorFramebuffer: Array<string | null>;
  private state: SimulatedDeviceState;
  private sequenceState: SequencedDeviceState = {
    sessionId: null,
    lastSequence: 0,
    lastCommand: "",
    lastAck: "",
  };

  constructor(options: SimulatedDeviceOptions = {}) {
    this.canvasWidth = options.canvasWidth ?? 256;
    this.canvasHeight = options.canvasHeight ?? 256;
    this.enableCanvasBounds = options.enableCanvasBounds ?? false;
    this.brushPickerRemembersSelection = options.brushPickerRemembersSelection ?? true;
    this.clockMode = options.clockMode ?? "virtual";
    this.framebuffer = new Int16Array(this.canvasWidth * this.canvasHeight).fill(-1);
    this.colorFramebuffer = new Array<string | null>(this.canvasWidth * this.canvasHeight).fill(null);

    const initialBrushSize = options.initialBrushSize ?? 7;
    const initialBrushShape = options.initialBrushShape ?? "round";
    const initialCol = Math.max(0, BRUSH_SIZES_BY_COL.indexOf(initialBrushSize));
    const initialRow = initialBrushShape === "square" ? 1 : 0;

    this.state = {
      x: options.initialCursor?.x ?? 0,
      y: options.initialCursor?.y ?? 0,
      colorIndex: 0,
      drawCount: 0,
      fillCount: 0,
      brushSize: initialBrushSize,
      brushShape: initialBrushShape,
      paused: false,
      ended: false,
      timing: { ...DEFAULT_SAFE_INPUT_TIMING },
      simulatedTimeMs: 0,
      totalCommandsExecuted: 0,
      btProfile: "auto",
      btReady: true,
      slotColors: DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.colorHex),
      basicPaletteState: createBasicPaletteTimingState(),
      menuPhase: "canvas",
      brushCol: initialCol,
      brushRow: initialRow,
      hasSelectedBrushInPicker: false,
    };
  }

  getSnapshot(): SimulatedDeviceSnapshot {
    return {
      x: this.state.x,
      y: this.state.y,
      colorIndex: this.state.colorIndex,
      drawCount: this.state.drawCount,
      fillCount: this.state.fillCount,
      brushSize: this.state.brushSize,
      brushShape: this.state.brushShape,
      paused: this.state.paused,
      ended: this.state.ended,
      timing: { ...this.state.timing },
      simulatedTimeMs: this.state.simulatedTimeMs,
      totalCommandsExecuted: this.state.totalCommandsExecuted,
      btProfile: this.state.btProfile,
      btReady: this.state.btReady,
      slotColors: [...this.state.slotColors],
    };
  }

  getFramebuffer(): Int16Array {
    return this.framebuffer.slice();
  }

  getColorFramebuffer(): Array<string | null> {
    return this.colorFramebuffer.slice();
  }

  compareFramebuffer(expected: Int16Array): { mismatchedPixels: number; totalPixels: number } {
    const totalPixels = Math.min(this.framebuffer.length, expected.length);
    let mismatchedPixels = Math.abs(this.framebuffer.length - expected.length);
    for (let index = 0; index < totalPixels; index += 1) {
      if (this.framebuffer[index] !== expected[index]) {
        mismatchedPixels += 1;
      }
    }
    return { mismatchedPixels, totalPixels: Math.max(this.framebuffer.length, expected.length) };
  }

  compareColorFramebuffer(
    expected: ReadonlyArray<string | null>,
  ): { mismatchedPixels: number; totalPixels: number } {
    const totalPixels = Math.min(this.colorFramebuffer.length, expected.length);
    let mismatchedPixels = Math.abs(this.colorFramebuffer.length - expected.length);
    for (let index = 0; index < totalPixels; index += 1) {
      const actualHex = (this.colorFramebuffer[index] ?? "#ffffff").toLowerCase();
      const expectedHex = (expected[index] ?? "#ffffff").toLowerCase();
      if (actualHex !== expectedHex) {
        mismatchedPixels += 1;
      }
    }
    return {
      mismatchedPixels,
      totalPixels: Math.max(this.colorFramebuffer.length, expected.length),
    };
  }

  private getActiveColorHex(): string {
    return (this.state.slotColors[this.state.colorIndex] ?? "#000000").toLowerCase();
  }

  setCursor(x: number, y: number): void {
    this.state.x = this.clampX(x);
    this.state.y = this.clampY(y);
  }

  setBrush(size: BrushSize, shape: BrushShape): void {
    this.state.brushSize = size;
    this.state.brushShape = shape;
    this.state.brushCol = Math.max(0, BRUSH_SIZES_BY_COL.indexOf(size));
    this.state.brushRow = shape === "square" ? 1 : 0;
  }

  setBtReady(ready: boolean): void {
    this.state.btReady = ready;
  }

  resetSequenceState(): void {
    this.sequenceState = {
      sessionId: null,
      lastSequence: 0,
      lastCommand: "",
      lastAck: "",
    };
  }

  private clampX(x: number): number {
    if (!this.enableCanvasBounds) {
      return x;
    }
    return Math.max(0, Math.min(this.canvasWidth - 1, x));
  }

  private clampY(y: number): number {
    if (!this.enableCanvasBounds) {
      return y;
    }
    return Math.max(0, Math.min(this.canvasHeight - 1, y));
  }

  private stampAt(cx: number, cy: number): void {
    const half = Math.floor(this.state.brushSize / 2);
    const radiusSq = (this.state.brushSize / 2) ** 2;
    const colorValue = this.state.colorIndex;
    const colorHex = this.getActiveColorHex();

    for (let dy = -half; dy <= half; dy += 1) {
      const py = cy + dy;
      if (py < 0 || py >= this.canvasHeight) {
        continue;
      }
      for (let dx = -half; dx <= half; dx += 1) {
        const px = cx + dx;
        if (px < 0 || px >= this.canvasWidth) {
          continue;
        }
        if (this.state.brushShape === "round" && dx * dx + dy * dy > radiusSq) {
          continue;
        }
        const idx = py * this.canvasWidth + px;
        this.framebuffer[idx] = colorValue;
        this.colorFramebuffer[idx] = colorHex;
      }
    }
  }

  private floodFillAt(cx: number, cy: number): number {
    if (cx < 0 || cx >= this.canvasWidth || cy < 0 || cy >= this.canvasHeight) {
      return 0;
    }

    const startIdx = cy * this.canvasWidth + cx;
    const fillHex = this.getActiveColorHex();
    const fillSlot = this.state.colorIndex;
    // Physical Switch blank canvas is white (#ffffff), matching rasterizeCommandsToCanvas().
    const targetVisualHex = this.colorFramebuffer[startIdx] ?? "#ffffff";
    if (targetVisualHex === fillHex) {
      return 0;
    }

    const queue = new Int32Array(this.canvasWidth * this.canvasHeight);
    let head = 0;
    let tail = 0;
    this.colorFramebuffer[startIdx] = fillHex;
    this.framebuffer[startIdx] = fillSlot;
    queue[tail] = startIdx;
    tail += 1;

    let filled = 0;
    while (head < tail) {
      const idx = queue[head]!;
      head += 1;
      filled += 1;

      const x = idx % this.canvasWidth;
      const y = (idx - x) / this.canvasWidth;

      if (x > 0) {
        const left = idx - 1;
        if ((this.colorFramebuffer[left] ?? "#ffffff") === targetVisualHex) {
          this.colorFramebuffer[left] = fillHex;
          this.framebuffer[left] = fillSlot;
          queue[tail] = left;
          tail += 1;
        }
      }
      if (x + 1 < this.canvasWidth) {
        const right = idx + 1;
        if ((this.colorFramebuffer[right] ?? "#ffffff") === targetVisualHex) {
          this.colorFramebuffer[right] = fillHex;
          this.framebuffer[right] = fillSlot;
          queue[tail] = right;
          tail += 1;
        }
      }
      if (y > 0) {
        const up = idx - this.canvasWidth;
        if ((this.colorFramebuffer[up] ?? "#ffffff") === targetVisualHex) {
          this.colorFramebuffer[up] = fillHex;
          this.framebuffer[up] = fillSlot;
          queue[tail] = up;
          tail += 1;
        }
      }
      if (y + 1 < this.canvasHeight) {
        const down = idx + this.canvasWidth;
        if ((this.colorFramebuffer[down] ?? "#ffffff") === targetVisualHex) {
          this.colorFramebuffer[down] = fillHex;
          this.framebuffer[down] = fillSlot;
          queue[tail] = down;
          tail += 1;
        }
      }
    }

    return filled;
  }

  private stepBrushMenuButton(button: string): void {
    if (button === "X") {
      if (this.state.menuPhase === "canvas") {
        this.state.menuPhase = "menu_x1";
      } else if (this.state.menuPhase === "menu_x1") {
        this.state.menuPhase = "brush_picker";
        if (!this.brushPickerRemembersSelection || !this.state.hasSelectedBrushInPicker) {
          this.state.brushCol = 2;
          this.state.brushRow = 0;
        }
      }
      return;
    }

    if (this.state.menuPhase === "brush_picker") {
      if (button === "UP" || button === "DUP") {
        this.state.brushRow = Math.max(0, this.state.brushRow - 1);
        return;
      }
      if (button === "DOWN" || button === "DDOWN") {
        this.state.brushRow = Math.min(1, this.state.brushRow + 1);
        return;
      }
      if (button === "LEFT" || button === "DLEFT") {
        this.state.brushCol = Math.max(0, this.state.brushCol - 1);
        return;
      }
      if (button === "RIGHT" || button === "DRIGHT") {
        this.state.brushCol = Math.min(BRUSH_SIZES_BY_COL.length - 1, this.state.brushCol + 1);
        return;
      }
    }

    if (button === "A") {
      if (this.state.menuPhase === "brush_picker") {
        this.state.menuPhase = "brush_confirm_1";
      } else if (this.state.menuPhase === "brush_confirm_1") {
        this.state.menuPhase = "brush_confirm_2";
      } else if (this.state.menuPhase === "brush_confirm_2") {
        this.state.menuPhase = "canvas";
        this.state.brushSize = BRUSH_SIZES_BY_COL[this.state.brushCol] ?? 1;
        this.state.brushShape = this.state.brushRow === 1 ? "square" : "round";
        this.state.hasSelectedBrushInPicker = true;
      }
      return;
    }

    if (button === "B") {
      this.state.menuPhase = "canvas";
    }
  }

  private makeAck(frame: SequencedFrame): string {
    return `OK ${frame.sessionId} ${frame.sequence}`;
  }

  private makeError(frame: SequencedFrame, message: string): string {
    return `ERR ${frame.sessionId} ${frame.sequence} ${message}`;
  }

  private cacheAndReturn(
    frame: SequencedFrame,
    ack: string,
    lines: string[],
    simulatedDurationMs: number,
  ): SimulatedDeviceResponse {
    this.sequenceState.lastSequence = frame.sequence;
    this.sequenceState.lastCommand = frame.command;
    this.sequenceState.lastAck = ack;

    return {
      ack,
      lines,
      simulatedDurationMs,
    };
  }

  private validateFrame(frame: SequencedFrame): SimulatedDeviceResponse | null {
    if (this.sequenceState.sessionId !== frame.sessionId) {
      if (frame.sequence !== 1) {
        return {
          ack: this.makeError(frame, "sequence expected 1 for new session"),
          lines: [],
          simulatedDurationMs: 0,
        };
      }

      this.sequenceState = {
        sessionId: frame.sessionId,
        lastSequence: 0,
        lastCommand: "",
        lastAck: "",
      };
      return null;
    }

    if (frame.sequence === this.sequenceState.lastSequence) {
      if (frame.command === this.sequenceState.lastCommand && this.sequenceState.lastAck) {
        return {
          ack: this.sequenceState.lastAck,
          lines: [],
          simulatedDurationMs: 0,
        };
      }

      return {
        ack: this.makeError(frame, "duplicate sequence command mismatch"),
        lines: [],
        simulatedDurationMs: 0,
      };
    }

    if (frame.sequence !== this.sequenceState.lastSequence + 1) {
      return {
        ack: this.makeError(
          frame,
          `sequence expected ${this.sequenceState.lastSequence + 1}`,
        ),
        lines: [],
        simulatedDurationMs: 0,
      };
    }

    return null;
  }

  /**
   * Executes a raw canonical command (without SEQ wrapper) and returns execution result + physics duration.
   * Used both by `executeCommand` (v1) and `VirtualEsp32Firmware` (v2).
   */
  executeRawCommand(command: string): {
    ok: boolean;
    error?: string;
    lines: string[];
    simulatedDurationMs: number;
  } {
    const trimmed = command.trim();
    const lines: string[] = [];
    const stepMs = this.state.timing.buttonPressMs + this.state.timing.inputDelayMs;

    if (trimmed.length === 0) {
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "HELLO") {
      lines.push(
        "OK PROTO=2 MAX_BAUD=921600 WINDOW=16 QUEUE=64 CAPS=COBS,CRC16,POLY,FILL,FAST_PALETTE,QUIET,OOB_CTRL,DIAG,HOLD_STEP,BT_PROFILE",
      );
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "I" || trimmed === "BT STATUS") {
      lines.push(
        `INFO transport=${this.transportName} x=${this.state.x} y=${this.state.y} color=${this.state.colorIndex} draws=${this.state.drawCount}`,
      );
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "BT RESET" || trimmed === "BT RESET LAST-PEER") {
      this.state.btReady = true;
      lines.push(
        `INFO action=bt-reset requested_reconnect_last_peer=${trimmed === "BT RESET LAST-PEER" ? "true" : "false"}`,
      );
      this.state.simulatedTimeMs += 250;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 250 };
    }

    if (trimmed === "BT CLEAR-PEER") {
      lines.push("INFO action=bt-clear-peer");
      this.state.simulatedTimeMs += 100;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 100 };
    }

    if (trimmed.startsWith("BT PROFILE ")) {
      const profileName = trimmed.slice("BT PROFILE ".length).trim();
      if (!["standard", "lite", "switch2", "auto"].includes(profileName)) {
        return { ok: false, error: "invalid bt profile", lines, simulatedDurationMs: 0 };
      }
      this.state.btProfile = profileName;
      lines.push(`INFO bt_timing_profile=${profileName}`);
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    const inputTiming = parseInputConfigCommand(trimmed);
    if (inputTiming) {
      this.state.timing = { ...this.state.timing, ...inputTiming };
      lines.push(
        `INFO input-timing button=${inputTiming.buttonPressMs} delay=${inputTiming.inputDelayMs} home=${inputTiming.homeMs}`,
      );
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    const timingCmd = parseTimingCommand(trimmed, this.state.timing.homeMs);
    if (timingCmd) {
      this.state.timing = { ...this.state.timing, ...timingCmd };
      lines.push(
        `INFO input-timing button=${timingCmd.buttonPressMs} delay=${timingCmd.inputDelayMs} home=${timingCmd.homeMs}`,
      );
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "S") {
      this.state.paused = true;
      lines.push("INFO paused=true");
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "R") {
      this.state.paused = false;
      lines.push("INFO paused=false");
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "E") {
      this.state.ended = true;
      lines.push(
        `INFO end x=${this.state.x} y=${this.state.y} color=${this.state.colorIndex} draws=${this.state.drawCount}`,
      );
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "BC RESET") {
      resetBasicPaletteTimingState(this.state.basicPaletteState);
      this.state.slotColors = DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.colorHex);
      lines.push("INFO action=basic-color-reset anchor=default-initial-slots");
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: 0 };
    }

    if (trimmed.startsWith("W ")) {
      const waitMs = parseOneInt(trimmed);
      if (waitMs === null || waitMs < 0) {
        return { ok: false, error: "invalid wait", lines, simulatedDurationMs: 0 };
      }
      this.state.simulatedTimeMs += waitMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: waitMs };
    }

    // Commands below emit HID reports to Switch
    if (!this.state.btReady) {
      return { ok: false, error: "controller input report failed", lines, simulatedDurationMs: 0 };
    }

    if (trimmed === "H") {
      this.state.x = 0;
      this.state.y = 0;
      const durationMs = this.state.timing.homeMs * 2 + this.state.timing.inputDelayMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed === "P") {
      this.stampAt(this.state.x, this.state.y);
      this.state.drawCount += 1;
      this.state.simulatedTimeMs += stepMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: stepMs };
    }

    if (trimmed === "FILL" || trimmed.startsWith("FILL ")) {
      const parsedFill = parseFillCommand(trimmed);
      if (!parsedFill) {
        return { ok: false, error: "invalid fill", lines, simulatedDurationMs: 0 };
      }

      const filledPixels = this.floodFillAt(this.state.x, this.state.y);
      const durationMs = estimateFillCommandDurationMs(parsedFill, this.state.timing);
      this.state.drawCount += 1;
      this.state.fillCount += 1;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      lines.push(
        `INFO action=fill x=${this.state.x} y=${this.state.y} color=${this.state.colorIndex} filled=${filledPixels} switch_ms=${parsedFill.switchSettleMs} fill_ms=${parsedFill.fillSettleMs} return_ms=${parsedFill.returnSettleMs} submenu=${parsedFill.useSubmenu ? 1 : 0}`,
      );
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("M ")) {
      const parsed = parseMoveCommand(trimmed);
      if (!parsed) {
        return { ok: false, error: "invalid move", lines, simulatedDurationMs: 0 };
      }

      if (this.state.menuPhase === "brush_picker") {
        this.state.brushCol = Math.max(
          0,
          Math.min(BRUSH_SIZES_BY_COL.length - 1, this.state.brushCol + parsed.dx),
        );
        this.state.brushRow = Math.max(0, Math.min(1, this.state.brushRow + parsed.dy));
      } else {
        this.state.x = this.clampX(this.state.x + parsed.dx);
        this.state.y = this.clampY(this.state.y + parsed.dy);
      }

      const steps =
        parsed.mode === "diagonal"
          ? Math.max(Math.abs(parsed.dx), Math.abs(parsed.dy))
          : Math.abs(parsed.dx) + Math.abs(parsed.dy);
      const durationMs =
        parsed.mode === "hold" && steps >= 10
          ? Math.round(steps * 18 + this.state.timing.inputDelayMs)
          : steps * stepMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("L ")) {
      const parsed = parseLineCommand(trimmed);
      if (!parsed || (parsed.dx === 0 && parsed.dy === 0) || (parsed.dx !== 0 && parsed.dy !== 0)) {
        return { ok: false, error: "invalid line", lines, simulatedDurationMs: 0 };
      }

      const metrics = getLineCommandMetrics(parsed.dx, parsed.dy, parsed.stride);
      const stepX = Math.sign(parsed.dx);
      const stepY = Math.sign(parsed.dy);
      this.stampAt(this.state.x, this.state.y);
      for (let step = 1; step <= metrics.steps; step += 1) {
        this.state.x = this.clampX(this.state.x + stepX);
        this.state.y = this.clampY(this.state.y + stepY);
        if (!metrics.usesDiscreteStride || step % metrics.stride === 0) {
          this.stampAt(this.state.x, this.state.y);
        }
      }
      this.state.drawCount += metrics.drawCount;
      const durationMs =
        this.state.timing.buttonPressMs + metrics.steps * stepMs + this.state.timing.inputDelayMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("POLY ")) {
      const segments = parsePolyCommand(trimmed);
      if (!segments) {
        return { ok: false, error: "invalid poly", lines, simulatedDurationMs: 0 };
      }

      this.stampAt(this.state.x, this.state.y);
      let totalSteps = 0;
      for (const seg of segments) {
        const delta = POLY_DIR_DELTAS[seg.dir];
        for (let step = 0; step < seg.steps; step += 1) {
          this.state.x = this.clampX(this.state.x + delta.dx);
          this.state.y = this.clampY(this.state.y + delta.dy);
          this.stampAt(this.state.x, this.state.y);
          totalSteps += 1;
        }
      }
      this.state.drawCount += 1 + totalSteps;
      const durationMs =
        this.state.timing.buttonPressMs + totalSteps * stepMs + this.state.timing.inputDelayMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("STICK ")) {
      const parsed = parseStickCommand(trimmed);
      if (!parsed) {
        return { ok: false, error: "invalid stick", lines, simulatedDurationMs: 0 };
      }

      if (this.enableCanvasBounds && parsed.ms >= 1_000) {
        if (parsed.x < 0) {
          this.state.x = 0;
        } else if (parsed.x > 0) {
          this.state.x = this.canvasWidth - 1;
        }
        if (parsed.y < 0) {
          this.state.y = 0;
        } else if (parsed.y > 0) {
          this.state.y = this.canvasHeight - 1;
        }
      }

      const durationMs = parsed.ms + this.state.timing.inputDelayMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("C ")) {
      const colorIndex = parseOneInt(trimmed);
      if (colorIndex === null) {
        return { ok: false, error: "invalid color", lines, simulatedDurationMs: 0 };
      }

      this.state.colorIndex = colorIndex;
      const durationMs = estimateColorSelectDurationMs(colorIndex, this.state.timing, {
        fastPalette: true,
      });
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("BC ")) {
      const parsed = parseBasicColorCommand(trimmed);
      if (!parsed) {
        return { ok: false, error: "invalid basic color", lines, simulatedDurationMs: 0 };
      }

      const durationMs = estimateBasicPaletteConfigDurationMs(
        parsed.slotIndex,
        parsed.row,
        parsed.col,
        this.state.timing,
        { basicPaletteState: this.state.basicPaletteState, fastPalette: true },
      );
      updateBasicPaletteTimingState(
        this.state.basicPaletteState,
        parsed.slotIndex,
        parsed.row,
        parsed.col,
      );
      const gridColor = OFFICIAL_COLOR_GRID[parsed.row]?.[parsed.col];
      if (gridColor && parsed.slotIndex >= 0 && parsed.slotIndex < this.state.slotColors.length) {
        this.state.slotColors[parsed.slotIndex] = gridColor;
      }
      this.state.colorIndex = parsed.slotIndex;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("PC ")) {
      const parsed = parsePaletteConfigCommand(trimmed);
      if (!parsed) {
        return { ok: false, error: "invalid palette config", lines, simulatedDurationMs: 0 };
      }

      const durationMs = estimatePaletteConfigDurationMs(
        parsed.slotIndex,
        parsed.red,
        parsed.green,
        parsed.blue,
        this.state.timing,
        { fastPalette: true },
      );
      if (parsed.slotIndex >= 0 && parsed.slotIndex < this.state.slotColors.length) {
        this.state.slotColors[parsed.slotIndex] = parsed.hex;
      }
      this.state.colorIndex = parsed.slotIndex;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("HOLD ")) {
      const parsed = parseHoldCommand(trimmed);
      if (!parsed) {
        return { ok: false, error: "invalid hold", lines, simulatedDurationMs: 0 };
      }
      const durationMs = parsed.holdMs + this.state.timing.inputDelayMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("TAP ")) {
      const parsed = parseTapCommand(trimmed);
      if (!parsed) {
        return { ok: false, error: "invalid tap", lines, simulatedDurationMs: 0 };
      }
      for (let i = 0; i < parsed.count; i += 1) {
        this.stepBrushMenuButton(parsed.button);
      }
      const durationMs = parsed.count * stepMs;
      this.state.simulatedTimeMs += durationMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: durationMs };
    }

    if (trimmed.startsWith("BTN ")) {
      const button = parseButtonCommand(trimmed);
      if (!button) {
        return { ok: false, error: "invalid button", lines, simulatedDurationMs: 0 };
      }
      this.stepBrushMenuButton(button);
      this.state.simulatedTimeMs += stepMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: stepMs };
    }

    if (VALID_BUTTON_TOKENS.has(trimmed)) {
      this.stepBrushMenuButton(trimmed);
      this.state.simulatedTimeMs += stepMs;
      this.state.totalCommandsExecuted += 1;
      return { ok: true, lines, simulatedDurationMs: stepMs };
    }

    return { ok: false, error: "unknown command", lines, simulatedDurationMs: 0 };
  }

  async executeCommand(
    line: string,
    options: {
      commandIndex: number;
      ackDelayMs: number;
      errorAtCommand?: number;
      inputReportFailureAtCommand?: number;
    },
  ): Promise<SimulatedDeviceResponse> {
    const frame = parseSequencedFrame(line);

    if (!frame) {
      await delay(options.ackDelayMs);
      return {
        ack: "ERR protocol frame required",
        lines: [],
        simulatedDurationMs: 0,
      };
    }

    const sequenceResult = this.validateFrame(frame);
    if (sequenceResult) {
      await delay(options.ackDelayMs);
      return sequenceResult;
    }

    if (
      options.errorAtCommand !== undefined &&
      options.commandIndex === options.errorAtCommand &&
      !this.injectedFailures.has(options.commandIndex)
    ) {
      this.injectedFailures.add(options.commandIndex);
      await delay(options.ackDelayMs);
      return {
        ack: this.makeError(frame, `injected failure at command ${options.commandIndex}`),
        lines: [],
        simulatedDurationMs: 0,
      };
    }

    if (options.inputReportFailureAtCommand === options.commandIndex) {
      await delay(options.ackDelayMs);
      return {
        ack: this.makeError(frame, "controller input report failed"),
        lines: [],
        simulatedDurationMs: 0,
      };
    }

    const result = this.executeRawCommand(frame.command);
    const wallDelayMs =
      this.clockMode === "realtime"
        ? result.simulatedDurationMs + options.ackDelayMs
        : frame.command.startsWith("W ") && result.ok
          ? result.simulatedDurationMs + options.ackDelayMs
          : options.ackDelayMs;

    await delay(wallDelayMs);

    if (!result.ok) {
      return this.cacheAndReturn(
        frame,
        this.makeError(frame, result.error ?? "unknown error"),
        result.lines,
        result.simulatedDurationMs,
      );
    }

    return this.cacheAndReturn(frame, this.makeAck(frame), result.lines, result.simulatedDurationMs);
  }
}
