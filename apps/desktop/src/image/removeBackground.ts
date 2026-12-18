import type { RawImageData, RgbColor } from "../types.js";
import { colorDistanceSquared, luminance } from "../utils/colors.js";

const TRANSPARENCY_ALPHA_THRESHOLD = 16;
const EDGE_BUCKET_SIZE = 16;
const MAX_BACKGROUND_SWATCHES = 3;
const MIN_EDGE_SAMPLE_COUNT = 8;
const MIN_EDGE_SAMPLE_RATIO = 0.08;
const COLOR_MATCH_THRESHOLD = 3_600;

function shouldKeepAsBackgroundCandidate(color: RgbColor, ratio: number): boolean {
  const brightness = luminance(color);

  if (brightness >= 150) {
    return true;
  }

  return ratio >= 0.3;
}

function detectBackgroundSwatches(image: RawImageData): RgbColor[] {
  const { width, height, channels, data } = image;
  if (width === 0 || height === 0) {
    return [];
  }

  const buckets = new Map<
    number,
    {
      count: number;
      rSum: number;
      gSum: number;
      bSum: number;
    }
  >();
  let opaqueEdgeCount = 0;

  const sampleEdge = (x: number, y: number) => {
    const offset = (y * width + x) * channels;
    const alpha = channels >= 4 ? (data[offset + 3] ?? 255) : 255;
    if (alpha <= TRANSPARENCY_ALPHA_THRESHOLD) {
      return;
    }

    opaqueEdgeCount += 1;
    const r = data[offset] ?? 0;
    const g = data[offset + 1] ?? 0;
    const b = data[offset + 2] ?? 0;
    const key =
      ((Math.floor(r / EDGE_BUCKET_SIZE) & 0xff) << 16) |
      ((Math.floor(g / EDGE_BUCKET_SIZE) & 0xff) << 8) |
      (Math.floor(b / EDGE_BUCKET_SIZE) & 0xff);
    const entry = buckets.get(key);

    if (entry) {
      entry.count += 1;
      entry.rSum += r;
      entry.gSum += g;
      entry.bSum += b;
    } else {
      buckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b });
    }
  };

  for (let x = 0; x < width; x += 1) {
    sampleEdge(x, 0);
    if (height > 1) {
      sampleEdge(x, height - 1);
    }
  }

  for (let y = 1; y < height - 1; y += 1) {
    sampleEdge(0, y);
    if (width > 1) {
      sampleEdge(width - 1, y);
    }
  }

  if (opaqueEdgeCount === 0) {
    return [];
  }

  return Array.from(buckets.values())
    .sort((left, right) => right.count - left.count)
    .filter((entry) => {
      const ratio = entry.count / opaqueEdgeCount;
      return (
        entry.count >= MIN_EDGE_SAMPLE_COUNT &&
        ratio >= MIN_EDGE_SAMPLE_RATIO &&
        shouldKeepAsBackgroundCandidate(
          {
            r: Math.round(entry.rSum / entry.count),
            g: Math.round(entry.gSum / entry.count),
            b: Math.round(entry.bSum / entry.count),
          },
          ratio,
        )
      );
    })
    .slice(0, MAX_BACKGROUND_SWATCHES)
    .map((entry) => ({
      r: Math.round(entry.rSum / entry.count),
      g: Math.round(entry.gSum / entry.count),
      b: Math.round(entry.bSum / entry.count),
    }));
}

function isBackgroundPixel(
  r: number,
  g: number,
  b: number,
  swatches: readonly RgbColor[],
): boolean {
  for (let i = 0; i < swatches.length; i += 1) {
    const swatch = swatches[i]!;
    if (colorDistanceSquared({ r, g, b }, swatch) <= COLOR_MATCH_THRESHOLD) {
      return true;
    }
  }
  return false;
}

export function autoRemoveBackground(image: RawImageData): RawImageData {
  const swatches = detectBackgroundSwatches(image);

  if (swatches.length === 0 || image.width === 0 || image.height === 0) {
    return image;
  }

  const { width, height, channels } = image;
  const totalPixels = width * height;
  const data = Buffer.from(image.data);
  const visited = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let head = 0;
  let tail = 0;

  const tryQueue = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) {
      return;
    }

    const index = y * width + x;

    if (visited[index] === 1) {
      return;
    }

    visited[index] = 1;
    const offset = index * channels;
    const alpha = channels >= 4 ? (data[offset + 3] ?? 255) : 255;

    if (
      alpha <= TRANSPARENCY_ALPHA_THRESHOLD ||
      isBackgroundPixel(data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, swatches)
    ) {
      queue[tail] = index;
      tail += 1;
    }
  };

  for (let x = 0; x < width; x += 1) {
    tryQueue(x, 0);
    if (height > 1) {
      tryQueue(x, height - 1);
    }
  }

  for (let y = 1; y < height - 1; y += 1) {
    tryQueue(0, y);
    if (width > 1) {
      tryQueue(width - 1, y);
    }
  }

  while (head < tail) {
    const index = queue[head]!;
    head += 1;

    if (channels >= 4) {
      data[index * channels + 3] = 0;
    }

    const x = index % width;
    const y = (index / width) | 0;

    if (x + 1 < width) tryQueue(x + 1, y);
    if (x - 1 >= 0) tryQueue(x - 1, y);
    if (y + 1 < height) tryQueue(x, y + 1);
    if (y - 1 >= 0) tryQueue(x, y - 1);
  }

  return {
    width,
    height,
    channels,
    data,
  };
}
