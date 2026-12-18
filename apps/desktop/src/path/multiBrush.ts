import {
  ALL_SQUARE_BRUSH_SIZES,
  BRUSH_SELECTOR_COLUMN_BY_SIZE,
  BRUSH_SELECTOR_ROW_BY_SHAPE,
} from "../brushBehavior.js";
import { createBrushGrid, gridCellBounds, isGridCellInBounds } from "../brushGrid.js";
import {
  DEFAULT_PALETTE_SLOT_CELLS,
  OFFICIAL_COLOR_GRID,
} from "../config/officialPalette.js";
import {
  drawCommand,
  lineCommand,
  moveCommand,
  polyCommand,
  type DrawCommand,
} from "../protocol/commands.js";
import {
  getLineCommandMetrics,
  POLY_DIRECTION_DELTAS,
  POLY_MAX_STEPS,
  POLY_MAX_TOKENS,
} from "../protocol/lineMetrics.js";
import type {
  BrushShape,
  BrushSize,
  CanvasPoint,
  DrawingProfile,
  MoveMode,
  PixelMap,
  PolyDirection,
  PolySegment,
} from "../types.js";

export interface DirectedStroke {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  brushSize: BrushSize;
}

export interface CanvasTarget {
  width: number;
  height: number;
  colorGrid: Int32Array;
  hexByColorIndex: Map<number, string>;
  countByColorIndex: Map<number, number>;
  skippedWhitePixels: number;
}

export interface BrushLayerDecomposition {
  brushSize: BrushSize;
  strokes?: DirectedStroke[];
  b1Mask?: Uint8Array;
  coveredPixels: number;
}

export interface PolylineChain {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  segments: PolySegment[];
  steps: number;
}

interface StripCandidate {
  dir: 0 | 1; // 0 = horizontal, 1 = vertical
  fixed: number;
  start: number;
  end: number;
  dirty: boolean;
  best: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    newly: number;
    cost: number;
    score: number;
  } | null;
}

const HELD_KARP_MAX_STROKES = 12;

export function buildIntegralMask(mask: Uint8Array, width: number, height: number): Int32Array {
  const stride = width + 1;
  const integral = new Int32Array(stride * (height + 1));

  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    const base = (y + 1) * stride;
    const prev = y * stride;
    const maskRow = y * width;

    for (let x = 0; x < width; x += 1) {
      rowSum += mask[maskRow + x]!;
      integral[base + x + 1] = integral[prev + x + 1]! + rowSum;
    }
  }

  return integral;
}

export function rectSumIntegral(
  integral: Int32Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const stride = width + 1;
  return (
    integral[(y1 + 1) * stride + (x1 + 1)]! -
    integral[y0 * stride + (x1 + 1)]! -
    integral[(y1 + 1) * stride + x0]! +
    integral[y0 * stride + x0]!
  );
}

export function expandPixelMapToCanvas(
  pixelMap: PixelMap,
  profile: DrawingProfile,
  options: {
    skipWhiteBackground?: boolean;
  } = {},
): CanvasTarget {
  const width = profile.canvasWidth;
  const height = profile.canvasHeight;
  const grid = createBrushGrid(profile);
  const colorGrid = new Int32Array(width * height).fill(-1);
  const hexByColorIndex = new Map<number, string>();
  const countByColorIndex = new Map<number, number>();
  // With transparency, opaque white can be the subject (e.g. white lettering).
  const skipWhite = Boolean(options.skipWhiteBackground) && profile.colorMode !== "mono" &&
    !pixelMap.some((row) => row.some((pixel) => pixel.alpha === 0));
  let skippedWhitePixels = 0;

  for (const row of pixelMap) {
    for (const pixel of row) {
      if (pixel.alpha <= 0 || pixel.colorIndex < 0) {
        continue;
      }

      if (profile.colorMode === "mono" && pixel.colorIndex !== profile.startColorIndex) {
        continue;
      }

      if (!isGridCellInBounds(grid, pixel)) {
        continue;
      }

      const normalizedHex = pixel.colorHex.toLowerCase();
      const bounds = gridCellBounds(grid, pixel);
      const cellArea = bounds.width * bounds.height;

      if (skipWhite && normalizedHex === "#ffffff") {
        skippedWhitePixels += cellArea;
        continue;
      }

      hexByColorIndex.set(pixel.colorIndex, normalizedHex);

      for (let y = bounds.y; y <= bounds.maxY; y += 1) {
        const rowOffset = y * width;
        for (let x = bounds.x; x <= bounds.maxX; x += 1) {
          colorGrid[rowOffset + x] = pixel.colorIndex;
        }
      }
    }
  }

  for (let i = 0; i < colorGrid.length; i += 1) {
    const colorIndex = colorGrid[i]!;
    if (colorIndex < 0) {
      continue;
    }
    countByColorIndex.set(colorIndex, (countByColorIndex.get(colorIndex) ?? 0) + 1);
  }

  return {
    width,
    height,
    colorGrid,
    hexByColorIndex,
    countByColorIndex,
    skippedWhitePixels,
  };
}

