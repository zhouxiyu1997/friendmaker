import type {
  BrushSize,
  CanvasPoint,
  CommandCheckpoint,
  DrawingProfile,
  MoveMode,
  Pixel,
  PixelMap,
  PlannerStats,
  ResumePlan,
  ResumeSegment,
} from "../types.js";
import {
  BRUSH_PICKER_EXIT_SETTLE_MS,
  buildAutomaticBrushSetupCommands,
  buildBrushSwitchCommands,
  estimateBrushSwitchDurationMs,
} from "../brushBehavior.js";
import {
  createBrushGrid,
  gridCellToCanvasCenter,
  type BrushGrid,
} from "../brushGrid.js";
import { officialPaletteCellFromIndex } from "../config/officialPalette.js";
import {
  basicPaletteConfigCommand,
  basicPaletteResetCommand,
  colorCommand,
  drawCommand,
  endCommand,
  homeCommand,
  inputConfigCommand,
  lineCommand,
  moveCommand,
  paletteConfigCommand,
  pressButtonCommand,
  stickCommand,
  waitCommand,
  type DrawCommand,
} from "../protocol/commands.js";
import { getLineCommandMetrics, getPolyCommandMetrics } from "../protocol/lineMetrics.js";
import {
  createBasicPaletteTimingState,
  estimateBasicPaletteConfigDurationMs,
  estimateColorSelectDurationMs,
  estimatePaletteConfigDurationMs,
  resetBasicPaletteTimingState,
  updateBasicPaletteTimingState,
} from "../protocol/paletteTiming.js";
import { serializeCommand, serializeCommands } from "../protocol/serializer.js";
import {
  estimateFillCommandDurationMs,
  type InputTiming,
} from "../protocol/timing.js";
import {
  applyMaskToVisual,
  applyMultiBrushStrokesToVisual,
  buildProfileFillCommand,
  buildVisualColorTable,
  planContourFillColorLayer,
  resolveFillPlannerOptions,
  shouldUseBackgroundPreFill,
  WHITE_VISUAL_ID,
} from "./contourFill.js";
import {
  decomposeColorMultiBrush,
  emitDirectedStrokesWithChaining,
  emitPolylineSegments,
  expandPixelMapToCanvas,
  orderStrokes2Opt,
  resolveMoveMode,
  traceContinuousPolylinesB1,
  type DirectedStroke,
} from "./multiBrush.js";
import { buildFastPaletteSchedule } from "./paletteScheduler.js";

export type PathStrategy = "scanline" | "nearest";
export type RecenterStrategy = "off" | "time-saving";

export interface RecenterStats {
  recenterCount: number;
  recenterSavedMs: number;
  recenterMacroMs: number;
  recenterThresholdSteps: number;
  recenterCandidates: number;
}

export interface GeneratedScanlinePlan {
  commands: DrawCommand[];
  resumePlan: ResumePlan;
  recenterStats: RecenterStats;
  checkpoints: CommandCheckpoint[];
  plannerStats: PlannerStats;
}

export interface ScanlinePlanOptions {
  hasDrawingMask?: boolean;
}

const PALETTE_SLOT_COUNT = 9;
const EXACT_COMPONENT_ORDER_LIMIT = 6;
const EXACT_COMPONENT_PIXEL_LIMIT = 300;
const RECENTER_STICK_HOLD_MS = 2_000;
const RECENTER_RELEASE_SETTLE_WAIT_MS = 1_000;
const RECENTER_UI_SETTLE_WAIT_MS = 500;
const COLOR_SELECT_CANVAS_SETTLE_WAIT_MS = 500;
const HOLD_MOVE_MIN_STEPS = 10;
const HOLD_MOVE_MS_PER_STEP = 17;
const HOLD_MOVE_OVERHEAD_MS = 45;
const NEIGHBOR_OFFSETS = [
  { dx: 1, dy: 0 },
  { dx: -1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: 0, dy: -1 },
];

interface RecenterPlanner {
  strategy: RecenterStrategy;
  center: { x: number; y: number };
  stepMs: number;
  macroMs: number;
  stats: RecenterStats;
}

function groupPixelsByColor(pixelMap: PixelMap): Map<number, Pixel[]> {
  const byColor = new Map<number, Pixel[]>();

  for (const row of pixelMap) {
    for (const pixel of row) {
      if (pixel.alpha <= 0 || pixel.colorIndex < 0) continue;

      let arr = byColor.get(pixel.colorIndex);
      if (!arr) {
        arr = [];
        byColor.set(pixel.colorIndex, arr);
      }
      arr.push(pixel);
    }
  }

  return byColor;
}

function pixelKey(point: { x: number; y: number }): string {
  return `${point.x},${point.y}`;
}

function buildSerpentineRows(pixels: Pixel[], fromBottom = false): Pixel[] {
  const rows = new Map<number, Pixel[]>();

  for (const pixel of pixels) {
    const row = rows.get(pixel.y);
    if (row) {
      row.push(pixel);
    } else {
      rows.set(pixel.y, [pixel]);
    }
  }

  const sortedRows = Array.from(rows.entries()).sort((left, right) => left[0] - right[0]);

  if (fromBottom) {
    sortedRows.reverse();
  }

  // Use sorted row index parity (not absolute y parity!) so sparse even-row
  // images maintain proper serpentine alternation without full-width returns.
  return sortedRows.flatMap(([, row], rowIndex) => {
    const sorted = [...row].sort((left, right) => left.x - right.x);

    if (rowIndex % 2 === 0) {
      return sorted;
    }

    return sorted.reverse();
  });
}

function chooseBestSerpentineOrder(
  pixels: Pixel[],
  current: { x: number; y: number },
  grid: BrushGrid,
): Pixel[] {
  if (pixels.length <= 1) {
    return pixels;
  }

  const topDown = buildSerpentineRows(pixels, false);
  const bottomUp = buildSerpentineRows(pixels, true);
  const candidates = [
    topDown,
    [...topDown].reverse(),
    bottomUp,
    [...bottomUp].reverse(),
  ];
  let bestOrder = candidates[0] ?? pixels;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    if (candidate.length === 0) {
      continue;
    }

    const distance = estimateTravelDistance(current, candidate, grid);

    if (distance < bestDistance) {
      bestDistance = distance;
      bestOrder = candidate;
    }
  }

  return bestOrder;
}

function collectConnectedComponents(pixels: Pixel[]): Pixel[][] {
  if (pixels.length === 0) {
    return [];
  }

  const pixelByKey = new Map<string, Pixel>(pixels.map((pixel) => [pixelKey(pixel), pixel]));
  const visited = new Set<string>();
  const components: Pixel[][] = [];

  for (const pixel of pixels) {
    const startKey = pixelKey(pixel);
    if (visited.has(startKey)) {
      continue;
    }

    const stack = [pixel];
    const component: Pixel[] = [];
    visited.add(startKey);

    while (stack.length > 0) {
      const current = stack.pop()!;
      component.push(current);

      for (const offset of NEIGHBOR_OFFSETS) {
        const neighbor = pixelByKey.get(
          pixelKey({ x: current.x + offset.dx, y: current.y + offset.dy }),
        );

        if (!neighbor) {
          continue;
        }

        const neighborKey = pixelKey(neighbor);

        if (visited.has(neighborKey)) {
          continue;
        }

        visited.add(neighborKey);
        stack.push(neighbor);
      }
    }

    components.push(component);
  }

  return components;
}

