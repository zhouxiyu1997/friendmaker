import type { PolyDirection, PolySegment } from "../types.js";

export interface LineCommandMetrics {
  steps: number;
  stride: number;
  hopCount: number;
  actionCount: number;
  drawCount: number;
  usesDiscreteStride: boolean;
}

export interface PolyCommandMetrics {
  steps: number;
  dx: number;
  dy: number;
  actionCount: number;
  drawCount: number;
  tokenCount: number;
}

export const POLY_MAX_TOKENS = 32;
export const POLY_MAX_STEPS = 512;

export const POLY_DIRECTION_DELTAS: Record<PolyDirection, { dx: number; dy: number }> = {
  U: { dx: 0, dy: -1 },
  D: { dx: 0, dy: 1 },
  L: { dx: -1, dy: 0 },
  R: { dx: 1, dy: 0 },
  UR: { dx: 1, dy: -1 },
  UL: { dx: -1, dy: -1 },
  DR: { dx: 1, dy: 1 },
  DL: { dx: -1, dy: 1 },
};

const POLY_TOKEN_RE = /^(UR|UL|DR|DL|U|D|L|R)([1-9]\d*)$/u;

export function getLineCommandMetrics(
  dx: number,
  dy: number,
  stride = 1,
): LineCommandMetrics {
  const steps = Math.abs(dx) + Math.abs(dy);
  const normalizedStride =
    Number.isFinite(stride) && stride > 0 ? Math.max(1, Math.trunc(stride)) : 1;

  // Firmware v2 executes all square-brush stride lines with continuous held-A
  // stepping: initial A press + `steps` cycles of (A|dir) + (A), then release.
  // This eliminates the old +hopCount standalone-A penalty while keeping logical
  // tile drawCount accurate for stride-aligned lines.
  if (normalizedStride > 1 && steps > 0 && steps % normalizedStride === 0) {
    const hopCount = steps / normalizedStride;

    return {
      steps,
      stride: normalizedStride,
      hopCount,
      actionCount: steps + 1,
      drawCount: 1 + hopCount,
      usesDiscreteStride: false,
    };
  }

  return {
    steps,
    stride: normalizedStride,
    hopCount: steps,
    actionCount: steps + 1,
    drawCount: steps + 1,
    usesDiscreteStride: false,
  };
}

export function parsePolyCommand(line: string): PolySegment[] | null {
  const trimmed = line.trim();

  if (!trimmed.startsWith("POLY ")) {
    return null;
  }

  const tokens = trimmed.slice(5).trim().split(/\s+/u).filter((token) => token.length > 0);

  if (tokens.length === 0 || tokens.length > POLY_MAX_TOKENS) {
    return null;
  }

  const segments: PolySegment[] = [];
  let totalSteps = 0;

  for (const token of tokens) {
    const match = POLY_TOKEN_RE.exec(token);

    if (!match?.[1] || !match[2]) {
      return null;
    }

    const dir = match[1] as PolyDirection;
    const steps = Number.parseInt(match[2], 10);

    if (!Number.isSafeInteger(steps) || steps <= 0) {
      return null;
    }

    totalSteps += steps;

    if (totalSteps > POLY_MAX_STEPS) {
      return null;
    }

    segments.push({ dir, steps });
  }

  return segments;
}

export function getPolyCommandMetrics(segments: PolySegment[]): PolyCommandMetrics {
  let steps = 0;
  let dx = 0;
  let dy = 0;

  for (const segment of segments) {
    const delta = POLY_DIRECTION_DELTAS[segment.dir];
    const count = Math.max(0, Math.trunc(segment.steps));
    steps += count;
    dx += delta.dx * count;
    dy += delta.dy * count;
  }

  return {
    steps,
    dx,
    dy,
    actionCount: steps + 1,
    drawCount: steps + 1,
    tokenCount: segments.length,
  };
}