function evaluateStripCandidate(
  candidate: StripCandidate,
  uncovInt: Int32Array,
  width: number,
  brushSize: BrushSize,
  mandatory: boolean,
): StripCandidate["best"] {
  const r = (brushSize - 1) >> 1;
  let best: StripCandidate["best"] = null;

  if (candidate.dir === 0) {
    const y = candidate.fixed;
    let x = candidate.start;
    while (x <= candidate.end) {
      if (rectSumIntegral(uncovInt, width, x - r, y - r, x + r, y + r) === 0) {
        x += 1;
        continue;
      }
      const sx0 = x;
      let lastGood = x;
      let gap = 0;
      x += 1;
      while (x <= candidate.end) {
        if (rectSumIntegral(uncovInt, width, x - r, y - r, x + r, y + r) > 0) {
          lastGood = x;
          gap = 0;
        } else {
          gap += 1;
          if (gap >= 2 * brushSize) {
            break;
          }
        }
        x += 1;
      }
      const sx1 = lastGood;
      const newly = rectSumIntegral(uncovInt, width, sx0 - r, y - r, sx1 + r, y + r);
      const cost = sx1 - sx0 + 1;
      const score = mandatory ? newly / Math.max(1, cost) : newly - cost * 1.6;
      if ((mandatory ? newly > 0 : score > 0) && (!best || score > best.score)) {
        best = { x0: sx0, y0: y, x1: sx1, y1: y, newly, cost, score };
      }
    }
  } else {
    const x = candidate.fixed;
    let y = candidate.start;
    while (y <= candidate.end) {
      if (rectSumIntegral(uncovInt, width, x - r, y - r, x + r, y + r) === 0) {
        y += 1;
        continue;
      }
      const sy0 = y;
      let lastGood = y;
      let gap = 0;
      y += 1;
      while (y <= candidate.end) {
        if (rectSumIntegral(uncovInt, width, x - r, y - r, x + r, y + r) > 0) {
          lastGood = y;
          gap = 0;
        } else {
          gap += 1;
          if (gap >= 2 * brushSize) {
            break;
          }
        }
        y += 1;
      }
      const sy1 = lastGood;
      const newly = rectSumIntegral(uncovInt, width, x - r, sy0 - r, x + r, sy1 + r);
      const cost = sy1 - sy0 + 1;
      const score = mandatory ? newly / Math.max(1, cost) : newly - cost * 1.6;
      if ((mandatory ? newly > 0 : score > 0) && (!best || score > best.score)) {
        best = { x0: x, y0: sy0, x1: x, y1: sy1, newly, cost, score };
      }
    }
  }

  return best;
}

export function extractSquareBrushStrokes(
  reqMask: Uint8Array,
  allowMask: Uint8Array,
  width: number,
  height: number,
  brushSize: BrushSize,
  mandatory = false,
): { strokes: DirectedStroke[]; coveredPixels: number; strokeSteps: number; remaining: Uint8Array } {
  const r = (brushSize - 1) >> 1;
  const brushArea = brushSize * brushSize;
  const allowInt = buildIntegralMask(allowMask, width, height);
  const validCenter = new Uint8Array(width * height);
  let validCount = 0;

  for (let y = r; y < height - r; y += 1) {
    const rowOffset = y * width;
    for (let x = r; x < width - r; x += 1) {
      if (rectSumIntegral(allowInt, width, x - r, y - r, x + r, y + r) === brushArea) {
        validCenter[rowOffset + x] = 1;
        validCount += 1;
      }
    }
  }

  if (validCount === 0) {
    return { strokes: [], coveredPixels: 0, strokeSteps: 0, remaining: reqMask };
  }

  const uncovered = new Uint8Array(reqMask);
  let remainingPixels = 0;
  for (let i = 0; i < uncovered.length; i += 1) {
    remainingPixels += uncovered[i]!;
  }
  if (remainingPixels === 0) {
    return { strokes: [], coveredPixels: 0, strokeSteps: 0, remaining: uncovered };
  }

  const candidates: StripCandidate[] = [];

  for (let y = r; y < height - r; y += 1) {
    const rowOffset = y * width;
    let x = r;
    while (x < width - r) {
      if (validCenter[rowOffset + x] === 0) {
        x += 1;
        continue;
      }
      const x0 = x;
      while (x < width - r && validCenter[rowOffset + x] === 1) {
        x += 1;
      }
      candidates.push({ dir: 0, fixed: y, start: x0, end: x - 1, dirty: true, best: null });
    }
  }

  for (let x = r; x < width - r; x += 1) {
    let y = r;
    while (y < height - r) {
      if (validCenter[y * width + x] === 0) {
        y += 1;
        continue;
      }
      const y0 = y;
      while (y < height - r && validCenter[y * width + x] === 1) {
        y += 1;
      }
      candidates.push({ dir: 1, fixed: x, start: y0, end: y - 1, dirty: true, best: null });
    }
  }

  const strokes: DirectedStroke[] = [];
  let totalCovered = 0;
  let totalStrokeSteps = 0;
  const maxIterations = Math.max(800, Math.ceil((width * height) / Math.max(1, brushSize)));

  for (let iter = 0; iter < maxIterations && remainingPixels > 0; iter += 1) {
    const uncovInt = buildIntegralMask(uncovered, width, height);
    let bestPick: StripCandidate["best"] = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      if (candidate.dirty) {
        candidate.best = evaluateStripCandidate(candidate, uncovInt, width, brushSize, mandatory);
        candidate.dirty = false;
      }
      const pick = candidate.best;
      if (pick && (!bestPick || pick.score > bestPick.score)) {
        bestPick = pick;
      }
    }

    if (!bestPick) {
      break;
    }

    if (!mandatory && bestPick.newly < Math.max(brushSize * 2, bestPick.cost * 1.8)) {
      break;
    }

    strokes.push({
      x0: bestPick.x0,
      y0: bestPick.y0,
      x1: bestPick.x1,
      y1: bestPick.y1,
      brushSize,
    });
    totalCovered += bestPick.newly;
    totalStrokeSteps += bestPick.cost;

    const rx0 = Math.min(bestPick.x0, bestPick.x1) - r;
    const rx1 = Math.max(bestPick.x0, bestPick.x1) + r;
    const ry0 = Math.min(bestPick.y0, bestPick.y1) - r;
    const ry1 = Math.max(bestPick.y0, bestPick.y1) + r;

    for (let yy = ry0; yy <= ry1; yy += 1) {
      const rowOffset = yy * width;
      for (let xx = rx0; xx <= rx1; xx += 1) {
        if (uncovered[rowOffset + xx] === 1) {
          uncovered[rowOffset + xx] = 0;
          remainingPixels -= 1;
        }
      }
    }

    // Invalidate only candidates whose brush footprint intersects the painted box.
    const inflX0 = rx0 - r;
    const inflX1 = rx1 + r;
    const inflY0 = ry0 - r;
    const inflY1 = ry1 + r;

    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i]!;
      if (c.best === null) {
        continue;
      }
      if (c.dir === 0) {
        if (c.fixed >= inflY0 && c.fixed <= inflY1 && c.end >= inflX0 && c.start <= inflX1) {
          c.dirty = true;
        }
      } else {
        if (c.fixed >= inflX0 && c.fixed <= inflX1 && c.end >= inflY0 && c.start <= inflY1) {
          c.dirty = true;
        }
      }
    }
  }

  return {
    strokes,
    coveredPixels: totalCovered,
    strokeSteps: totalStrokeSteps,
    remaining: uncovered,
  };
}