function getNearestNeighborPixels(
  pixels: Pixel[],
  current: { x: number; y: number },
  grid: BrushGrid,
): Pixel[] {
  if (pixels.length === 0) return [];

  const remaining = new Map<string, Pixel>(pixels.map((pixel) => [pixelKey(pixel), pixel]));
  const ordered: Pixel[] = [];
  let lastDir: { dx: number; dy: number } | null = null;
  let last: Pixel | null = null;
  let position = current;

  while (remaining.size > 0) {
    let next: Pixel | null = null;

    if (last && lastDir) {
      const candidate = remaining.get(pixelKey({ x: last.x + lastDir.dx, y: last.y + lastDir.dy }));
      if (candidate) {
        next = candidate;
      }
    }

    if (!next && last) {
      for (const offset of NEIGHBOR_OFFSETS) {
        const candidate = remaining.get(pixelKey({ x: last.x + offset.dx, y: last.y + offset.dy }));
        if (candidate) {
          next = candidate;
          break;
        }
      }
    }

    if (!next) {
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const candidate of remaining.values()) {
        const target = toCanvasPosition(candidate, grid);
        const distance = Math.abs(target.x - position.x) + Math.abs(target.y - position.y);
        if (distance < bestDistance) {
          bestDistance = distance;
          next = candidate;
        }
      }
    }

    if (!next) break;

    if (last) {
      const dx = next.x - last.x;
      const dy = next.y - last.y;
      const isUnitStep = Math.abs(dx) + Math.abs(dy) === 1;
      lastDir = isUnitStep ? { dx, dy } : null;
    }
    ordered.push(next);
    remaining.delete(pixelKey(next));
    position = toCanvasPosition(next, grid);
    last = next;
  }

  return ordered;
}

function getNearestNeighborPixelsByComponents(
  pixels: Pixel[],
  current: { x: number; y: number },
  grid: BrushGrid,
): Pixel[] {
  const components = collectConnectedComponents(pixels);
  if (components.length <= 1) {
    return getNearestNeighborPixels(pixels, current, grid);
  }

  const remaining = components.slice();
  const ordered: Pixel[] = [];
  let position = current;

  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (let i = 0; i < remaining.length; i++) {
      const component = remaining[i]!;
      for (const pixel of component) {
        const target = toCanvasPosition(pixel, grid);
        const distance = Math.abs(target.x - position.x) + Math.abs(target.y - position.y);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestIndex = i;
          if (distance === 0) break;
        }
      }
    }

    const [chosen] = remaining.splice(bestIndex, 1);
    if (!chosen) break;

    const sub = getNearestNeighborPixels(chosen, position, grid);
    if (sub.length === 0) continue;

    ordered.push(...sub);
    const lastPixel = sub[sub.length - 1]!;
    position = toCanvasPosition(lastPixel, grid);
  }

  return ordered;
}

function getOrderedPixelsForColor(
  pixelsByColor: Map<number, Pixel[]>,
  colorIndex: number,
  current: { x: number; y: number },
  _profile: DrawingProfile,
  grid: BrushGrid,
  pathStrategy: PathStrategy,
): Pixel[] {
  const pixels = pixelsByColor.get(colorIndex);
  if (!pixels || pixels.length === 0) return [];

  if (pathStrategy === "nearest") {
    return getNearestNeighborPixelsByComponents(pixels, current, grid);
  }

  const components = collectConnectedComponents(pixels);
  const legacyPixels = chooseBestSerpentineOrder(pixels, current, grid);

  if (components.length <= 1) {
    return legacyPixels;
  }

  let orderedPixels: Pixel[];

  if (
    components.length <= EXACT_COMPONENT_ORDER_LIMIT &&
    pixels.length <= EXACT_COMPONENT_PIXEL_LIMIT
  ) {
    orderedPixels = findOptimalComponentOrder(components, current, grid);
  } else {
    orderedPixels = greedyComponentOrder(components, current, grid);
  }

  const optimizedDistance = estimateTravelDistance(current, orderedPixels, grid);
  const legacyDistance = estimateTravelDistance(current, legacyPixels, grid);

  return optimizedDistance < legacyDistance ? orderedPixels : legacyPixels;
}

function greedyComponentOrder(
  components: Pixel[][],
  current: { x: number; y: number },
  grid: BrushGrid,
): Pixel[] {
  const remaining = [...components];
  const orderedPixels: Pixel[] = [];
  let currentPosition = current;

  while (remaining.length > 0) {
    let selectedIndex = 0;
    let selectedDistance = Number.POSITIVE_INFINITY;
    let selectedOrder: Pixel[] = [];

    remaining.forEach((component, index) => {
      const candidate = chooseBestSerpentineOrder(component, currentPosition, grid);

      if (candidate.length === 0) return;

      const firstPixel = candidate[0];
      if (!firstPixel) return;

      const start = toCanvasPosition(firstPixel, grid);
      const distance =
        Math.abs(start.x - currentPosition.x) + Math.abs(start.y - currentPosition.y);

      if (distance < selectedDistance) {
        selectedDistance = distance;
        selectedIndex = index;
        selectedOrder = candidate;
      }
    });

    const lastPixel = selectedOrder[selectedOrder.length - 1];

    if (selectedOrder.length > 0) {
      orderedPixels.push(...selectedOrder);
    }

    if (lastPixel) {
      currentPosition = toCanvasPosition(lastPixel, grid);
    }

    remaining.splice(selectedIndex, 1);
  }

  return orderedPixels;
}

function findOptimalComponentOrder(
  components: Pixel[][],
  current: { x: number; y: number },
  grid: BrushGrid,
): Pixel[] {
  if (components.length <= 1) {
    return chooseBestSerpentineOrder(components[0] ?? [], current, grid);
  }

  const precomputed = components.map((comp) => ({
    topDown: buildSerpentineRows(comp, false),
    bottomUp: buildSerpentineRows(comp, true),
  }));

  function bestVariant(
    pre: (typeof precomputed)[number],
    pos: { x: number; y: number },
  ): { pixels: Pixel[]; endPos: { x: number; y: number } } {
    const candidates = [
      pre.topDown,
      [...pre.topDown].reverse(),
      pre.bottomUp,
      [...pre.bottomUp].reverse(),
    ];
    let bestPixels: Pixel[] = [];
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const candidate of candidates) {
      if (candidate.length === 0) {
        continue;
      }

      const distance = estimateTravelDistance(pos, candidate, grid);

      if (distance < bestDistance) {
        bestDistance = distance;
        bestPixels = candidate;
      }
    }

    const last = bestPixels[bestPixels.length - 1];
    return {
      pixels: bestPixels,
      endPos: last ? toCanvasPosition(last, grid) : pos,
    };
  }

  let bestOrder: Pixel[] = [];
  let bestDistance = Number.POSITIVE_INFINITY;

  function* permute<T>(arr: T[]): Generator<T[]> {
    if (arr.length <= 1) {
      yield arr;
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
      for (const p of permute(rest)) {
        yield [arr[i]!, ...p];
      }
    }
  }

  const indices = [...Array(components.length).keys()];

  for (const order of permute(indices)) {
    let pos = current;
    let totalDist = 0;
    const ordered: Pixel[] = [];

    for (const idx of order) {
      const pre = precomputed[idx];
      if (!pre) continue;
      const variant = bestVariant(pre, pos);

      if (variant.pixels.length === 0) continue;

      const first = variant.pixels[0];
      if (first) {
        const startPos = toCanvasPosition(first, grid);
        totalDist += Math.abs(startPos.x - pos.x) + Math.abs(startPos.y - pos.y);
      }

      ordered.push(...variant.pixels);
      pos = variant.endPos;
    }

    if (totalDist < bestDistance) {
      bestDistance = totalDist;
      bestOrder = ordered;
    }
  }

  return bestOrder;
}

function toCanvasPosition(
  point: { x: number; y: number },
  grid: BrushGrid,
): { x: number; y: number } {
  return gridCellToCanvasCenter(grid, point);
}

function manhattanDistance(
  left: { x: number; y: number },
  right: { x: number; y: number },
): number {
  return Math.abs(left.x - right.x) + Math.abs(left.y - right.y);
}

