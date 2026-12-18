import {
  buildBrushSwitchCommands,
  estimateBrushSwitchDurationMs,
} from "../brushBehavior.js";
import {
  fillCommand,
  moveCommand,
  type DrawCommand,
  type FillCommand,
} from "../protocol/commands.js";
import {
  DEFAULT_FILL_TIMING,
  estimateFillCommandDurationMs,
  type InputTiming,
} from "../protocol/timing.js";
import type {
  BrushSize,
  CanvasPoint,
  CommandCheckpoint,
  ContourFillMode,
  DrawingProfile,
  MoveMode,
} from "../types.js";
import {
  decomposeColorMultiBrush,
  emitDirectedStrokesWithChaining,
  emitPolylineSegments,
  orderStrokes2Opt,
  traceContinuousPolylinesB1,
  type CanvasTarget,
  type DirectedStroke,
} from "./multiBrush.js";

export const WHITE_VISUAL_ID = 0;

export interface ResolvedFillPlannerOptions {
  contourFill: ContourFillMode;
  brushPickerRemembersSelection: boolean;
  fillSwitchSettleMs: number;
  fillActionSettleMs: number;
  fillReturnSettleMs: number;
  fillUseSubmenu: boolean;
  fillMinZonePixels: number;
  fillMinSeedClearance: number;
}

export interface BackgroundPreFillCandidate {
  colorIndex: number;
  colorHex: string;
  pixelCount: number;
}

export interface VisualColorTable {
  visualIdByColorIndex: Map<number, number>;
  visualIdByHex: Map<string, number>;
}

export interface ContourFillSeed {
  x: number;
  y: number;
  clearance: number;
  area: number;
}

export interface ContourFillLayerPlan {
  commands: DrawCommand[];
  checkpoints: CommandCheckpoint[];
  endCursor: CanvasPoint;
  endBrush: BrushSize | null;
  firstCanvasPosition: CanvasPoint | null;
  firstPaintCommandIndex: number | null;
  firstLayerBrush: BrushSize | null;
  brushesUsed: BrushSize[];
  brushSwitchCount: number;
  fillCount: number;
  simulatedVisual: Int32Array;
}

const HOLD_MOVE_MIN_STEPS = 10;

export function resolveFillPlannerOptions(profile: DrawingProfile): ResolvedFillPlannerOptions {
  const turbo = profile.turbo;
  const contourFill: ContourFillMode =
    turbo?.contourFill === "off" ||
    turbo?.contourFill === "background" ||
    turbo?.contourFill === "hybrid"
      ? turbo.contourFill
      : "off";

  return {
    contourFill,
    brushPickerRemembersSelection:
      turbo?.brushPickerRemembersSelection ?? Boolean(turbo),
    fillSwitchSettleMs: turbo?.fillSwitchSettleMs ?? DEFAULT_FILL_TIMING.switchSettleMs,
    fillActionSettleMs: turbo?.fillActionSettleMs ?? DEFAULT_FILL_TIMING.fillSettleMs,
    fillReturnSettleMs: turbo?.fillReturnSettleMs ?? DEFAULT_FILL_TIMING.returnSettleMs,
    fillUseSubmenu: turbo?.fillUseSubmenu ?? DEFAULT_FILL_TIMING.useSubmenu,
    fillMinZonePixels: Math.max(16, Math.round(turbo?.fillMinZonePixels ?? 350)),
    fillMinSeedClearance: Math.max(1, Math.round(turbo?.fillMinSeedClearance ?? 3)),
  };
}

export function buildProfileFillCommand(options: ResolvedFillPlannerOptions): FillCommand {
  return fillCommand({
    switchSettleMs: options.fillSwitchSettleMs,
    fillSettleMs: options.fillActionSettleMs,
    returnSettleMs: options.fillReturnSettleMs,
    useSubmenu: options.fillUseSubmenu,
  });
}

export function buildVisualColorTable(
  target: CanvasTarget,
  profile: DrawingProfile,
): VisualColorTable {
  const visualIdByColorIndex = new Map<number, number>();
  const visualIdByHex = new Map<string, number>([["#ffffff", WHITE_VISUAL_ID]]);
  let nextId = 1;

  for (const [colorIndex, rawHex] of target.hexByColorIndex.entries()) {
    const normalizedHex =
      profile.colorMode === "mono" ? "#000000" : rawHex.toLowerCase();
    let visualId = visualIdByHex.get(normalizedHex);
    if (visualId === undefined) {
      visualId = nextId;
      nextId += 1;
      visualIdByHex.set(normalizedHex, visualId);
    }
    visualIdByColorIndex.set(colorIndex, visualId);
  }

  return { visualIdByColorIndex, visualIdByHex };
}

