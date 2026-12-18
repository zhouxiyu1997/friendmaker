import type { RgbColor } from "../types.js";

export interface OklabColor {
  L: number;
  a: number;
  b: number;
}

export interface OklabPaletteEntry {
  colorIndex: number;
  colorHex: string;
  rgb: RgbColor;
  lab: OklabColor;
}

// Precomputed sRGB [0..255] -> linear RGB LUT for fast Oklab conversion.
const SRGB_TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i += 1) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function rgbToOklab(rgb: RgbColor): OklabColor {
  const r = SRGB_TO_LINEAR[rgb.r & 0xff] ?? 0;
  const g = SRGB_TO_LINEAR[rgb.g & 0xff] ?? 0;
  const b = SRGB_TO_LINEAR[rgb.b & 0xff] ?? 0;

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  return {
    L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  };
}

export function oklabDistanceSquared(left: OklabColor, right: OklabColor): number {
  const dL = left.L - right.L;
  const da = left.a - right.a;
  const db = left.b - right.b;
  return dL * dL + da * da + db * db;
}

export function rgbOklabDistanceSquared(left: RgbColor, right: RgbColor): number {
  return oklabDistanceSquared(rgbToOklab(left), rgbToOklab(right));
}

export function findNearestOklabEntry<T extends { lab: OklabColor }>(
  lab: OklabColor,
  entries: readonly T[],
): { entry: T | undefined; distanceSquared: number } {
  let nearest: T | undefined = entries[0];
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const dist = oklabDistanceSquared(lab, entry.lab);

    if (dist < bestDist) {
      bestDist = dist;
      nearest = entry;
    }
  }

  return { entry: nearest, distanceSquared: bestDist };
}

// 15-bit (5-5-5) RGB -> nearest palette entry index LUT (32,768 entries)
// cached by palette signature for ~1-2ms 256x256 perceptual quantization.
const lutCache = new Map<string, Uint16Array>();

export function getOrBuildOklabPaletteLut(entries: readonly OklabPaletteEntry[]): Uint16Array {
  const cacheKey = entries.map((e) => `${e.colorIndex}:${e.colorHex}`).join(",");
  const cached = lutCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const lut = new Uint16Array(32_768);
  const entryCount = entries.length;
  const labL = new Float64Array(entryCount);
  const labA = new Float64Array(entryCount);
  const labB = new Float64Array(entryCount);

  for (let i = 0; i < entryCount; i += 1) {
    const lab = entries[i]!.lab;
    labL[i] = lab.L;
    labA[i] = lab.a;
    labB[i] = lab.b;
  }

  for (let r5 = 0; r5 < 32; r5 += 1) {
    const r = (r5 << 3) | (r5 >> 2);
    for (let g5 = 0; g5 < 32; g5 += 1) {
      const g = (g5 << 3) | (g5 >> 2);
      const rgBase = (r5 << 10) | (g5 << 5);
      for (let b5 = 0; b5 < 32; b5 += 1) {
        const b = (b5 << 3) | (b5 >> 2);
        const lab = rgbToOklab({ r, g, b });
        let bestIdx = 0;
        let bestDist = Number.POSITIVE_INFINITY;

        for (let i = 0; i < entryCount; i += 1) {
          const dL = lab.L - labL[i]!;
          const da = lab.a - labA[i]!;
          const db = lab.b - labB[i]!;
          const dist = dL * dL + da * da + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }

        lut[rgBase | b5] = bestIdx;
      }
    }
  }

  if (lutCache.size > 16) {
    const firstKey = lutCache.keys().next().value;
    if (firstKey !== undefined) {
      lutCache.delete(firstKey);
    }
  }
  lutCache.set(cacheKey, lut);
  return lut;
}

export function lookupOklabPaletteLut(lut: Uint16Array, rgb: RgbColor): number {
  const key = ((rgb.r >> 3) << 10) | ((rgb.g >> 3) << 5) | (rgb.b >> 3);
  return lut[key] ?? 0;
}