function createRecenterMacroCommands(): DrawCommand[] {
  return [
    stickCommand(-1, 0, RECENTER_STICK_HOLD_MS),
    waitCommand(RECENTER_RELEASE_SETTLE_WAIT_MS),
    stickCommand(0, -1, RECENTER_STICK_HOLD_MS),
    waitCommand(RECENTER_RELEASE_SETTLE_WAIT_MS),
    pressButtonCommand("X"),
    waitCommand(RECENTER_UI_SETTLE_WAIT_MS),
    pressButtonCommand("X"),
    waitCommand(RECENTER_UI_SETTLE_WAIT_MS),
    pressButtonCommand("A"),
  ];
}

function createRecenterPlanner(
  profile: DrawingProfile,
  strategy: RecenterStrategy,
): RecenterPlanner {
  const stepMs = profile.buttonPressDuration + profile.inputDelay;
  const macroMs =
    2 * RECENTER_STICK_HOLD_MS +
    2 * RECENTER_RELEASE_SETTLE_WAIT_MS +
    3 * stepMs +
    2 * RECENTER_UI_SETTLE_WAIT_MS;

  return {
    strategy,
    center: {
      x: Math.floor(profile.canvasWidth / 2),
      y: Math.floor(profile.canvasHeight / 2),
    },
    stepMs,
    macroMs,
    stats: {
      recenterCount: 0,
      recenterSavedMs: 0,
      recenterMacroMs: macroMs,
      recenterThresholdSteps: Math.floor(macroMs / stepMs) + 1,
      recenterCandidates: 0,
    },
  };
}

function moveToCanvasPoint(
  commands: DrawCommand[],
  current: CanvasPoint,
  canvasTarget: CanvasPoint,
  recenterPlanner: RecenterPlanner,
  options: { allowRecenter?: boolean; moveMode?: MoveMode } = {},
): CanvasPoint {
  const allowRecenter = options.allowRecenter ?? true;
  const moveMode = options.moveMode ?? "discrete";
  let moveOrigin = current;

  if (allowRecenter && recenterPlanner.strategy === "time-saving") {
    const directSteps = manhattanDistance(current, canvasTarget);
    const recenteredSteps = manhattanDistance(recenterPlanner.center, canvasTarget);
    const directCost = directSteps * recenterPlanner.stepMs;
    const recenterCost = recenterPlanner.macroMs + recenteredSteps * recenterPlanner.stepMs;

    if (directCost > recenterCost) {
      recenterPlanner.stats.recenterCandidates += 1;
      recenterPlanner.stats.recenterCount += 1;
      recenterPlanner.stats.recenterSavedMs += directCost - recenterCost;
      commands.push(...createRecenterMacroCommands());
      moveOrigin = recenterPlanner.center;
    }
  }

  const dx = canvasTarget.x - moveOrigin.x;
  const dy = canvasTarget.y - moveOrigin.y;

  if (dx === 0 && dy === 0) {
    return canvasTarget;
  }

  const effectiveMode: MoveMode =
    moveMode === "hold" && Math.abs(dx) + Math.abs(dy) < HOLD_MOVE_MIN_STEPS
      ? "discrete"
      : moveMode;
  commands.push(moveCommand(dx, dy, effectiveMode));
  return canvasTarget;
}

function moveTo(
  commands: DrawCommand[],
  current: { x: number; y: number },
  target: { x: number; y: number },
  grid: BrushGrid,
  recenterPlanner: RecenterPlanner,
  options: { allowRecenter?: boolean; moveMode?: MoveMode } = {},
): { x: number; y: number } {
  const canvasTarget = toCanvasPosition(target, grid);
  return moveToCanvasPoint(commands, current, canvasTarget, recenterPlanner, options);
}

function estimateTravelDistance(
  current: { x: number; y: number },
  pixels: Pixel[],
  grid: BrushGrid,
): number {
  let total = 0;
  let currentPosition = current;

  for (const pixel of pixels) {
    const next = toCanvasPosition(pixel, grid);
    total += Math.abs(next.x - currentPosition.x) + Math.abs(next.y - currentPosition.y);
    currentPosition = next;
  }

  return total;
}

function resolveStartOffset(profile: DrawingProfile): { dx: number; dy: number } | null {
  if (profile.startCursor === "top-left") {
    return null;
  }

  const dx =
    profile.centerToTopLeftDx !== 0 ? profile.centerToTopLeftDx : -Math.floor(profile.canvasWidth / 2);
  const dy =
    profile.centerToTopLeftDy !== 0 ? profile.centerToTopLeftDy : -Math.floor(profile.canvasHeight / 2);

  if (dx === 0 && dy === 0) {
    return null;
  }

  return { dx, dy };
}

function shouldStartFromCanvasCenter(profile: DrawingProfile): boolean {
  return profile.startCursor === "center";
}

function getUsedPaletteColors(pixelMap: PixelMap): Array<{ colorIndex: number; colorHex: string }> {
  const colorByIndex = new Map<number, string>();

  for (const row of pixelMap) {
    for (const pixel of row) {
      if (pixel.alpha <= 0 || pixel.colorIndex < 0) {
        continue;
      }

      if (!colorByIndex.has(pixel.colorIndex)) {
        colorByIndex.set(pixel.colorIndex, pixel.colorHex);
      }
    }
  }

  return Array.from(colorByIndex.entries())
    .sort((left, right) => left[0] - right[0])
    .map(([colorIndex, colorHex]) => ({ colorIndex, colorHex }));
}

function canExtendRun(run: Pixel[], pixel: Pixel): boolean {
  const previous = run[run.length - 1];

  if (!previous) {
    return true;
  }

  if (run.length === 1) {
    return (
      (previous.y === pixel.y && Math.abs(previous.x - pixel.x) === 1) ||
      (previous.x === pixel.x && Math.abs(previous.y - pixel.y) === 1)
    );
  }

  const prevPrev = run[run.length - 2];
  if (!prevPrev) {
    return (
      previous.y === pixel.y && Math.abs(previous.x - pixel.x) === 1
    );
  }

  const isHorizontal = prevPrev.y === previous.y;

  if (isHorizontal) {
    return previous.y === pixel.y && Math.abs(previous.x - pixel.x) === 1;
  }

  return previous.x === pixel.x && Math.abs(previous.y - pixel.y) === 1;
}

function appendPixelRun(
  commands: DrawCommand[],
  run: Pixel[],
  current: { x: number; y: number },
  profile: DrawingProfile,
  grid: BrushGrid,
  recenterPlanner: RecenterPlanner,
  checkpoints: CommandCheckpoint[],
  state: { colorIndex: number; activeSlot: number },
  options: { allowInitialRecenter?: boolean; moveMode?: MoveMode } = {},
): { position: { x: number; y: number }; paintCommandIndex: number | null } {
  const firstPixel = run[0];
  const lastPixel = run[run.length - 1];

  if (!firstPixel || !lastPixel) {
    return { position: current, paintCommandIndex: null };
  }

  const startPos = moveTo(commands, current, firstPixel, grid, recenterPlanner, {
    allowRecenter: options.allowInitialRecenter ?? true,
    ...(options.moveMode !== undefined ? { moveMode: options.moveMode } : {}),
  });
  const paintCommandIndex = commands.length;

  checkpoints.push({
    commandIndex: paintCommandIndex,
    cursorX: startPos.x,
    cursorY: startPos.y,
    brushSize: profile.brushSize,
    brushShape: profile.brushShape,
    colorIndex: state.colorIndex,
    activeSlot: state.activeSlot,
  });

  if (run.length === 1) {
    commands.push(drawCommand(profile.drawButton));
  } else {
    const firstPosition = toCanvasPosition(firstPixel, grid);
    const lastPosition = toCanvasPosition(lastPixel, grid);
    const lineStride =
      profile.brushShape === "square" && profile.brushSize > 1 ? profile.brushSize : 1;
    commands.push(
      lineCommand(
        lastPosition.x - firstPosition.x,
        lastPosition.y - firstPosition.y,
        lineStride,
      ),
    );
  }

  return { position: toCanvasPosition(lastPixel, grid), paintCommandIndex };
}