export function shouldUseBackgroundPreFill(
  target: CanvasTarget,
  profile: DrawingProfile,
  options: {
    contourFill: ContourFillMode;
    hasDrawingMask?: boolean;
  },
): BackgroundPreFillCandidate | null {
  if (options.contourFill !== "background" && options.contourFill !== "hybrid") {
    return null;
  }
  if (options.hasDrawingMask) {
    return null;
  }
  if (profile.colorMode === "mono") {
    return null;
  }
  if (target.width !== 256 || target.height !== 256) {
    return null;
  }

  const totalCanvasPixels = target.width * target.height;
  let totalTargetPixels = 0;
  let dominantColorIndex = -1;
  let dominantPixelCount = 0;

  for (const [colorIndex, pixelCount] of target.countByColorIndex.entries()) {
    totalTargetPixels += pixelCount;
    if (pixelCount > dominantPixelCount) {
      dominantPixelCount = pixelCount;
      dominantColorIndex = colorIndex;
    }
  }

  // Only pre-fill full-bleed opaque 256x256 canvases where every pixel has an
  // explicit target color (zero transparent or skipped-white blank pixels!).
  if (totalTargetPixels !== totalCanvasPixels || dominantColorIndex < 0) {
    return null;
  }

  const dominantHex = (target.hexByColorIndex.get(dominantColorIndex) ?? "#000000").toLowerCase();
  if (dominantHex === "#ffffff") {
    return null;
  }

  if (dominantPixelCount < Math.ceil(totalCanvasPixels * 0.25)) {
    return null;
  }

  return {
    colorIndex: dominantColorIndex,
    colorHex: dominantHex,
    pixelCount: dominantPixelCount,
  };
}

export function floodFill4Int32(
  canvas: Int32Array,
  width: number,
  height: number,
  sx: number,
  sy: number,
  newValue: number,
): number {
  if (sx < 0 || sy < 0 || sx >= width || sy >= height) {
    return 0;
  }
  const startIdx = sy * width + sx;
  const oldValue = canvas[startIdx]!;
  if (oldValue === newValue) {
    return 0;
  }

  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  canvas[startIdx] = newValue;
  queue[tail++] = startIdx;

  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % width;
    const y = (idx / width) | 0;
    if (x + 1 < width && canvas[idx + 1] === oldValue) {
      canvas[idx + 1] = newValue;
      queue[tail++] = idx + 1;
    }
    if (x - 1 >= 0 && canvas[idx - 1] === oldValue) {
      canvas[idx - 1] = newValue;
      queue[tail++] = idx - 1;
    }
    if (y + 1 < height && canvas[idx + width] === oldValue) {
      canvas[idx + width] = newValue;
      queue[tail++] = idx + width;
    }
    if (y - 1 >= 0 && canvas[idx - width] === oldValue) {
      canvas[idx - width] = newValue;
      queue[tail++] = idx - width;
    }
  }

  return tail;
}

export function findComponents4(
  mask: Uint8Array,
  width: number,
  height: number,
): Int32Array[] {
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const components: Int32Array[] = [];

  for (let i = 0; i < total; i += 1) {
    if (mask[i] === 0 || visited[i] === 1) {
      continue;
    }
    let head = 0;
    let tail = 0;
    visited[i] = 1;
    queue[tail++] = i;

    while (head < tail) {
      const idx = queue[head++]!;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x + 1 < width && mask[idx + 1] === 1 && visited[idx + 1] === 0) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (x - 1 >= 0 && mask[idx - 1] === 1 && visited[idx - 1] === 0) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (y + 1 < height && mask[idx + width] === 1 && visited[idx + width] === 0) {
        visited[idx + width] = 1;
        queue[tail++] = idx + width;
      }
      if (y - 1 >= 0 && mask[idx - width] === 1 && visited[idx - width] === 0) {
        visited[idx - width] = 1;
        queue[tail++] = idx - width;
      }
    }

    components.push(queue.slice(0, tail));
  }

  return components;
}