export function decomposeColorMultiBrush(
  reqMask: Uint8Array,
  allowMask: Uint8Array,
  width: number,
  height: number,
  options: {
    minBrushSize: BrushSize;
    currentBrush: BrushSize | null;
    switchPenaltySteps: number;
    multiBrushEnabled: boolean;
  },
): BrushLayerDecomposition[] {
  const minBrush = options.minBrushSize;
  const maxDim = Math.min(width, height);
  const brushes = options.multiBrushEnabled
    ? ALL_SQUARE_BRUSH_SIZES.filter((b) => b >= minBrush && b <= maxDim)
    : [minBrush];
  const layers: BrushLayerDecomposition[] = [];
  let remaining = reqMask;

  for (const b of brushes) {
    if (b > minBrush) {
      const extracted = extractSquareBrushStrokes(remaining, allowMask, width, height, b, false);
      const threshold = options.currentBrush === b ? 20 : options.switchPenaltySteps;
      const estimatedSmallBrushSteps =
        minBrush === 1 ? extracted.coveredPixels : Math.ceil(extracted.coveredPixels / minBrush);

      if (
        extracted.strokes.length > 0 &&
        estimatedSmallBrushSteps - extracted.strokeSteps > threshold
      ) {
        layers.push({
          brushSize: b,
          strokes: extracted.strokes,
          coveredPixels: extracted.coveredPixels,
        });
        remaining = extracted.remaining;
      }
    } else {
      let remCount = 0;
      for (let i = 0; i < remaining.length; i += 1) {
        remCount += remaining[i]!;
      }
      if (remCount > 0) {
        if (b === 1) {
          layers.push({
            brushSize: 1,
            b1Mask: remaining,
            coveredPixels: remCount,
          });
        } else {
          const extracted = extractSquareBrushStrokes(remaining, allowMask, width, height, b, true);
          if (extracted.strokes.length > 0) {
            layers.push({
              brushSize: b,
              strokes: extracted.strokes,
              coveredPixels: extracted.coveredPixels,
            });
          }
        }
      }
    }
  }

  // Idempotent same-color brush-order flipping: same-color brush layers commute,
  // so executing whichever brush matches currentBrush FIRST eliminates ~45-50%
  // of inter-color brush switches at 0 pixel cost!
  if (layers.length > 1 && options.currentBrush !== null) {
    const matchIndex = layers.findIndex((layer) => layer.brushSize === options.currentBrush);
    if (matchIndex > 0) {
      const [matched] = layers.splice(matchIndex, 1);
      if (matched) {
        layers.unshift(matched);
      }
    }
  }

  return layers;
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

function heldKarpOrderStrokes(
  strokes: readonly DirectedStroke[],
  startPos: CanvasPoint,
  useChebyshev: boolean,
): DirectedStroke[] {
  const n = strokes.length;
  const states = 1 << n;
  const stride = n * 2;
  const dp = new Float64Array(states * stride).fill(Number.POSITIVE_INFINITY);
  const parent = new Int32Array(states * stride).fill(-1);

  for (let i = 0; i < n; i += 1) {
    const s = strokes[i]!;
    const bit = 1 << i;
    // dir = 0: start at (x0,y0), end at (x1,y1)
    dp[bit * stride + i * 2] = pointDistance(startPos.x, startPos.y, s.x0, s.y0, useChebyshev);
    // dir = 1: start at (x1,y1), end at (x0,y0)
    dp[bit * stride + i * 2 + 1] = pointDistance(startPos.x, startPos.y, s.x1, s.y1, useChebyshev);
  }

  for (let mask = 1; mask < states; mask += 1) {
    const base = mask * stride;
    for (let last = 0; last < n; last += 1) {
      if ((mask & (1 << last)) === 0) {
        continue;
      }
      const ls = strokes[last]!;
      for (let lastDir = 0; lastDir < 2; lastDir += 1) {
        const curCost = dp[base + last * 2 + lastDir]!;
        if (!Number.isFinite(curCost)) {
          continue;
        }
        const ex = lastDir === 0 ? ls.x1 : ls.x0;
        const ey = lastDir === 0 ? ls.y1 : ls.y0;

        for (let next = 0; next < n; next += 1) {
          const nextBit = 1 << next;
          if ((mask & nextBit) !== 0) {
            continue;
          }
          const ns = strokes[next]!;
          const nextMask = mask | nextBit;
          const nextBase = nextMask * stride;

          const cost0 = curCost + pointDistance(ex, ey, ns.x0, ns.y0, useChebyshev);
          if (cost0 < dp[nextBase + next * 2]!) {
            dp[nextBase + next * 2] = cost0;
            parent[nextBase + next * 2] = last * 2 + lastDir;
          }

          const cost1 = curCost + pointDistance(ex, ey, ns.x1, ns.y1, useChebyshev);
          if (cost1 < dp[nextBase + next * 2 + 1]!) {
            dp[nextBase + next * 2 + 1] = cost1;
            parent[nextBase + next * 2 + 1] = last * 2 + lastDir;
          }
        }
      }
    }
  }

  const fullMask = states - 1;
  let bestState = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let s = 0; s < stride; s += 1) {
    const c = dp[fullMask * stride + s]!;
    if (c < bestCost) {
      bestCost = c;
      bestState = s;
    }
  }

  const ordered: DirectedStroke[] = new Array(n);
  let mask = fullMask;
  let state = bestState;
  for (let pos = n - 1; pos >= 0; pos -= 1) {
    const idx = state >> 1;
    const dir = state & 1;
    const s = strokes[idx]!;
    ordered[pos] =
      dir === 0
        ? { ...s }
        : { x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0, brushSize: s.brushSize };
    const prev = parent[mask * stride + state]!;
    mask ^= 1 << idx;
    state = prev;
  }

  return ordered;
}