function appendOrderedPixels(
  commands: DrawCommand[],
  orderedPixels: Pixel[],
  current: { x: number; y: number },
  profile: DrawingProfile,
  grid: BrushGrid,
  recenterPlanner: RecenterPlanner,
  checkpoints: CommandCheckpoint[],
  state: { colorIndex: number; activeSlot: number },
  options: { allowInitialRecenter?: boolean; moveMode?: MoveMode } = {},
): { position: { x: number; y: number }; firstPaintCommandIndex: number | null } {
  let currentPosition = current;
  let run: Pixel[] = [];
  let firstPaintCommandIndex: number | null = null;
  let isFirstRun = true;

  for (const pixel of orderedPixels) {
    if (canExtendRun(run, pixel)) {
      run.push(pixel);
      continue;
    }

    const appendedRun = appendPixelRun(
      commands,
      run,
      currentPosition,
      profile,
      grid,
      recenterPlanner,
      checkpoints,
      state,
      {
        allowInitialRecenter: !isFirstRun || (options.allowInitialRecenter ?? true),
        ...(options.moveMode !== undefined ? { moveMode: options.moveMode } : {}),
      },
    );
    currentPosition = appendedRun.position;
    firstPaintCommandIndex ??= appendedRun.paintCommandIndex;
    run = [pixel];
    isFirstRun = false;
  }

  const appendedRun = appendPixelRun(
    commands,
    run,
    currentPosition,
    profile,
    grid,
    recenterPlanner,
    checkpoints,
    state,
    {
      allowInitialRecenter: !isFirstRun || (options.allowInitialRecenter ?? true),
      ...(options.moveMode !== undefined ? { moveMode: options.moveMode } : {}),
    },
  );
  firstPaintCommandIndex ??= appendedRun.paintCommandIndex;
  return {
    position: appendedRun.position,
    firstPaintCommandIndex,
  };
}

function buildResumeLabel(
  profile: DrawingProfile,
  segmentIndex: number,
  colorHex: string | null,
  slotIndex: number | null,
): string {
  if (profile.colorMode === "mono") {
    return "单色重绘";
  }

  const normalizedColor = colorHex ? colorHex.toUpperCase() : "未知颜色";
  const slotLabel = slotIndex === null ? "" : ` · 槽位 ${slotIndex + 1}`;
  const prefix = profile.colorMode === "official" ? "官方色" : "自定义色";

  return `${prefix} ${segmentIndex + 1} · ${normalizedColor}${slotLabel}`;
}

function appendResumeSegment(
  commands: DrawCommand[],
  resumeSegments: ResumeSegment[],
  orderedPixels: Pixel[],
  current: { x: number; y: number },
  profile: DrawingProfile,
  grid: BrushGrid,
  recenterPlanner: RecenterPlanner,
  checkpoints: CommandCheckpoint[],
  meta: {
    segmentIndex: number;
    colorIndex: number;
    colorHex: string | null;
    slotIndex: number | null;
    resumePrefixCommands: DrawCommand[];
    allowInitialRecenter?: boolean;
    moveMode?: MoveMode;
  },
): { x: number; y: number } {
  const firstPixel = orderedPixels[0];

  if (!firstPixel) {
    return current;
  }

  const firstCanvasPosition = toCanvasPosition(firstPixel, grid);
  const appendedPixels = appendOrderedPixels(
    commands,
    orderedPixels,
    current,
    profile,
    grid,
    recenterPlanner,
    checkpoints,
    { colorIndex: meta.colorIndex, activeSlot: meta.slotIndex ?? profile.startColorIndex },
    {
      allowInitialRecenter: meta.allowInitialRecenter ?? true,
      ...(meta.moveMode !== undefined ? { moveMode: meta.moveMode } : {}),
    },
  );

  resumeSegments.push({
    segmentIndex: meta.segmentIndex,
    label: buildResumeLabel(profile, meta.segmentIndex, meta.colorHex, meta.slotIndex),
    colorHex: meta.colorHex,
    slotIndex: meta.slotIndex,
    resumePrefixCommands: serializeCommands(meta.resumePrefixCommands),
    firstCanvasPosition,
    bodyStartCommandIndex: appendedPixels.firstPaintCommandIndex ?? commands.length,
    commandEndExclusive: commands.length,
  });

  return appendedPixels.position;
}

function computePlannerStats(
  commands: readonly DrawCommand[],
  meta: {
    strategy: string;
    brushesUsed: Set<BrushSize>;
    brushSwitchCount: number;
    skippedWhitePixels: number;
    overpaintEnabled: boolean;
    multiBrushEnabled: boolean;
    backgroundPreFilled?: boolean;
    contourFillLayers?: number;
  },
): PlannerStats {
  let totalMoveSteps = 0;
  let totalPaintSteps = 0;
  let polyCount = 0;
  let paletteConfigCount = 0;
  let colorSelectCount = 0;
  let fillCount = 0;

  for (const cmd of commands) {
    switch (cmd.type) {
      case "move":
        totalMoveSteps +=
          cmd.mode === "diagonal"
            ? Math.max(Math.abs(cmd.dx), Math.abs(cmd.dy))
            : Math.abs(cmd.dx) + Math.abs(cmd.dy);
        break;
      case "line":
        totalPaintSteps += getLineCommandMetrics(cmd.dx, cmd.dy, cmd.stride ?? 1).actionCount;
        break;
      case "poly":
        polyCount += 1;
        totalPaintSteps += getPolyCommandMetrics(cmd.segments).actionCount;
        break;
      case "draw":
        totalPaintSteps += 1;
        break;
      case "fill":
        fillCount += 1;
        break;
      case "paletteConfig":
      case "basicPaletteConfig":
        paletteConfigCount += 1;
        break;
      case "color":
        colorSelectCount += 1;
        break;
      default:
        break;
    }
  }

  return {
    strategy: meta.strategy,
    totalMoveSteps,
    totalPaintSteps,
    polyCount,
    brushSwitchCount: meta.brushSwitchCount,
    brushesUsed: Array.from(meta.brushesUsed).sort((a, b) => b - a),
    paletteConfigCount,
    colorSelectCount,
    skippedWhitePixels: meta.skippedWhitePixels,
    overpaintEnabled: meta.overpaintEnabled,
    multiBrushEnabled: meta.multiBrushEnabled,
    fillCount,
    backgroundPreFilled: Boolean(meta.backgroundPreFilled),
    contourFillLayers: meta.contourFillLayers ?? 0,
  };
}

function buildProfileTiming(profile: DrawingProfile): InputTiming {
  const fastPalette = Boolean(profile.turbo?.fastPalette);
  return {
    buttonPressMs: profile.buttonPressDuration,
    inputDelayMs: profile.inputDelay,
    homeMs: profile.homeDuration,
    // CFG INPUT changes general controls only. Menu timing stays at firmware defaults until T.
    fastPalette,
  };
}

function cloneRecenterPlanner(planner: RecenterPlanner): RecenterPlanner {
  return {
    ...planner,
    center: { ...planner.center },
    stats: { ...planner.stats },
  };
}