export function poleOfInaccessibility(
  pocketPixels: Int32Array,
  width: number,
  height: number,
): { x: number; y: number; clearance: number } {
  if (pocketPixels.length === 1) {
    const idx = pocketPixels[0]!;
    return { x: idx % width, y: (idx / width) | 0, clearance: 1 };
  }

  const total = width * height;
  const inPocket = new Uint8Array(total);
  for (let i = 0; i < pocketPixels.length; i += 1) {
    inPocket[pocketPixels[i]!] = 1;
  }

  const dist = new Int32Array(total).fill(-1);
  const queue = new Int32Array(pocketPixels.length);
  let head = 0;
  let tail = 0;

  for (let i = 0; i < pocketPixels.length; i += 1) {
    const idx = pocketPixels[i]!;
    const x = idx % width;
    const y = (idx / width) | 0;
    const touchesOutside =
      (x > 0 && inPocket[idx - 1] === 0) ||
      (x + 1 < width && inPocket[idx + 1] === 0) ||
      (y > 0 && inPocket[idx - width] === 0) ||
      (y + 1 < height && inPocket[idx + width] === 0);
    if (touchesOutside) {
      dist[idx] = 1;
      queue[tail++] = idx;
    }
  }

  if (tail === 0) {
    return {
      x: Math.floor(width / 2),
      y: Math.floor(height / 2),
      clearance: Math.floor(Math.min(width, height) / 2),
    };
  }

  let bestIdx = queue[0]!;
  let bestDist = 1;

  while (head < tail) {
    const idx = queue[head++]!;
    const d = dist[idx]!;
    if (d > bestDist) {
      bestDist = d;
      bestIdx = idx;
    }
    const x = idx % width;
    const y = (idx / width) | 0;
    const nextD = d + 1;
    if (x + 1 < width && inPocket[idx + 1] === 1 && dist[idx + 1]! < 0) {
      dist[idx + 1] = nextD;
      queue[tail++] = idx + 1;
    }
    if (x - 1 >= 0 && inPocket[idx - 1] === 1 && dist[idx - 1]! < 0) {
      dist[idx - 1] = nextD;
      queue[tail++] = idx - 1;
    }
    if (y + 1 < height && inPocket[idx + width] === 1 && dist[idx + width]! < 0) {
      dist[idx + width] = nextD;
      queue[tail++] = idx + width;
    }
    if (y - 1 >= 0 && inPocket[idx - width] === 1 && dist[idx - width]! < 0) {
      dist[idx - width] = nextD;
      queue[tail++] = idx - width;
    }
  }

  return {
    x: bestIdx % width,
    y: (bestIdx / width) | 0,
    clearance: bestDist,
  };
}

function pointDistance(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  useChebyshev: boolean,
): number {
  const dx = Math.abs(ax - bx);
  const dy = Math.abs(ay - by);
  return useChebyshev ? Math.max(dx, dy) : dx + dy;
}

function emitSimpleMove(
  commands: DrawCommand[],
  from: CanvasPoint,
  to: CanvasPoint,
  moveMode: MoveMode,
): CanvasPoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (dx === 0 && dy === 0) {
    return { x: to.x, y: to.y };
  }
  const effectiveMode: MoveMode =
    moveMode === "hold" && Math.abs(dx) + Math.abs(dy) < HOLD_MOVE_MIN_STEPS
      ? "discrete"
      : moveMode;
  commands.push(moveCommand(dx, dy, effectiveMode));
  return { x: to.x, y: to.y };
}

function stampStrokeToVisual(
  visual: Int32Array,
  width: number,
  height: number,
  stroke: DirectedStroke,
  visualId: number,
): void {
  const r = (stroke.brushSize - 1) >> 1;
  const minX = Math.max(0, Math.min(stroke.x0, stroke.x1) - r);
  const maxX = Math.min(width - 1, Math.max(stroke.x0, stroke.x1) + r);
  const minY = Math.max(0, Math.min(stroke.y0, stroke.y1) - r);
  const maxY = Math.min(height - 1, Math.max(stroke.y0, stroke.y1) + r);

  for (let y = minY; y <= maxY; y += 1) {
    const rowOffset = y * width;
    for (let x = minX; x <= maxX; x += 1) {
      visual[rowOffset + x] = visualId;
    }
  }
}

export function applyMultiBrushStrokesToVisual(
  visual: Int32Array,
  width: number,
  height: number,
  strokes: readonly DirectedStroke[],
  visualId: number,
): void {
  for (const stroke of strokes) {
    stampStrokeToVisual(visual, width, height, stroke, visualId);
  }
}