export function orderStrokes2Opt(
  strokes: readonly DirectedStroke[],
  startPos: CanvasPoint,
  useChebyshev = false,
): DirectedStroke[] {
  const n = strokes.length;
  if (n === 0) {
    return [];
  }
  if (n <= HELD_KARP_MAX_STROKES) {
    return heldKarpOrderStrokes(strokes, startPos, useChebyshev);
  }

  const used = new Uint8Array(n);
  const seq: DirectedStroke[] = [];
  let curX = startPos.x;
  let curY = startPos.y;

  for (let k = 0; k < n; k += 1) {
    let bestIndex = -1;
    let bestFlip = false;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < n; i += 1) {
      if (used[i] === 1) {
        continue;
      }
      const s = strokes[i]!;
      const d0 = pointDistance(curX, curY, s.x0, s.y0, useChebyshev);
      if (d0 < bestDist) {
        bestDist = d0;
        bestIndex = i;
        bestFlip = false;
      }
      const d1 = pointDistance(curX, curY, s.x1, s.y1, useChebyshev);
      if (d1 < bestDist) {
        bestDist = d1;
        bestIndex = i;
        bestFlip = true;
      }
    }

    if (bestIndex < 0) {
      break;
    }
    used[bestIndex] = 1;
    const chosen = strokes[bestIndex]!;
    const oriented: DirectedStroke = bestFlip
      ? { x0: chosen.x1, y0: chosen.y1, x1: chosen.x0, y1: chosen.y0, brushSize: chosen.brushSize }
      : { ...chosen };
    seq.push(oriented);
    curX = oriented.x1;
    curY = oriented.y1;
  }

  let improved = true;
  let passes = 0;
  const maxPasses = n > 250 ? 10 : 30;

  while (improved && passes < maxPasses) {
    improved = false;
    passes += 1;

    for (let i = 0; i < seq.length - 1; i += 1) {
      const prevX = i === 0 ? startPos.x : seq[i - 1]!.x1;
      const prevY = i === 0 ? startPos.y : seq[i - 1]!.y1;

      for (let j = i + 1; j < seq.length; j += 1) {
        const nextX = j + 1 < seq.length ? seq[j + 1]!.x0 : null;
        const nextY = j + 1 < seq.length ? seq[j + 1]!.y0 : null;
        const oldCost =
          pointDistance(prevX, prevY, seq[i]!.x0, seq[i]!.y0, useChebyshev) +
          (nextX !== null && nextY !== null
            ? pointDistance(seq[j]!.x1, seq[j]!.y1, nextX, nextY, useChebyshev)
            : 0);
        const newCost =
          pointDistance(prevX, prevY, seq[j]!.x1, seq[j]!.y1, useChebyshev) +
          (nextX !== null && nextY !== null
            ? pointDistance(seq[i]!.x0, seq[i]!.y0, nextX, nextY, useChebyshev)
            : 0);

        if (newCost < oldCost) {
          let left = i;
          let right = j;
          while (left <= right) {
            const tmp = seq[left]!;
            const rhs = seq[right]!;
            seq[left] = { x0: rhs.x1, y0: rhs.y1, x1: rhs.x0, y1: rhs.y0, brushSize: rhs.brushSize };
            if (left !== right) {
              seq[right] = { x0: tmp.x1, y0: tmp.y1, x1: tmp.x0, y1: tmp.y0, brushSize: tmp.brushSize };
            }
            left += 1;
            right -= 1;
          }
          improved = true;
        }
      }
    }

    // Single-stroke endpoint flip pass.
    for (let i = 0; i < seq.length; i += 1) {
      const prevX = i === 0 ? startPos.x : seq[i - 1]!.x1;
      const prevY = i === 0 ? startPos.y : seq[i - 1]!.y1;
      const nextX = i + 1 < seq.length ? seq[i + 1]!.x0 : null;
      const nextY = i + 1 < seq.length ? seq[i + 1]!.y0 : null;
      const s = seq[i]!;
      const oldCost =
        pointDistance(prevX, prevY, s.x0, s.y0, useChebyshev) +
        (nextX !== null && nextY !== null
          ? pointDistance(s.x1, s.y1, nextX, nextY, useChebyshev)
          : 0);
      const newCost =
        pointDistance(prevX, prevY, s.x1, s.y1, useChebyshev) +
        (nextX !== null && nextY !== null
          ? pointDistance(s.x0, s.y0, nextX, nextY, useChebyshev)
          : 0);
      if (newCost < oldCost) {
        seq[i] = { x0: s.x1, y0: s.y1, x1: s.x0, y1: s.y0, brushSize: s.brushSize };
        improved = true;
      }
    }
  }

  return seq;
}

function deltaToPolyDirection(dx: number, dy: number): PolyDirection {
  if (dx > 0 && dy === 0) return "R";
  if (dx < 0 && dy === 0) return "L";
  if (dx === 0 && dy > 0) return "D";
  if (dx === 0 && dy < 0) return "U";
  if (dx > 0 && dy < 0) return "UR";
  if (dx < 0 && dy < 0) return "UL";
  if (dx > 0 && dy > 0) return "DR";
  return "DL";
}

function appendSegmentMerged(segments: PolySegment[], dir: PolyDirection, steps: number): void {
  if (steps <= 0) {
    return;
  }
  const last = segments[segments.length - 1];
  if (last && last.dir === dir) {
    last.steps += steps;
  } else {
    segments.push({ dir, steps });
  }
}