function generateTurboPlan(
  pixelMap: PixelMap,
  profile: DrawingProfile,
  recenterStrategy: RecenterStrategy,
  options: ScanlinePlanOptions,
): GeneratedScanlinePlan {
  const turbo = profile.turbo ?? {};
  const fillOptions = resolveFillPlannerOptions(profile);
  const brushPickerRemembers = fillOptions.brushPickerRemembersSelection;
  const multiBrushEnabled = Boolean(turbo.multiBrush) && profile.brushShape === "square";
  const fastPaletteEnabled = Boolean(turbo.fastPalette);
  const skipWhiteBackground =
    Boolean(turbo.skipWhiteBackground) && !options.hasDrawingMask;
  const moveMode = resolveMoveMode(profile);
  const useChebyshev = moveMode === "diagonal";
  const brushExitSettleMs = turbo.brushExitSettleMs ?? BRUSH_PICKER_EXIT_SETTLE_MS;
  const profileTiming = buildProfileTiming(profile);

  const commands: DrawCommand[] = [];
  const resumeSegments: ResumeSegment[] = [];
  const checkpoints: CommandCheckpoint[] = [];
  const recenterPlanner = createRecenterPlanner(profile, recenterStrategy);
  const brushesUsed = new Set<BrushSize>();
  let brushSwitchCount = 0;
  let backgroundPreFilled = false;
  let contourFillLayers = 0;

  const inputConfig = inputConfigCommand(
    profile.buttonPressDuration,
    profile.inputDelay,
    profile.homeDuration,
  );
  commands.push(inputConfig);

  let current: CanvasPoint = { x: 0, y: 0 };
  if (shouldStartFromCanvasCenter(profile)) {
    current = {
      x: Math.floor(profile.canvasWidth / 2),
      y: Math.floor(profile.canvasHeight / 2),
    };
  } else {
    const startOffset = resolveStartOffset(profile);
    if (startOffset) {
      commands.push(moveCommand(startOffset.dx, startOffset.dy, moveMode));
    } else {
      commands.push(homeCommand());
    }
  }
  const initialCursor = { ...current };

  const target = expandPixelMapToCanvas(pixelMap, profile, {
    skipWhiteBackground,
  });

  const rawColors = Array.from(target.countByColorIndex.entries()).map(
    ([colorIndex, pixelCount]) => ({
      colorIndex,
      colorHex: target.hexByColorIndex.get(colorIndex) ?? "#000000",
      pixelCount,
    }),
  );

  if (rawColors.length === 0) {
    // Preserve initial brush setup for empty canvases so command envelope stays consistent.
    commands.push(
      ...buildBrushSwitchCommands(profile, {
        exitSettleMs: brushExitSettleMs,
        assumePickerResetsToDefault: true,
      }),
    );
    brushesUsed.add(profile.brushSize);
    brushSwitchCount += 1;
    commands.push(endCommand());
    return {
      commands,
      recenterStats: recenterPlanner.stats,
      checkpoints,
      plannerStats: computePlannerStats(commands, {
        strategy: "turbo-multi-brush",
        brushesUsed,
        brushSwitchCount,
        skippedWhitePixels: target.skippedWhitePixels,
        overpaintEnabled: true,
        multiBrushEnabled,
        backgroundPreFilled: false,
        contourFillLayers: 0,
      }),
      resumePlan: {
        inputConfigCommand: serializeCommand(inputConfig),
        initialCursor,
        segments: resumeSegments,
        checkpoints,
      },
    };
  }

  const stepMs = Math.max(1, profile.buttonPressDuration + profile.inputDelay);
  const avgBrushSwitchMs = estimateBrushSwitchDurationMs(
    { brushSize: 27, brushShape: "square" },
    stepMs,
    {
      from: { brushSize: 1, brushShape: "square" },
      exitSettleMs: brushExitSettleMs,
      assumePickerResetsToDefault: !brushPickerRemembers,
    },
  );
  const switchPenaltySteps = Math.max(20, Math.ceil(avgBrushSwitchMs / stepMs));

  const bgPreFillCandidate = shouldUseBackgroundPreFill(target, profile, {
    contourFill: fillOptions.contourFill,
    ...(options.hasDrawingMask !== undefined ? { hasDrawingMask: options.hasDrawingMask } : {}),
  });

  const schedule = fastPaletteEnabled
    ? buildFastPaletteSchedule(rawColors, profile.colorMode, profile.startColorIndex)
    : buildLegacyOrderedSchedule(rawColors, profile, bgPreFillCandidate?.colorIndex);

  if (schedule.needsBasicPaletteReset) {
    commands.push(basicPaletteResetCommand());
  }

  const rankByColorIndex = new Map<number, number>(
    schedule.entries.map((entry) => [entry.colorIndex, entry.painterRank]),
  );

  const trackLiveVisual = fillOptions.contourFill === "hybrid";
  const visualTable = trackLiveVisual || bgPreFillCandidate
    ? buildVisualColorTable(target, profile)
    : null;
  const liveVisual = trackLiveVisual
    ? new Int32Array(target.width * target.height).fill(WHITE_VISUAL_ID)
    : null;
  const treatCanvasEdgesAsWalls =
    target.width === 256 && target.height === 256 && !options.hasDrawingMask;

  let currentBrush: BrushSize | null = null;
  let segmentIndex = 0;
  let startEntryIndex = 0;

  // Tier 1: Global Background Pre-Fill (1 atomic FILL at startup cursor -> 0 moves!).
  if (
    bgPreFillCandidate &&
    schedule.entries[0]?.colorIndex === bgPreFillCandidate.colorIndex
  ) {
    const bgEntry = schedule.entries[0]!;
    if (bgEntry.activateCommands.length > 0) {
      commands.push(...bgEntry.activateCommands);
      if (!fastPaletteEnabled) {
        commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
      }
    }

    const fillCmdIdx = commands.length;
    checkpoints.push({
      commandIndex: fillCmdIdx,
      cursorX: current.x,
      cursorY: current.y,
      brushSize: 7,
      brushShape: "round",
      colorIndex: bgEntry.colorIndex,
      activeSlot: bgEntry.slotIndex,
    });
    commands.push(buildProfileFillCommand(fillOptions));
    backgroundPreFilled = true;

    if (liveVisual && visualTable) {
      const bgVisualId = visualTable.visualIdByColorIndex.get(bgEntry.colorIndex) ?? 1;
      liveVisual.fill(bgVisualId);
    }

    const recoveryPrefix: DrawCommand[] = [
      ...(schedule.needsBasicPaletteReset ? [basicPaletteResetCommand()] : []),
      ...bgEntry.recoveryActivateCommands,
    ];
    resumeSegments.push({
      segmentIndex,
      label: buildResumeLabel(
        profile,
        segmentIndex,
        bgEntry.colorHex,
        profile.colorMode === "mono" ? null : bgEntry.slotIndex,
      ),
      colorHex: bgEntry.colorHex,
      slotIndex: profile.colorMode === "mono" ? null : bgEntry.slotIndex,
      resumePrefixCommands: serializeCommands(recoveryPrefix),
      firstCanvasPosition: { ...current },
      bodyStartCommandIndex: fillCmdIdx,
      commandEndExclusive: commands.length,
    });
    segmentIndex += 1;
    startEntryIndex = 1;
  }

  for (let ei = startEntryIndex; ei < schedule.entries.length; ei += 1) {
    const entry = schedule.entries[ei]!;
    // Build required mask and Painter's Algorithm allowed mask (current + future colors).
    const reqMask = new Uint8Array(target.width * target.height);
    const allowMask = new Uint8Array(target.width * target.height);

    for (let i = 0; i < target.colorGrid.length; i += 1) {
      const cellColor = target.colorGrid[i]!;
      if (cellColor === entry.colorIndex) {
        reqMask[i] = 1;
        allowMask[i] = 1;
      } else if (cellColor >= 0) {
        const cellRank = rankByColorIndex.get(cellColor);
        if (cellRank !== undefined && cellRank > entry.painterRank) {
          allowMask[i] = 1;
        }
      }
    }

    const layers = decomposeColorMultiBrush(reqMask, allowMask, target.width, target.height, {
      minBrushSize: profile.brushSize,
      currentBrush,
      switchPenaltySteps,
      multiBrushEnabled,
    });

    if (layers.length === 0) {
      continue;
    }

    // Activate color before painting this layer.
    const didSelectColor = entry.activateCommands.length > 0;
    if (didSelectColor) {
      commands.push(...entry.activateCommands);
      if (!fastPaletteEnabled) {
        commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
      }
    }

    const baseCommandOffset = commands.length;

    // Candidate Plan A: Multi-Brush + Continuous POLY (with exact picker-memory tracking).
    const planACommands: DrawCommand[] = [];
    const planACheckpoints: CommandCheckpoint[] = [];
    const planARecenter = cloneRecenterPlanner(recenterPlanner);
    const planABrushesUsed = new Set<BrushSize>();
    let planABrushSwitchCount = 0;
    let planACursor: CanvasPoint = { ...current };
    let planABrush: BrushSize | null = currentBrush;
    let planAFirstCanvasPos: CanvasPoint | null = null;
    let planAFirstPaintIdx: number | null = null;
    const planAFirstLayerBrush: BrushSize = layers[0]!.brushSize;
    let isFirstStrokeOfColor = true;

    for (const layer of layers) {
      if (planABrush !== layer.brushSize) {
        planACommands.push(
          ...buildBrushSwitchCommands(
            { brushSize: layer.brushSize, brushShape: profile.brushShape },
            {
              from: planABrush
                ? { brushSize: planABrush, brushShape: profile.brushShape }
                : null,
              exitSettleMs: brushExitSettleMs,
              assumePickerResetsToDefault: !brushPickerRemembers,
            },
          ),
        );
        planABrush = layer.brushSize;
        planABrushesUsed.add(layer.brushSize);
        planABrushSwitchCount += 1;
      }

      if (layer.brushSize === 1 && layer.b1Mask) {
        const chains = traceContinuousPolylinesB1(
          layer.b1Mask,
          target.width,
          target.height,
          planACursor,
          useChebyshev,
        );

        for (const chain of chains) {
          const startPoint: CanvasPoint = { x: chain.startX, y: chain.startY };
          if (!planAFirstCanvasPos) {
            planAFirstCanvasPos = startPoint;
          }

          planACursor = moveToCanvasPoint(planACommands, planACursor, startPoint, planARecenter, {
            allowRecenter: !isFirstStrokeOfColor || !didSelectColor,
            moveMode,
          });
          isFirstStrokeOfColor = false;

          const paintIndex = baseCommandOffset + planACommands.length;
          planAFirstPaintIdx ??= paintIndex;
          planACheckpoints.push({
            commandIndex: paintIndex,
            cursorX: planACursor.x,
            cursorY: planACursor.y,
            brushSize: layer.brushSize,
            brushShape: profile.brushShape,
            colorIndex: entry.colorIndex,
            activeSlot: entry.slotIndex,
          });

          emitPolylineSegments(planACommands, chain.segments, profile);
          planACursor = { x: chain.endX, y: chain.endY };
        }
      } else if (layer.strokes && layer.strokes.length > 0) {
        const orderedStrokes = orderStrokes2Opt(layer.strokes, planACursor, useChebyshev);
        if (!planAFirstCanvasPos && orderedStrokes[0]) {
          planAFirstCanvasPos = { x: orderedStrokes[0].x0, y: orderedStrokes[0].y0 };
        }

        planACursor = emitDirectedStrokesWithChaining(
          planACommands,
          orderedStrokes,
          planACursor,
          profile,
          moveMode,
          (from, to, mode) => {
            moveToCanvasPoint(planACommands, from, to, planARecenter, {
              allowRecenter: !isFirstStrokeOfColor || !didSelectColor,
              moveMode: mode,
            });
            isFirstStrokeOfColor = false;
          },
          (startPos, _endPos, localCmdIdx) => {
            const absIdx = baseCommandOffset + localCmdIdx;
            planAFirstPaintIdx ??= absIdx;
            planACheckpoints.push({
              commandIndex: absIdx,
              cursorX: startPos.x,
              cursorY: startPos.y,
              brushSize: layer.brushSize,
              brushShape: profile.brushShape,
              colorIndex: entry.colorIndex,
              activeSlot: entry.slotIndex,
            });
          },
        );
      }
    }

    // Tier 2: Color-Layer Racing Hybrid Contour+Fill (Plan B vs Plan A).
    let usePlanB = false;
    let planB: ReturnType<typeof planContourFillColorLayer> = null;
    const targetVisualId = visualTable?.visualIdByColorIndex.get(entry.colorIndex) ?? 1;

    if (fillOptions.contourFill === "hybrid" && liveVisual) {
      planB = planContourFillColorLayer({
        entry: {
          colorIndex: entry.colorIndex,
          colorHex: entry.colorHex,
          slotIndex: entry.slotIndex,
        },
        targetVisualId,
        reqMask,
        allowMask,
        liveVisual,
        width: target.width,
        height: target.height,
        startCursor: current,
        startBrush: currentBrush,
        profile,
        timing: profileTiming,
        fillOptions,
        brushExitSettleMs,
        switchPenaltySteps,
        multiBrushEnabled,
        moveMode,
        useChebyshev,
        treatCanvasEdgesAsWalls,
        baseCommandOffset,
      });

      if (planB && planB.fillCount > 0) {
        const planAMs = estimateRuntimeMs(planACommands, profile);
        const planBMs = estimateRuntimeMs(planB.commands, profile);
        if (planBMs < planAMs) {
          usePlanB = true;
        }
      }
    }

    let firstCanvasPosition: CanvasPoint | null;
    let firstPaintCommandIndex: number | null;
    let firstLayerBrush: BrushSize | null;

    if (usePlanB && planB) {
      commands.push(...planB.commands);
      checkpoints.push(...planB.checkpoints);
      current = planB.endCursor;
      currentBrush = planB.endBrush;
      for (const b of planB.brushesUsed) {
        brushesUsed.add(b);
      }
      brushSwitchCount += planB.brushSwitchCount;
      contourFillLayers += 1;
      firstCanvasPosition = planB.firstCanvasPosition;
      firstPaintCommandIndex = planB.firstPaintCommandIndex;
      firstLayerBrush = planB.firstLayerBrush;
      if (liveVisual) {
        liveVisual.set(planB.simulatedVisual);
      }
    } else {
      commands.push(...planACommands);
      checkpoints.push(...planACheckpoints);
      recenterPlanner.stats = planARecenter.stats;
      current = planACursor;
      currentBrush = planABrush;
      for (const b of planABrushesUsed) {
        brushesUsed.add(b);
      }
      brushSwitchCount += planABrushSwitchCount;
      firstCanvasPosition = planAFirstCanvasPos;
      firstPaintCommandIndex = planAFirstPaintIdx;
      firstLayerBrush = planAFirstLayerBrush;

      if (liveVisual) {
        for (const layer of layers) {
          if (layer.brushSize === 1 && layer.b1Mask) {
            applyMaskToVisual(liveVisual, layer.b1Mask, targetVisualId);
          } else if (layer.strokes && layer.strokes.length > 0) {
            applyMultiBrushStrokesToVisual(
              liveVisual,
              target.width,
              target.height,
              layer.strokes,
              targetVisualId,
            );
          }
        }
      }
    }

    if (firstCanvasPosition) {
      const recoveryBrushCmds =
        firstLayerBrush !== null
          ? buildBrushSwitchCommands(
              { brushSize: firstLayerBrush, brushShape: profile.brushShape },
              {
                exitSettleMs: brushExitSettleMs,
                assumePickerResetsToDefault: true,
              },
            )
          : [];
      const recoveryPrefix: DrawCommand[] = [
        ...recoveryBrushCmds,
        ...(schedule.needsBasicPaletteReset ? [basicPaletteResetCommand()] : []),
        ...entry.recoveryActivateCommands,
      ];

      resumeSegments.push({
        segmentIndex,
        label: buildResumeLabel(
          profile,
          segmentIndex,
          entry.colorHex,
          profile.colorMode === "mono" ? null : entry.slotIndex,
        ),
        colorHex: entry.colorHex,
        slotIndex: profile.colorMode === "mono" ? null : entry.slotIndex,
        resumePrefixCommands: serializeCommands(recoveryPrefix),
        firstCanvasPosition,
        bodyStartCommandIndex: firstPaintCommandIndex ?? commands.length,
        commandEndExclusive: commands.length,
      });
      segmentIndex += 1;
    }
  }

  commands.push(endCommand());

  // Deduplicate and sort checkpoints monotonically by commandIndex.
  const dedupCheckpoints: CommandCheckpoint[] = [];
  let lastCheckpointIndex = -1;
  for (const cp of checkpoints) {
    if (cp.commandIndex > lastCheckpointIndex) {
      dedupCheckpoints.push(cp);
      lastCheckpointIndex = cp.commandIndex;
    }
  }

  const strategy =
    contourFillLayers > 0
      ? "turbo-hybrid-contour-fill"
      : backgroundPreFilled
        ? "turbo-background-fill"
        : multiBrushEnabled
          ? "turbo-multi-brush"
          : "turbo-polyline";

  return {
    commands,
    recenterStats: recenterPlanner.stats,
    checkpoints: dedupCheckpoints,
    plannerStats: computePlannerStats(commands, {
      strategy,
      brushesUsed,
      brushSwitchCount,
      skippedWhitePixels: target.skippedWhitePixels,
      overpaintEnabled: true,
      multiBrushEnabled,
      backgroundPreFilled,
      contourFillLayers,
    }),
    resumePlan: {
      inputConfigCommand: serializeCommand(inputConfig),
      initialCursor,
      segments: resumeSegments,
      checkpoints: dedupCheckpoints,
    },
  };
}