export function applyMaskToVisual(
  visual: Int32Array,
  mask: Uint8Array,
  visualId: number,
): void {
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i] === 1) {
      visual[i] = visualId;
    }
  }
}

function extractWatertightWallAndPockets(
  region: Uint8Array,
  reqMask: Uint8Array,
  liveVisual: Int32Array,
  targetVisualId: number,
  width: number,
  height: number,
  options: {
    treatCanvasEdgesAsWalls: boolean;
    fillMinZonePixels: number;
    fillMinSeedClearance: number;
  },
): { wallMask: Uint8Array; wallPixels: number; acceptedSeeds: ContourFillSeed[] } {
  const total = width * height;
  const wallMask = new Uint8Array(total);
  let wallPixels = 0;

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const onYEdge = y === 0 || y === height - 1;
    for (let x = 0; x < width; x += 1) {
      const idx = row + x;
      if (region[idx] === 0) {
        continue;
      }
      let isBoundary = !options.treatCanvasEdgesAsWalls && (onYEdge || x === 0 || x === width - 1);
      if (!isBoundary) {
        // W8 watertight inner closure: 4-connected continuous POLY & leak-proof
        // against both 4-connected and 8-connected flood fills.
        if (x + 1 < width && region[idx + 1] === 0) isBoundary = true;
        else if (x - 1 >= 0 && region[idx - 1] === 0) isBoundary = true;
        else if (y + 1 < height && region[idx + width] === 0) isBoundary = true;
        else if (y - 1 >= 0 && region[idx - width] === 0) isBoundary = true;
        else if (x + 1 < width && y + 1 < height && region[idx + width + 1] === 0) isBoundary = true;
        else if (x - 1 >= 0 && y + 1 < height && region[idx + width - 1] === 0) isBoundary = true;
        else if (x + 1 < width && y - 1 >= 0 && region[idx - width + 1] === 0) isBoundary = true;
        else if (x - 1 >= 0 && y - 1 >= 0 && region[idx - width - 1] === 0) isBoundary = true;
      }

      if (isBoundary) {
        wallMask[idx] = 1;
        wallPixels += 1;
      }
    }
  }

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const acceptedSeeds: ContourFillSeed[] = [];

  for (let i = 0; i < total; i += 1) {
    if (region[i] === 0 || wallMask[i] === 1 || visited[i] === 1) {
      continue;
    }

    const baseVisual = liveVisual[i]!;
    if (baseVisual === targetVisualId) {
      visited[i] = 1;
      // When explicitly painting white over unpainted white (e.g., masked template),
      // fold required pixels into the pen wall so they get stamped explicitly.
      if (targetVisualId === WHITE_VISUAL_ID && reqMask[i] === 1) {
        wallMask[i] = 1;
        wallPixels += 1;
      }
      continue;
    }

    let head = 0;
    let tail = 0;
    visited[i] = 1;
    queue[tail++] = i;

    while (head < tail) {
      const idx = queue[head++]!;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (
        x + 1 < width &&
        region[idx + 1] === 1 &&
        wallMask[idx + 1] === 0 &&
        visited[idx + 1] === 0 &&
        liveVisual[idx + 1] === baseVisual
      ) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (
        x - 1 >= 0 &&
        region[idx - 1] === 1 &&
        wallMask[idx - 1] === 0 &&
        visited[idx - 1] === 0 &&
        liveVisual[idx - 1] === baseVisual
      ) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (
        y + 1 < height &&
        region[idx + width] === 1 &&
        wallMask[idx + width] === 0 &&
        visited[idx + width] === 0 &&
        liveVisual[idx + width] === baseVisual
      ) {
        visited[idx + width] = 1;
        queue[tail++] = idx + width;
      }
      if (
        y - 1 >= 0 &&
        region[idx - width] === 1 &&
        wallMask[idx - width] === 0 &&
        visited[idx - width] === 0 &&
        liveVisual[idx - width] === baseVisual
      ) {
        visited[idx - width] = 1;
        queue[tail++] = idx - width;
      }
    }

    const pocketPixels = queue.slice(0, tail);
    if (pocketPixels.length < options.fillMinZonePixels) {
      for (let k = 0; k < pocketPixels.length; k += 1) {
        wallMask[pocketPixels[k]!] = 1;
      }
      wallPixels += pocketPixels.length;
      continue;
    }

    const seed = poleOfInaccessibility(pocketPixels, width, height);
    if (seed.clearance < options.fillMinSeedClearance) {
      for (let k = 0; k < pocketPixels.length; k += 1) {
        wallMask[pocketPixels[k]!] = 1;
      }
      wallPixels += pocketPixels.length;
      continue;
    }

    acceptedSeeds.push({
      x: seed.x,
      y: seed.y,
      clearance: seed.clearance,
      area: pocketPixels.length,
    });
  }

  return { wallMask, wallPixels, acceptedSeeds };
}