export function emitPolylineSegments(
  commands: DrawCommand[],
  segments: readonly PolySegment[],
  profile: DrawingProfile,
  options: {
    stride?: number;
  } = {},
): void {
  if (segments.length === 0) {
    commands.push(drawCommand(profile.drawButton));
    return;
  }

  // Single axis-aligned segment -> emit compact `L dx dy [stride]`.
  if (segments.length === 1) {
    const only = segments[0]!;
    const delta = POLY_DIRECTION_DELTAS[only.dir];
    if (delta.dx === 0 || delta.dy === 0) {
      const dx = delta.dx * only.steps;
      const dy = delta.dy * only.steps;
      const stride = options.stride ?? 1;
      commands.push(lineCommand(dx, dy, stride));
      return;
    }
  }

  // Split long polylines into wire-valid chunks: <= 32 tokens and <= 512 total steps!
  let chunk: PolySegment[] = [];
  let chunkSteps = 0;

  const flushChunk = () => {
    if (chunk.length === 0) {
      return;
    }
    if (chunk.length === 1) {
      const only = chunk[0]!;
      const delta = POLY_DIRECTION_DELTAS[only.dir];
      if (delta.dx === 0 || delta.dy === 0) {
        commands.push(lineCommand(delta.dx * only.steps, delta.dy * only.steps, 1));
        chunk = [];
        chunkSteps = 0;
        return;
      }
    }
    commands.push(polyCommand(chunk));
    chunk = [];
    chunkSteps = 0;
  };

  for (const seg of segments) {
    let remainingSteps = seg.steps;
    while (remainingSteps > 0) {
      if (chunk.length >= POLY_MAX_TOKENS || chunkSteps >= POLY_MAX_STEPS) {
        flushChunk();
      }
      const room = POLY_MAX_STEPS - chunkSteps;
      const take = Math.min(remainingSteps, room);
      appendSegmentMerged(chunk, seg.dir, take);
      chunkSteps += take;
      remainingSteps -= take;
    }
  }

  flushChunk();
}

export function traceContinuousPolylinesB1(
  reqMask: Uint8Array,
  width: number,
  height: number,
  startPos: CanvasPoint,
  useChebyshev = false,
): PolylineChain[] {
  const rem = new Uint8Array(reqMask);
  const remList: number[] = [];

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      if (rem[rowOffset + x] === 1) {
        remList.push(rowOffset + x);
      }
    }
  }

  let left = remList.length;
  if (left === 0) {
    return [];
  }

  // Candidate A: 4-connected Warnsdorff + straight-continuation continuous-A polyline tracer.
  const tracedChains = runWarnsdorffPolylineTrace(rem, remList, left, width, height, startPos, useChebyshev);

  // Candidate B & C: maximal horizontal / vertical runs ordered via 2-opt (with continuous-A
  // corner chaining!). Fast O(N) check guarantees optimal 1-stroke behavior on 1D strips,
  // clean rectangles, and aligned grids while Warnsdorff wins on curved/thin outlines.
  const hStrokes: DirectedStroke[] = [];
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    let x = 0;
    while (x < width) {
      if (reqMask[rowOffset + x] === 0) {
        x += 1;
        continue;
      }
      const x0 = x;
      while (x < width && reqMask[rowOffset + x] === 1) {
        x += 1;
      }
      hStrokes.push({ x0, y0: y, x1: x - 1, y1: y, brushSize: 1 });
    }
  }

  const vStrokes: DirectedStroke[] = [];
  for (let x = 0; x < width; x += 1) {
    let y = 0;
    while (y < height) {
      if (reqMask[y * width + x] === 0) {
        y += 1;
        continue;
      }
      const y0 = y;
      while (y < height && reqMask[y * width + x] === 1) {
        y += 1;
      }
      vStrokes.push({ x0: x, y0, x1: x, y1: y - 1, brushSize: 1 });
    }
  }

  const bestStrokeCandidate = hStrokes.length <= vStrokes.length ? hStrokes : vStrokes;
  // Only run 2-opt comparison if run count is modest (<= 600 runs -> <5ms).
  if (bestStrokeCandidate.length <= 600) {
    const orderedRuns = orderStrokes2Opt(bestStrokeCandidate, startPos, useChebyshev);
    const runChains = fuseDirectedStrokesToChains(orderedRuns);
    const traceCost = evaluatePolylineChainsCost(tracedChains, startPos, useChebyshev);
    const runCost = evaluatePolylineChainsCost(runChains, startPos, useChebyshev);
    if (
      runCost.totalSteps < traceCost.totalSteps ||
      (runCost.totalSteps === traceCost.totalSteps && runChains.length < tracedChains.length)
    ) {
      return runChains;
    }
  }

  return tracedChains;
}

function fuseDirectedStrokesToChains(orderedStrokes: readonly DirectedStroke[]): PolylineChain[] {
  const chains: PolylineChain[] = [];
  let cur: PolylineChain | null = null;

  for (const s of orderedStrokes) {
    const dx = s.x1 - s.x0;
    const dy = s.y1 - s.y0;
    const strokeSteps = Math.abs(dx) + Math.abs(dy);

    if (cur) {
      const dL1 = Math.abs(s.x0 - cur.endX) + Math.abs(s.y0 - cur.endY);
      if (dL1 === 0 || dL1 === 1) {
        if (dL1 === 1) {
          appendSegmentMerged(cur.segments, deltaToPolyDirection(s.x0 - cur.endX, s.y0 - cur.endY), 1);
          cur.steps += 1;
        }
        if (strokeSteps > 0) {
          appendSegmentMerged(cur.segments, deltaToPolyDirection(dx, dy), strokeSteps);
          cur.steps += strokeSteps;
        }
        cur.endX = s.x1;
        cur.endY = s.y1;
        continue;
      }
      chains.push(cur);
    }

    const segments: PolySegment[] = [];
    if (strokeSteps > 0) {
      segments.push({ dir: deltaToPolyDirection(dx, dy), steps: strokeSteps });
    }
    cur = {
      startX: s.x0,
      startY: s.y0,
      endX: s.x1,
      endY: s.y1,
      segments,
      steps: strokeSteps,
    };
  }

  if (cur) {
    chains.push(cur);
  }
  return chains;
}