function buildLegacyOrderedSchedule(
  rawColors: ReadonlyArray<{ colorIndex: number; colorHex: string; pixelCount: number }>,
  profile: DrawingProfile,
  preferredFirstColorIndex?: number,
) {
  const sorted = [...rawColors].sort((a, b) => {
    if (preferredFirstColorIndex !== undefined) {
      if (a.colorIndex === preferredFirstColorIndex) return -1;
      if (b.colorIndex === preferredFirstColorIndex) return 1;
    }
    return a.colorIndex - b.colorIndex;
  });
  if (profile.colorMode === "mono") {
    const primary = sorted[0]!;
    const activate = profile.startColorIndex === 0 ? [] : [colorCommand(profile.startColorIndex)];
    return {
      needsBasicPaletteReset: false,
      entries: [
        {
          colorIndex: primary.colorIndex,
          colorHex: primary.colorHex,
          pixelCount: primary.pixelCount,
          painterRank: 0,
          slotIndex: profile.startColorIndex,
          activateCommands: activate,
          recoveryActivateCommands: activate,
          usesBasicPalette: false,
        },
      ],
    };
  }

  const entries = sorted.map((c, idx) => {
    const slotIndex = idx % PALETTE_SLOT_COUNT;
    if (profile.colorMode === "official") {
      const cell = officialPaletteCellFromIndex(c.colorIndex);
      const cfg = basicPaletteConfigCommand(slotIndex, cell.row, cell.col);
      return {
        colorIndex: c.colorIndex,
        colorHex: c.colorHex,
        pixelCount: c.pixelCount,
        painterRank: idx,
        slotIndex,
        activateCommands: [cfg, colorCommand(slotIndex)],
        recoveryActivateCommands: [cfg, colorCommand(slotIndex)],
        usesBasicPalette: true,
        officialCell: { row: cell.row, col: cell.col },
      };
    }

    const cfg = paletteConfigCommand(slotIndex, c.colorHex);
    return {
      colorIndex: c.colorIndex,
      colorHex: c.colorHex,
      pixelCount: c.pixelCount,
      painterRank: idx,
      slotIndex,
      activateCommands: [cfg, colorCommand(slotIndex)],
      recoveryActivateCommands: [cfg, colorCommand(slotIndex)],
      usesBasicPalette: false,
    };
  });

  return {
    needsBasicPaletteReset: profile.colorMode === "official",
    entries,
  };
}