function absorbEnclosedAllowableHoles(
  compPixels: Int32Array,
  allowMask: Uint8Array,
  width: number,
  height: number,
  scratchQueue: Int32Array,
): Uint8Array {
  const total = width * height;
  const region = new Uint8Array(total);
  for (let i = 0; i < compPixels.length; i += 1) {
    region[compPixels[i]!] = 1;
  }

  // BFS from all forbidden pixels (!region && !allowMask) through !region.
  // Any !region pixel NOT reachable from a forbidden pixel is strictly enclosed by
  // `region` and safe to overpaint under Painter's Algorithm!
  const outsideForbidden = new Uint8Array(total);
  let head = 0;
  let tail = 0;

  for (let i = 0; i < total; i += 1) {
    if (region[i] === 0 && allowMask[i] === 0) {
      outsideForbidden[i] = 1;
      scratchQueue[tail++] = i;
    }
  }

  while (head < tail) {
    const idx = scratchQueue[head++]!;
    const x = idx % width;
    const y = (idx / width) | 0;
    if (x + 1 < width && region[idx + 1] === 0 && outsideForbidden[idx + 1] === 0) {
      outsideForbidden[idx + 1] = 1;
      scratchQueue[tail++] = idx + 1;
    }
    if (x - 1 >= 0 && region[idx - 1] === 0 && outsideForbidden[idx - 1] === 0) {
      outsideForbidden[idx - 1] = 1;
      scratchQueue[tail++] = idx - 1;
    }
    if (y + 1 < height && region[idx + width] === 0 && outsideForbidden[idx + width] === 0) {
      outsideForbidden[idx + width] = 1;
      scratchQueue[tail++] = idx + width;
    }
    if (y - 1 >= 0 && region[idx - width] === 0 && outsideForbidden[idx - width] === 0) {
      outsideForbidden[idx - width] = 1;
      scratchQueue[tail++] = idx - width;
    }
  }

  for (let i = 0; i < total; i += 1) {
    if (region[i] === 0 && outsideForbidden[i] === 0 && allowMask[i] === 1) {
      region[i] = 1;
    }
  }

  return region;
}

function estimateComponentMultiBrushMs(
  compPixels: Int32Array,
  allowMask: Uint8Array,
  width: number,
  height: number,
  startCursor: CanvasPoint,
  startBrush: BrushSize | null,
  profile: DrawingProfile,
  options: {
    stepMs: number;
    switchPenaltySteps: number;
    multiBrushEnabled: boolean;
    useChebyshev: boolean;
    brushExitSettleMs: number;
    brushPickerRemembersSelection: boolean;
  },
): number {
  const compReq = new Uint8Array(width * height);
  for (let i = 0; i < compPixels.length; i += 1) {
    compReq[compPixels[i]!] = 1;
  }

  const layers = decomposeColorMultiBrush(compReq, allowMask, width, height, {
    minBrushSize: profile.brushSize,
    currentBrush: startBrush,
    switchPenaltySteps: options.switchPenaltySteps,
    multiBrushEnabled: options.multiBrushEnabled,
  });

  let totalMs = 0;
  let simCursor = { ...startCursor };
  let simBrush = startBrush;

  for (const layer of layers) {
    if (simBrush !== layer.brushSize) {
      totalMs += estimateBrushSwitchDurationMs(
        { brushSize: layer.brushSize, brushShape: profile.brushShape },
        options.stepMs,
        {
          from: simBrush ? { brushSize: simBrush, brushShape: profile.brushShape } : null,
          exitSettleMs: options.brushExitSettleMs,
          assumePickerResetsToDefault: !options.brushPickerRemembersSelection,
        },
      );
      simBrush = layer.brushSize;
    }

    if (layer.brushSize === 1 && layer.b1Mask) {
      const chains = traceContinuousPolylinesB1(
        layer.b1Mask,
        width,
        height,
        simCursor,
        options.useChebyshev,
      );
      for (const chain of chains) {
        const moveSteps = pointDistance(
          simCursor.x,
          simCursor.y,
          chain.startX,
          chain.startY,
          options.useChebyshev,
        );
        totalMs += (moveSteps + chain.steps + 1) * options.stepMs;
        simCursor = { x: chain.endX, y: chain.endY };
      }
    } else if (layer.strokes && layer.strokes.length > 0) {
      const ordered = orderStrokes2Opt(layer.strokes, simCursor, options.useChebyshev);
      for (const s of ordered) {
        const d = pointDistance(simCursor.x, simCursor.y, s.x0, s.y0, options.useChebyshev);
        const len = Math.abs(s.x1 - s.x0) + Math.abs(s.y1 - s.y0);
        totalMs += (d <= 1 ? d + len : d + len + 1) * options.stepMs;
        simCursor = { x: s.x1, y: s.y1 };
      }
    }
  }

  return totalMs;
}