function evaluatePolylineChainsCost(
  chains: readonly PolylineChain[],
  startPos: CanvasPoint,
  useChebyshev: boolean,
): { moveSteps: number; paintSteps: number; totalSteps: number } {
  let moveSteps = 0;
  let paintSteps = 0;
  let curX = startPos.x;
  let curY = startPos.y;

  for (const chain of chains) {
    moveSteps += pointDistance(curX, curY, chain.startX, chain.startY, useChebyshev);
    paintSteps += chain.steps + 1;
    curX = chain.endX;
    curY = chain.endY;
  }

  return { moveSteps, paintSteps, totalSteps: moveSteps + paintSteps };
}

function runWarnsdorffPolylineTrace(
  rem: Uint8Array,
  remList: number[],
  initialLeft: number,
  width: number,
  height: number,
  startPos: CanvasPoint,
  useChebyshev: boolean,
): PolylineChain[] {
  let left = initialLeft;

  const dirs: ReadonlyArray<{ dx: number; dy: number; dir: PolyDirection }> = [
    { dx: 1, dy: 0, dir: "R" },
    { dx: -1, dy: 0, dir: "L" },
    { dx: 0, dy: 1, dir: "D" },
    { dx: 0, dy: -1, dir: "U" },
  ];

  const degree = (x: number, y: number): number => {
    let d = 0;
    if (x + 1 < width && rem[y * width + (x + 1)] === 1) d += 1;
    if (x - 1 >= 0 && rem[y * width + (x - 1)] === 1) d += 1;
    if (y + 1 < height && rem[(y + 1) * width + x] === 1) d += 1;
    if (y - 1 >= 0 && rem[(y - 1) * width + x] === 1) d += 1;
    return d;
  };

  const chains: PolylineChain[] = [];
  let curX = startPos.x;
  let curY = startPos.y;
  let compactCounter = 0;

  while (left > 0) {
    // Periodically compact remList when >50% consumed to keep selection fast.
    if (compactCounter > 128 && remList.length > left * 2) {
      let writeIdx = 0;
      for (let i = 0; i < remList.length; i += 1) {
        const idx = remList[i]!;
        if (rem[idx] === 1) {
          remList[writeIdx] = idx;
          writeIdx += 1;
        }
      }
      remList.length = writeIdx;
      compactCounter = 0;
    }

    let bestPos = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let k = 0; k < remList.length; k += 1) {
      const p = remList[k]!;
      if (rem[p] === 0) {
        continue;
      }
      const px = p % width;
      const py = (p / width) | 0;
      const dist = pointDistance(curX, curY, px, py, useChebyshev);
      // Prefer nearby degree <= 1 endpoints so open curves trace end-to-end without splitting.
      const score = dist + (degree(px, py) <= 1 ? 0 : 1.5);
      if (score < bestScore) {
        bestScore = score;
        bestPos = p;
        if (dist === 0) {
          break;
        }
      }
    }

    if (bestPos < 0) {
      break;
    }

    let x = bestPos % width;
    let y = (bestPos / width) | 0;
    const startX = x;
    const startY = y;
    rem[bestPos] = 0;
    left -= 1;
    compactCounter += 1;

    const segments: PolySegment[] = [];
    let steps = 0;
    let lastDirIndex = -1;

    while (true) {
      let bestDirIndex = -1;
      let bestPriority = Number.POSITIVE_INFINITY;

      for (let di = 0; di < 4; di += 1) {
        const d = dirs[di]!;
        const nx = x + d.dx;
        const ny = y + d.dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height || rem[ny * width + nx] === 0) {
          continue;
        }
        const nd = degree(nx, ny);
        // Warnsdorff + straight continuation: collect dead-ends immediately, otherwise
        // prefer continuing straight to keep POLY token count minimal.
        const priority = nd === 0 ? -10 : di === lastDirIndex ? nd - 0.5 : nd;
        if (priority < bestPriority) {
          bestPriority = priority;
          bestDirIndex = di;
        }
      }

      if (bestDirIndex < 0) {
        break;
      }

      const chosen = dirs[bestDirIndex]!;
      x += chosen.dx;
      y += chosen.dy;
      lastDirIndex = bestDirIndex;
      rem[y * width + x] = 0;
      left -= 1;
      compactCounter += 1;
      appendSegmentMerged(segments, chosen.dir, 1);
      steps += 1;
    }

    chains.push({
      startX,
      startY,
      endX: x,
      endY: y,
      segments,
      steps,
    });
    curX = x;
    curY = y;
  }

  return chains;
}