export function generateScanlinePlan(
  pixelMap: PixelMap,
  profile: DrawingProfile,
  pathStrategy: PathStrategy = "scanline",
  recenterStrategy: RecenterStrategy = "off",
  options: ScanlinePlanOptions = {},
): GeneratedScanlinePlan {
  // Use the full Turbo Multi-Brush / Fast Palette / 2D Polyline planner whenever
  // profile.turbo is configured (default in DEFAULT_PROFILE and all profiles/*.json!).
  if (
    profile.turbo &&
    (profile.turbo.multiBrush ||
      profile.turbo.fastPalette ||
      profile.turbo.skipWhiteBackground ||
      profile.turbo.diagonalMove ||
      profile.turbo.continuousHoldMove ||
      (profile.turbo.contourFill !== undefined && profile.turbo.contourFill !== "off"))
  ) {
    const plan = generateTurboPlan(pixelMap, profile, recenterStrategy, options);
    if (!plan.plannerStats.fillCount) return plan;
    // A cheaper layer can move the next layer's starting point or add brush changes.
    // Compare complete plans only if a fill was actually selected.
    const brushes = generateTurboPlan(pixelMap, {
      ...profile,
      turbo: { ...profile.turbo, contourFill: "off" },
    }, recenterStrategy, options);
    return estimateRuntimeMs(plan.commands, profile) < estimateRuntimeMs(brushes.commands, profile)
      ? plan
      : brushes;
  }

  const commands: DrawCommand[] = [];
  const grid = createBrushGrid(profile);
  const recenterPlanner = createRecenterPlanner(profile, recenterStrategy);
  const resumeSegments: ResumeSegment[] = [];
  const checkpoints: CommandCheckpoint[] = [];
  const brushSetupCommands = buildAutomaticBrushSetupCommands(profile);
  const moveMode = resolveMoveMode(profile);
  const brushesUsed = new Set<BrushSize>([profile.brushSize]);
  let current = { x: 0, y: 0 };
  let segmentIndex = 0;

  const inputConfig = inputConfigCommand(
    profile.buttonPressDuration,
    profile.inputDelay,
    profile.homeDuration,
  );
  commands.push(inputConfig);
  commands.push(...brushSetupCommands);

  if (shouldStartFromCanvasCenter(profile)) {
    current = {
      x: Math.floor(profile.canvasWidth / 2),
      y: Math.floor(profile.canvasHeight / 2),
    };
  } else {
    const startOffset = resolveStartOffset(profile);
    if (startOffset) {
      commands.push(moveCommand(startOffset.dx, startOffset.dy, moveMode));
    } else {
      commands.push(homeCommand());
    }
  }

  const initialCursor = { ...current };

  const pixelsByColor = groupPixelsByColor(pixelMap);

  if (profile.colorMode === "mono") {
    const usedColorIndexes = [profile.startColorIndex];
    let selectedColor: number | null = profile.startColorIndex;

    for (const colorIndex of usedColorIndexes) {
      let didSelectColor = false;

      if (selectedColor !== colorIndex) {
        commands.push(colorCommand(colorIndex));
        commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
        selectedColor = colorIndex;
        didSelectColor = true;
      }

      const orderedPixels = getOrderedPixelsForColor(
        pixelsByColor,
        colorIndex,
        current,
        profile,
        grid,
        pathStrategy,
      );
      current = appendResumeSegment(
        commands,
        resumeSegments,
        orderedPixels,
        current,
        profile,
        grid,
        recenterPlanner,
        checkpoints,
        {
          segmentIndex,
          colorIndex,
          colorHex: orderedPixels[0]?.colorHex ?? null,
          slotIndex: null,
          resumePrefixCommands: [
            ...brushSetupCommands,
            ...(profile.startColorIndex === 0
              ? []
              : [
                  colorCommand(profile.startColorIndex),
                  waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS),
                ]),
          ],
          allowInitialRecenter: !didSelectColor,
          moveMode,
        },
      );
      segmentIndex += 1;
    }
  } else if (profile.colorMode === "palette") {
    const usedColors = getUsedPaletteColors(pixelMap);

    for (let batchStart = 0; batchStart < usedColors.length; batchStart += PALETTE_SLOT_COUNT) {
      const batch = usedColors.slice(batchStart, batchStart + PALETTE_SLOT_COUNT);
      const batchPrefixCommands = batch.map((color, slotIndex) =>
        paletteConfigCommand(slotIndex, color.colorHex),
      );
      let selectedSlot: number | null = null;

      commands.push(...batchPrefixCommands);

      for (const [slotIndex, color] of batch.entries()) {
        let didSelectColor = false;

        if (selectedSlot !== slotIndex) {
          commands.push(colorCommand(slotIndex));
          commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
          selectedSlot = slotIndex;
          didSelectColor = true;
        }

        const orderedPixels = getOrderedPixelsForColor(
          pixelsByColor,
          color.colorIndex,
          current,
          profile,
          grid,
          pathStrategy,
        );
        current = appendResumeSegment(
          commands,
          resumeSegments,
          orderedPixels,
          current,
          profile,
          grid,
          recenterPlanner,
          checkpoints,
          {
            segmentIndex,
            colorIndex: color.colorIndex,
            colorHex: color.colorHex,
            slotIndex,
            resumePrefixCommands: [
              ...brushSetupCommands,
              ...batchPrefixCommands.slice(slotIndex),
              colorCommand(slotIndex),
              waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS),
            ],
            allowInitialRecenter: !didSelectColor,
            moveMode,
          },
        );
        segmentIndex += 1;
      }
    }
  } else {
    const usedColors = getUsedPaletteColors(pixelMap);
    let didResetOfficialPaletteState = false;

    for (let batchStart = 0; batchStart < usedColors.length; batchStart += PALETTE_SLOT_COUNT) {
      const batch = usedColors.slice(batchStart, batchStart + PALETTE_SLOT_COUNT);
      const batchConfigCommands = batch.map((color, slotIndex) => {
        const cell = officialPaletteCellFromIndex(color.colorIndex);
        return basicPaletteConfigCommand(slotIndex, cell.row, cell.col);
      });
      let selectedSlot: number | null = null;

      if (!didResetOfficialPaletteState) {
        commands.push(basicPaletteResetCommand());
        didResetOfficialPaletteState = true;
      }

      commands.push(...batchConfigCommands);

      for (const [slotIndex, color] of batch.entries()) {
        let didSelectColor = false;

        if (selectedSlot !== slotIndex) {
          commands.push(colorCommand(slotIndex));
          commands.push(waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS));
          selectedSlot = slotIndex;
          didSelectColor = true;
        }

        const orderedPixels = getOrderedPixelsForColor(
          pixelsByColor,
          color.colorIndex,
          current,
          profile,
          grid,
          pathStrategy,
        );
        current = appendResumeSegment(
          commands,
          resumeSegments,
          orderedPixels,
          current,
          profile,
          grid,
          recenterPlanner,
          checkpoints,
          {
            segmentIndex,
            colorIndex: color.colorIndex,
            colorHex: color.colorHex,
            slotIndex,
            resumePrefixCommands: [
              ...brushSetupCommands,
              basicPaletteResetCommand(),
              ...batchConfigCommands.slice(slotIndex),
              colorCommand(slotIndex),
              waitCommand(COLOR_SELECT_CANVAS_SETTLE_WAIT_MS),
            ],
            allowInitialRecenter: !didSelectColor,
            moveMode,
          },
        );
        segmentIndex += 1;
      }
    }
  }

  commands.push(endCommand());

  return {
    commands,
    recenterStats: recenterPlanner.stats,
    checkpoints,
    plannerStats: computePlannerStats(commands, {
      strategy: pathStrategy,
      brushesUsed,
      brushSwitchCount: 1,
      skippedWhitePixels: 0,
      overpaintEnabled: false,
      multiBrushEnabled: false,
    }),
    resumePlan: {
      inputConfigCommand: serializeCommand(inputConfig),
      initialCursor,
      segments: resumeSegments,
      checkpoints,
    },
  };
}