export function planContourFillColorLayer(params: {
  entry: {
    colorIndex: number;
    colorHex: string;
    slotIndex: number;
  };
  targetVisualId: number;
  reqMask: Uint8Array;
  allowMask: Uint8Array;
  liveVisual: Int32Array;
  width: number;
  height: number;
  startCursor: CanvasPoint;
  startBrush: BrushSize | null;
  profile: DrawingProfile;
  timing: InputTiming;
  fillOptions: ResolvedFillPlannerOptions;
  brushExitSettleMs: number;
  switchPenaltySteps: number;
  multiBrushEnabled: boolean;
  moveMode: MoveMode;
  useChebyshev: boolean;
  treatCanvasEdgesAsWalls: boolean;
  baseCommandOffset: number;
}): ContourFillLayerPlan | null {
  const {
    entry,
    targetVisualId,
    reqMask,
    allowMask,
    liveVisual,
    width,
    height,
    profile,
    timing,
    fillOptions,
    brushExitSettleMs,
    switchPenaltySteps,
    multiBrushEnabled,
    moveMode,
    useChebyshev,
    treatCanvasEdgesAsWalls,
    baseCommandOffset,
  } = params;

  // Watertight 1px contours require 1px square base resolution.
  if (profile.brushSize !== 1 || profile.brushShape !== "square") {
    return null;
  }

  const total = width * height;
  const components = findComponents4(reqMask, width, height);
  if (components.length === 0) {
    return null;
  }

  const stepMs = Math.max(1, timing.buttonPressMs + timing.inputDelayMs);
  const fillCmd = buildProfileFillCommand(fillOptions);
  const fillDurationMs = estimateFillCommandDurationMs(fillCmd, timing);
  const switchTo1Ms =
    params.startBrush === 1
      ? 0
      : estimateBrushSwitchDurationMs(
          { brushSize: 1, brushShape: profile.brushShape },
          stepMs,
          {
            from: params.startBrush
              ? { brushSize: params.startBrush, brushShape: profile.brushShape }
              : null,
            exitSettleMs: brushExitSettleMs,
            assumePickerResetsToDefault: !fillOptions.brushPickerRemembersSelection,
          },
        );

  const scratchQueue = new Int32Array(total);
  const cfUnionRegion = new Uint8Array(total);
  let anyCfAccepted = false;

  for (const comp of components) {
    if (comp.length < fillOptions.fillMinZonePixels) {
      continue;
    }

    const region = absorbEnclosedAllowableHoles(comp, allowMask, width, height, scratchQueue);
    const analysis = extractWatertightWallAndPockets(
      region,
      reqMask,
      liveVisual,
      targetVisualId,
      width,
      height,
      {
        treatCanvasEdgesAsWalls,
        fillMinZonePixels: fillOptions.fillMinZonePixels,
        fillMinSeedClearance: fillOptions.fillMinSeedClearance,
      },
    );

    if (analysis.acceptedSeeds.length === 0) {
      continue;
    }

    // Per-component cost gate so mixed layers (e.g., solid squares + curved rings
    // in the same color) send solid squares to Multi-Brush and curved/large zones to CF.
    const compMbEstMs = estimateComponentMultiBrushMs(
      comp,
      allowMask,
      width,
      height,
      params.startCursor,
      params.startBrush,
      profile,
      {
        stepMs,
        switchPenaltySteps,
        multiBrushEnabled,
        useChebyshev,
        brushExitSettleMs,
        brushPickerRemembersSelection: fillOptions.brushPickerRemembersSelection,
      },
    );
    const compCfEstMs =
      analysis.wallPixels * stepMs * 1.15 +
      analysis.acceptedSeeds.length * fillDurationMs +
      (analysis.wallPixels > 0 ? switchTo1Ms * 0.5 : 0);

    if (compCfEstMs < compMbEstMs) {
      for (let i = 0; i < total; i += 1) {
        if (region[i] === 1) {
          cfUnionRegion[i] = 1;
        }
      }
      anyCfAccepted = true;
    }
  }

  if (!anyCfAccepted) {
    return null;
  }

  // Recompute unified watertight walls and pockets on the union of accepted CF
  // regions so merged/nested components share one clean exterior wall and zero
  // pocket-splitting interference can ever happen.
  const unified = extractWatertightWallAndPockets(
    cfUnionRegion,
    reqMask,
    liveVisual,
    targetVisualId,
    width,
    height,
    {
      treatCanvasEdgesAsWalls,
      fillMinZonePixels: fillOptions.fillMinZonePixels,
      fillMinSeedClearance: fillOptions.fillMinSeedClearance,
    },
  );

  if (unified.acceptedSeeds.length === 0) {
    return null;
  }

  const commands: DrawCommand[] = [];
  const checkpoints: CommandCheckpoint[] = [];
  const brushesUsedSet = new Set<BrushSize>();
  const simulatedVisual = new Int32Array(liveVisual);

  let cursor: CanvasPoint = { ...params.startCursor };
  let currentBrush: BrushSize | null = params.startBrush;
  let brushSwitchCount = 0;
  let fillCount = 0;
  let firstCanvasPosition: CanvasPoint | null = null;
  let firstPaintCommandIndex: number | null = null;
  let firstLayerBrush: BrushSize | null = params.startBrush;
  let capturedFirstBrush = false;

  const ensureBrush = (targetBrush: BrushSize) => {
    if (!capturedFirstBrush) {
      firstLayerBrush = targetBrush;
      capturedFirstBrush = true;
    }
    if (currentBrush !== targetBrush) {
      commands.push(
        ...buildBrushSwitchCommands(
          { brushSize: targetBrush, brushShape: profile.brushShape },
          {
            from: currentBrush
              ? { brushSize: currentBrush, brushShape: profile.brushShape }
              : null,
            exitSettleMs: brushExitSettleMs,
            assumePickerResetsToDefault: !fillOptions.brushPickerRemembersSelection,
          },
        ),
      );
      currentBrush = targetBrush;
      brushesUsedSet.add(targetBrush);
      brushSwitchCount += 1;
    }
  };

  // Phase 1: Draw all watertight 1px contour walls (if any; 0px on full-canvas fill!).
  if (unified.wallPixels > 0) {
    ensureBrush(1);
    const chains = traceContinuousPolylinesB1(
      unified.wallMask,
      width,
      height,
      cursor,
      useChebyshev,
    );

    for (const chain of chains) {
      const startPoint: CanvasPoint = { x: chain.startX, y: chain.startY };
      if (!firstCanvasPosition) {
        firstCanvasPosition = startPoint;
      }
      cursor = emitSimpleMove(commands, cursor, startPoint, moveMode);
      const paintIdx = baseCommandOffset + commands.length;
      firstPaintCommandIndex ??= paintIdx;
      checkpoints.push({
        commandIndex: paintIdx,
        cursorX: cursor.x,
        cursorY: cursor.y,
        brushSize: 1,
        brushShape: profile.brushShape,
        colorIndex: entry.colorIndex,
        activeSlot: entry.slotIndex,
      });
      emitPolylineSegments(commands, chain.segments, profile);
      cursor = { x: chain.endX, y: chain.endY };
    }

    applyMaskToVisual(simulatedVisual, unified.wallMask, targetVisualId);
  }

  // Phase 2: Execute atomic FILL taps in nearest-neighbor order.
  // Hardware safety invariant (#35/#38): cursor ALWAYS moves while Brush [8] is
  // active, then executes one atomic `FILL` (Brush -> Bucket -> Click -> Brush).
  const remainingSeeds = [...unified.acceptedSeeds];
  while (remainingSeeds.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remainingSeeds.length; i += 1) {
      const s = remainingSeeds[i]!;
      const d = pointDistance(cursor.x, cursor.y, s.x, s.y, useChebyshev);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const [seed] = remainingSeeds.splice(bestIdx, 1);
    if (!seed) {
      break;
    }

    if (!capturedFirstBrush) {
      firstLayerBrush = currentBrush;
      capturedFirstBrush = true;
    }
    const seedPoint: CanvasPoint = { x: seed.x, y: seed.y };
    if (!firstCanvasPosition) {
      firstCanvasPosition = seedPoint;
    }
    cursor = emitSimpleMove(commands, cursor, seedPoint, moveMode);

    const fillCmdIdx = baseCommandOffset + commands.length;
    firstPaintCommandIndex ??= fillCmdIdx;
    checkpoints.push({
      commandIndex: fillCmdIdx,
      cursorX: cursor.x,
      cursorY: cursor.y,
      brushSize: currentBrush ?? 7,
      brushShape: currentBrush === null ? "round" : profile.brushShape,
      colorIndex: entry.colorIndex,
      activeSlot: entry.slotIndex,
    });

    commands.push(fillCmd);
    fillCount += 1;
    floodFill4Int32(simulatedVisual, width, height, seed.x, seed.y, targetVisualId);
  }

  // Phase 3: Paint any remaining required pixels (outside cfUnionRegion) with Multi-Brush.
  // Executed AFTER Phase 1+2 so large-brush overpainting can never split fill pockets!
  const remainingReq = new Uint8Array(total);
  let remainingCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (reqMask[i] === 1 && cfUnionRegion[i] === 0) {
      remainingReq[i] = 1;
      remainingCount += 1;
    }
  }

  if (remainingCount > 0) {
    const residualLayers = decomposeColorMultiBrush(remainingReq, allowMask, width, height, {
      minBrushSize: profile.brushSize,
      currentBrush,
      switchPenaltySteps,
      multiBrushEnabled,
    });

    for (const layer of residualLayers) {
      ensureBrush(layer.brushSize);

      if (layer.brushSize === 1 && layer.b1Mask) {
        const chains = traceContinuousPolylinesB1(
          layer.b1Mask,
          width,
          height,
          cursor,
          useChebyshev,
        );
        for (const chain of chains) {
          const startPoint: CanvasPoint = { x: chain.startX, y: chain.startY };
          if (!firstCanvasPosition) {
            firstCanvasPosition = startPoint;
          }
          cursor = emitSimpleMove(commands, cursor, startPoint, moveMode);
          const paintIdx = baseCommandOffset + commands.length;
          firstPaintCommandIndex ??= paintIdx;
          checkpoints.push({
            commandIndex: paintIdx,
            cursorX: cursor.x,
            cursorY: cursor.y,
            brushSize: layer.brushSize,
            brushShape: profile.brushShape,
            colorIndex: entry.colorIndex,
            activeSlot: entry.slotIndex,
          });
          emitPolylineSegments(commands, chain.segments, profile);
          cursor = { x: chain.endX, y: chain.endY };
        }
        applyMaskToVisual(simulatedVisual, layer.b1Mask, targetVisualId);
      } else if (layer.strokes && layer.strokes.length > 0) {
        const orderedStrokes = orderStrokes2Opt(layer.strokes, cursor, useChebyshev);
        if (!firstCanvasPosition && orderedStrokes[0]) {
          firstCanvasPosition = { x: orderedStrokes[0].x0, y: orderedStrokes[0].y0 };
        }

        cursor = emitDirectedStrokesWithChaining(
          commands,
          orderedStrokes,
          cursor,
          profile,
          moveMode,
          (from, to, mode) => {
            emitSimpleMove(commands, from, to, mode);
          },
          (startPos, _endPos, localIdx) => {
            const absIdx = baseCommandOffset + localIdx;
            firstPaintCommandIndex ??= absIdx;
            checkpoints.push({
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
        applyMultiBrushStrokesToVisual(
          simulatedVisual,
          width,
          height,
          orderedStrokes,
          targetVisualId,
        );
      }
    }
  }

  // Exact O(N) framebuffer self-verification: reject Plan B on any single missed
  // required pixel or any single leaked pixel outside allowMask!
  for (let i = 0; i < total; i += 1) {
    if (reqMask[i] === 1 && simulatedVisual[i] !== targetVisualId) {
      return null;
    }
    if (allowMask[i] === 0 && simulatedVisual[i] !== liveVisual[i]) {
      return null;
    }
  }

  return {
    commands,
    checkpoints,
    endCursor: cursor,
    endBrush: currentBrush,
    firstCanvasPosition,
    firstPaintCommandIndex,
    firstLayerBrush,
    brushesUsed: Array.from(brushesUsedSet),
    brushSwitchCount,
    fillCount,
    simulatedVisual,
  };
}