export function emitDirectedStrokesWithChaining(
  commands: DrawCommand[],
  orderedStrokes: readonly DirectedStroke[],
  currentPos: CanvasPoint,
  profile: DrawingProfile,
  moveMode: MoveMode,
  onMoveEmit: (from: CanvasPoint, to: CanvasPoint, mode: MoveMode) => void,
  onStrokeEmit?: (startPos: CanvasPoint, endPos: CanvasPoint, commandIndexBeforePaint: number) => void,
): CanvasPoint {
  let cursor = { ...currentPos };
  let activeSegments: PolySegment[] | null = null;
  let activeBrushSize: BrushSize | null = null;
  let activeStartCommandIndex = -1;
  let activeStartPos: CanvasPoint = { ...currentPos };

  const flushActive = () => {
    if (activeSegments === null) {
      return;
    }
    const stride =
      activeSegments.length === 1 &&
      activeBrushSize !== null &&
      activeBrushSize > 1 &&
      !profile.turbo?.multiBrush &&
      profile.brushShape === "square"
        ? activeBrushSize
        : 1;
    emitPolylineSegments(commands, activeSegments, profile, { stride });
    onStrokeEmit?.(activeStartPos, cursor, activeStartCommandIndex);
    activeSegments = null;
    activeBrushSize = null;
    activeStartCommandIndex = -1;
  };

  for (const stroke of orderedStrokes) {
    const dL1 = Math.abs(stroke.x0 - cursor.x) + Math.abs(stroke.y0 - cursor.y);
    const strokeDx = stroke.x1 - stroke.x0;
    const strokeDy = stroke.y1 - stroke.y0;
    const strokeSteps = Math.abs(strokeDx) + Math.abs(strokeDy);

    if (
      activeSegments !== null &&
      activeBrushSize === stroke.brushSize &&
      (dL1 === 0 || dL1 === 1)
    ) {
      // Continuous-A corner chaining across 1px adjacent valid centers of the same
      // brush and same color! Saves 1 full action (M + standalone A) per turn.
      if (dL1 === 1) {
        const bridgeDir = deltaToPolyDirection(stroke.x0 - cursor.x, stroke.y0 - cursor.y);
        appendSegmentMerged(activeSegments, bridgeDir, 1);
      }
      if (strokeSteps > 0) {
        const segDir = deltaToPolyDirection(strokeDx, strokeDy);
        appendSegmentMerged(activeSegments, segDir, strokeSteps);
      }
      cursor = { x: stroke.x1, y: stroke.y1 };
      continue;
    }

    flushActive();

    if (dL1 > 0) {
      onMoveEmit(cursor, { x: stroke.x0, y: stroke.y0 }, moveMode);
      cursor = { x: stroke.x0, y: stroke.y0 };
    }

    activeStartCommandIndex = commands.length;
    activeStartPos = { x: stroke.x0, y: stroke.y0 };
    activeSegments = [];
    activeBrushSize = stroke.brushSize;
    if (strokeSteps > 0) {
      const segDir = deltaToPolyDirection(strokeDx, strokeDy);
      appendSegmentMerged(activeSegments, segDir, strokeSteps);
    }
    cursor = { x: stroke.x1, y: stroke.y1 };
  }

  flushActive();
  return cursor;
}

export interface RasterizedCanvasResult {
  width: number;
  height: number;
  pixels: Array<string | null>;
  cursorX: number;
  cursorY: number;
  brushSize: BrushSize;
  brushShape: BrushShape;
  activeSlot: number;
  moveSteps: number;
  paintSteps: number;
  fillCount: number;
  outOfBoundsStamps: number;
  hoveredLaggy27Round: boolean;
}

const BRUSH_SIZE_BY_COLUMN: readonly BrushSize[] = [1, 3, 7, 13, 19, 27];
const BRUSH_SHAPE_BY_ROW: readonly BrushShape[] = ["round", "square"];