export function generateScanlineCommands(
  pixelMap: PixelMap,
  profile: DrawingProfile,
  pathStrategy: PathStrategy = "scanline",
  recenterStrategy: RecenterStrategy = "off",
  options: ScanlinePlanOptions = {},
): DrawCommand[] {
  return generateScanlinePlan(pixelMap, profile, pathStrategy, recenterStrategy, options).commands;
}

export function estimateRuntimeMs(commands: DrawCommand[], profile: DrawingProfile): number {
  const fastPalette = Boolean(profile.turbo?.fastPalette);
  let timing = buildProfileTiming(profile);
  const basicPaletteState = createBasicPaletteTimingState();

  return commands.reduce((total, command) => {
    switch (command.type) {
      case "inputConfig":
        timing = {
          ...timing,
          buttonPressMs: command.buttonPressMs,
          inputDelayMs: command.inputDelayMs,
          homeMs: command.homeMs,
        };
        return total;
      case "timing":
        timing = {
          ...timing,
          buttonPressMs: command.buttonPressMs,
          inputDelayMs: command.inputDelayMs,
          ...(command.menuPressDuration !== undefined
            ? { menuPressMs: command.menuPressDuration }
            : {}),
          ...(command.menuInputDelay !== undefined
            ? { menuInputDelayMs: command.menuInputDelay }
            : {}),
        };
        return total;
      case "home":
        return total + timing.homeMs * 2 + timing.inputDelayMs;
      case "move": {
        const stepMs = timing.buttonPressMs + timing.inputDelayMs;
        if (command.mode === "diagonal") {
          return total + Math.max(Math.abs(command.dx), Math.abs(command.dy)) * stepMs;
        }
        if (command.mode === "hold") {
          const xSteps = Math.abs(command.dx);
          const ySteps = Math.abs(command.dy);
          const xMs =
            xSteps >= HOLD_MOVE_MIN_STEPS
              ? HOLD_MOVE_OVERHEAD_MS + xSteps * HOLD_MOVE_MS_PER_STEP
              : xSteps * stepMs;
          const yMs =
            ySteps >= HOLD_MOVE_MIN_STEPS
              ? HOLD_MOVE_OVERHEAD_MS + ySteps * HOLD_MOVE_MS_PER_STEP
              : ySteps * stepMs;
          return total + xMs + yMs;
        }
        return total + (Math.abs(command.dx) + Math.abs(command.dy)) * stepMs;
      }
      case "stick":
        return total + command.ms + timing.inputDelayMs;
      case "line": {
        const metrics = getLineCommandMetrics(command.dx, command.dy, command.stride ?? 1);
        return total + metrics.actionCount * (timing.buttonPressMs + timing.inputDelayMs);
      }
      case "poly": {
        const metrics = getPolyCommandMetrics(command.segments);
        return total + metrics.actionCount * (timing.buttonPressMs + timing.inputDelayMs);
      }
      case "draw":
      case "press":
        return total + timing.buttonPressMs + timing.inputDelayMs;
      case "fill":
        return total + estimateFillCommandDurationMs(command, timing);
      case "color":
        return total + estimateColorSelectDurationMs(command.index, timing, { fastPalette });
      case "paletteConfig": {
        const hex = command.colorHex.replace(/^#/u, "");
        const red = Number.parseInt(hex.slice(0, 2), 16);
        const green = Number.parseInt(hex.slice(2, 4), 16);
        const blue = Number.parseInt(hex.slice(4, 6), 16);

        return (
          total +
          estimatePaletteConfigDurationMs(command.slot, red, green, blue, timing, { fastPalette })
        );
      }
      case "basicPaletteConfig": {
        const estimatedDuration = estimateBasicPaletteConfigDurationMs(
          command.slot,
          command.row,
          command.col,
          timing,
          { basicPaletteState, fastPalette },
        );
        updateBasicPaletteTimingState(
          basicPaletteState,
          command.slot,
          command.row,
          command.col,
        );
        return total + estimatedDuration;
      }
      case "basicPaletteReset":
        resetBasicPaletteTimingState(basicPaletteState);
        return total;
      case "wait":
        return total + command.ms;
      case "pause":
      case "resume":
      case "end":
        return total;
      default:
        return total;
    }
  }, 0);
}
