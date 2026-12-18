export type ResizeMode = "contain" | "cover";
export type ColorMode = "mono" | "palette" | "official";
export type ControllerButton = "A" | "B" | "X" | "Y";
export type StartCursor = "center" | "top-left";
export type DrawingTool = "pen" | "eraser" | "fill" | "stamp" | "text" | "shape";
export type BrushSize = 1 | 3 | 7 | 13 | 19 | 27;
export type BrushShape = "square" | "round";
export type PolyDirection = "U" | "D" | "L" | "R" | "UR" | "UL" | "DR" | "DL";
export type MoveMode = "discrete" | "diagonal" | "hold";
export type ContourFillMode = "off" | "background" | "hybrid";

export interface PolySegment {
  dir: PolyDirection;
  steps: number;
}

export interface TurboOptions {
  multiBrush?: boolean;
  fastPalette?: boolean;
  skipWhiteBackground?: boolean;
  diagonalMove?: boolean;
  continuousHoldMove?: boolean;
  brushExitSettleMs?: number;
  contourFill?: ContourFillMode;
  brushPickerRemembersSelection?: boolean;
  fillSwitchSettleMs?: number;
  fillActionSettleMs?: number;
  fillReturnSettleMs?: number;
  fillUseSubmenu?: boolean;
  fillMinZonePixels?: number;
  fillMinSeedClearance?: number;
}

export interface CommandCheckpoint {
  commandIndex: number;
  cursorX: number;
  cursorY: number;
  brushSize: BrushSize;
  brushShape: BrushShape;
  colorIndex: number;
  activeSlot: number;
}

export interface PlannerStats {
  strategy: string;
  totalMoveSteps: number;
  totalPaintSteps: number;
  polyCount: number;
  brushSwitchCount: number;
  brushesUsed: BrushSize[];
  paletteConfigCount: number;
  colorSelectCount: number;
  skippedWhitePixels: number;
  overpaintEnabled: boolean;
  multiBrushEnabled: boolean;
  fillCount?: number;
  backgroundPreFilled?: boolean;
  contourFillLayers?: number;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface Pixel {
  x: number;
  y: number;
  colorIndex: number;
  colorHex: string;
  alpha: number;
}

export type PixelMap = Pixel[][];

export interface RawImageData {
  width: number;
  height: number;
  channels: number;
  data: Buffer;
}

export interface DrawingMask {
  id?: string;
  width: number;
  height: number;
  alpha: Uint8Array;
}

export interface DrawingProfile {
  profileName: string;
  baudRate: number;
  canvasWidth: number;
  canvasHeight: number;
  resizeMode: ResizeMode;
  cellMoveDuration: number;
  inputDelay: number;
  homeDuration: number;
  buttonPressDuration: number;
  colorChangeDuration: number;
  ackTimeoutMs: number;
  commandRetryCount: number;
  drawButton: ControllerButton;
  colorMode: ColorMode;
  colorCount: number;
  monoThreshold: number;
  palette: string[];
  brushSize: BrushSize;
  brushShape: BrushShape;
  startCursor: StartCursor;
  startTool: DrawingTool;
  startColorIndex: number;
  centerToTopLeftDx: number;
  centerToTopLeftDy: number;
  turbo?: TurboOptions;
}

export type DeviceProfile = DrawingProfile;

export interface PixelizationResult {
  pixelMap: PixelMap;
  usedColorIndexes: number[];
}

export interface CanvasBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maxX: number;
  maxY: number;
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface ResumeSegment {
  segmentIndex: number;
  label: string;
  colorHex: string | null;
  slotIndex: number | null;
  resumePrefixCommands: string[];
  firstCanvasPosition: CanvasPoint;
  bodyStartCommandIndex: number;
  commandEndExclusive: number;
}

export interface ResumePlan {
  inputConfigCommand: string;
  initialCursor: CanvasPoint;
  segments: ResumeSegment[];
  checkpoints?: CommandCheckpoint[];
}

export interface ProgressUpdate {
  index: number;
  total: number;
  command: string;
}

export interface SenderControls {
  pause(): void;
  resume(): void;
  stop(): void;
}