export function rasterizeCommandsToCanvas(
  commands: readonly DrawCommand[],
  profile: DrawingProfile,
): RasterizedCanvasResult {
  const width = profile.canvasWidth;
  const height = profile.canvasHeight;
  const pixels = new Array<string | null>(width * height).fill(null);

  // Initialize 9 default Switch palette slots.
  const slotHexes = DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.colorHex.toLowerCase());
  const basicSlotRows = DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.row);
  const basicSlotCols = DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.col);
  let activeSlot = profile.startColorIndex >= 0 && profile.startColorIndex < 9 ? profile.startColorIndex : 0;

  let cursorX = profile.startCursor === "center" ? Math.floor(width / 2) : 0;
  let cursorY = profile.startCursor === "center" ? Math.floor(height / 2) : 0;
  let brushSize: BrushSize = 7;
  let brushShape: BrushShape = "round";

  // Track X -> X -> [M dx dy] -> A -> A -> A brush picker state machine!
  // Real Switch hardware remembers the previously selected brush across picker openings
  // after the initial (row=0, col=2) 7px round default.
  const pickerRemembersSelection = profile.turbo?.brushPickerRemembersSelection ?? false;
  let pickerOpenedOnce = false;
  let pickerState: "canvas" | "x1" | "picker" | "a1" | "a2" = "canvas";
  let pickerCol = BRUSH_SELECTOR_COLUMN_BY_SIZE[7];
  let pickerRow = BRUSH_SELECTOR_ROW_BY_SHAPE.round;
  let hoveredLaggy27Round = false;

  let moveSteps = 0;
  let paintSteps = 0;
  let fillCount = 0;
  let outOfBoundsStamps = 0;

  const stampAt = (cx: number, cy: number) => {
    const colorHex = slotHexes[activeSlot] ?? "#000000";
    const r = (brushSize - 1) >> 1;
    for (let dy = -r; dy <= r; dy += 1) {
      const py = cy + dy;
      for (let dx = -r; dx <= r; dx += 1) {
        const px = cx + dx;
        if (px < 0 || py < 0 || px >= width || py >= height) {
          outOfBoundsStamps += 1;
          continue;
        }
        pixels[py * width + px] = colorHex;
      }
    }
  };

  const floodFill4At = (sx: number, sy: number) => {
    if (sx < 0 || sy < 0 || sx >= width || sy >= height) {
      outOfBoundsStamps += 1;
      return;
    }
    const fillHex = slotHexes[activeSlot] ?? "#000000";
    const startIdx = sy * width + sx;
    // Physical Switch blank canvas is white (#ffffff).
    const startVisual = pixels[startIdx] ?? "#ffffff";
    if (startVisual === fillHex) {
      return;
    }

    const queue = new Int32Array(width * height);
    let head = 0;
    let tail = 0;
    pixels[startIdx] = fillHex;
    queue[tail++] = startIdx;

    while (head < tail) {
      const idx = queue[head++]!;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x + 1 < width && (pixels[idx + 1] ?? "#ffffff") === startVisual) {
        pixels[idx + 1] = fillHex;
        queue[tail++] = idx + 1;
      }
      if (x - 1 >= 0 && (pixels[idx - 1] ?? "#ffffff") === startVisual) {
        pixels[idx - 1] = fillHex;
        queue[tail++] = idx - 1;
      }
      if (y + 1 < height && (pixels[idx + width] ?? "#ffffff") === startVisual) {
        pixels[idx + width] = fillHex;
        queue[tail++] = idx + width;
      }
      if (y - 1 >= 0 && (pixels[idx - width] ?? "#ffffff") === startVisual) {
        pixels[idx - width] = fillHex;
        queue[tail++] = idx - width;
      }
    }
  };

  for (const command of commands) {
    switch (command.type) {
      case "press":
        if (command.button === "X") {
          if (pickerState === "canvas") {
            pickerState = "x1";
          } else if (pickerState === "x1") {
            pickerState = "picker";
            if (!pickerRemembersSelection || !pickerOpenedOnce) {
              pickerCol = BRUSH_SELECTOR_COLUMN_BY_SIZE[7];
              pickerRow = BRUSH_SELECTOR_ROW_BY_SHAPE.round;
            }
            pickerOpenedOnce = true;
          }
        } else if (command.button === "A") {
          if (pickerState === "picker") {
            brushSize = BRUSH_SIZE_BY_COLUMN[Math.max(0, Math.min(5, pickerCol))] ?? 7;
            brushShape = BRUSH_SHAPE_BY_ROW[Math.max(0, Math.min(1, pickerRow))] ?? "round";
            pickerState = "a1";
          } else if (pickerState === "a1") {
            pickerState = "a2";
          } else if (pickerState === "a2") {
            pickerState = "canvas";
          }
        }
        break;
      case "move":
        if (pickerState === "picker") {
          // Firmware executes horizontal steps before vertical steps inside `M dx dy`.
          const stepX = command.dx === 0 ? 0 : command.dx > 0 ? 1 : -1;
          for (let i = 0; i < Math.abs(command.dx); i += 1) {
            pickerCol += stepX;
            if (pickerRow === 0 && pickerCol === 5) {
              hoveredLaggy27Round = true;
            }
          }
          const stepY = command.dy === 0 ? 0 : command.dy > 0 ? 1 : -1;
          for (let i = 0; i < Math.abs(command.dy); i += 1) {
            pickerRow += stepY;
            if (pickerRow === 0 && pickerCol === 5) {
              hoveredLaggy27Round = true;
            }
          }
        } else {
          const steps =
            command.mode === "diagonal"
              ? Math.max(Math.abs(command.dx), Math.abs(command.dy))
              : Math.abs(command.dx) + Math.abs(command.dy);
          moveSteps += steps;
          cursorX += command.dx;
          cursorY += command.dy;
        }
        break;
      case "home":
        cursorX = 0;
        cursorY = 0;
        break;
      case "draw":
        stampAt(cursorX, cursorY);
        paintSteps += 1;
        break;
      case "fill":
        floodFill4At(cursorX, cursorY);
        fillCount += 1;
        break;
      case "line": {
        const { steps, usesDiscreteStride, stride } = getLineCommandMetrics(command.dx, command.dy, command.stride);
        const stepX = command.dx === 0 ? 0 : command.dx > 0 ? 1 : -1;
        const stepY = command.dy === 0 ? 0 : command.dy > 0 ? 1 : -1;
        stampAt(cursorX, cursorY);
        paintSteps += 1;
        for (let s = 0; s < steps; s += 1) {
          cursorX += stepX;
          cursorY += stepY;
          if (usesDiscreteStride && (s + 1) % stride !== 0) continue;
          stampAt(cursorX, cursorY);
          paintSteps += 1;
        }
        break;
      }
      case "poly": {
        stampAt(cursorX, cursorY);
        paintSteps += 1;
        for (const seg of command.segments) {
          const delta = POLY_DIRECTION_DELTAS[seg.dir];
          for (let s = 0; s < seg.steps; s += 1) {
            cursorX += delta.dx;
            cursorY += delta.dy;
            stampAt(cursorX, cursorY);
            paintSteps += 1;
          }
        }
        break;
      }
      case "basicPaletteReset":
        for (let i = 0; i < DEFAULT_PALETTE_SLOT_CELLS.length; i += 1) {
          basicSlotRows[i] = DEFAULT_PALETTE_SLOT_CELLS[i]!.row;
          basicSlotCols[i] = DEFAULT_PALETTE_SLOT_CELLS[i]!.col;
        }
        break;
      case "basicPaletteConfig": {
        const slot = Math.max(0, Math.min(8, command.slot));
        const row = Math.max(0, Math.min(6, command.row));
        const col = Math.max(0, Math.min(11, command.col));
        basicSlotRows[slot] = row;
        basicSlotCols[slot] = col;
        slotHexes[slot] = (OFFICIAL_COLOR_GRID[row]?.[col] ?? "#000000").toLowerCase();
        // Matches controller.cpp:431-435: A in basic picker immediately applies slot & returns to canvas.
        activeSlot = slot;
        break;
      }
      case "paletteConfig": {
        const slot = Math.max(0, Math.min(8, command.slot));
        slotHexes[slot] = command.colorHex.toLowerCase();
        // Matches controller.cpp:365-367: B, A, B applies slot & returns to canvas.
        activeSlot = slot;
        break;
      }
      case "color":
        activeSlot = Math.max(0, Math.min(8, command.index));
        break;
      default:
        break;
    }
  }

  return {
    width,
    height,
    pixels,
    cursorX,
    cursorY,
    brushSize,
    brushShape,
    activeSlot,
    moveSteps,
    paintSteps,
    fillCount,
    outOfBoundsStamps,
    hoveredLaggy27Round,
  };
}

export function resolveMoveMode(profile: DrawingProfile): MoveMode {
  if (profile.turbo?.continuousHoldMove) {
    return "hold";
  }
  if (profile.turbo?.diagonalMove) {
    return "diagonal";
  }
  return "discrete";
}
