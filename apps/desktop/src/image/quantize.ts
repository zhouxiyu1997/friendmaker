import * as iq from "image-q";

import type { ColorMode, Pixel, PixelMap, RgbColor } from "../types.js";
import {
  compositeOnWhite,
  luminance,
  parseHexColor,
  rgbToHex,
} from "../utils/colors.js";
import { rgbToOklab, type OklabColor } from "./oklab.js";

const TRANSPARENCY_ALPHA_THRESHOLD = 16;

interface PaletteEntry {
  colorHex: string;
  colorIndex: number;
  rgb: RgbColor;
  lab: OklabColor;
}

function isTransparentAlpha(alpha: number): boolean {
  return alpha <= TRANSPARENCY_ALPHA_THRESHOLD;
}

function buildMonoPixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    monoThreshold: number;
    palette: string[];
  },
): PixelMap {
  const monoPalette = options.palette.slice(0, 2);
  const pixelMap: PixelMap = [];

  for (let y = 0; y < image.height; y += 1) {
    const row: Pixel[] = [];

    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * image.channels;
      const r = image.data[offset] ?? 0;
      const g = image.data[offset + 1] ?? 0;
      const b = image.data[offset + 2] ?? 0;
      const a = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

      if (isTransparentAlpha(a)) {
        row.push({
          x,
          y,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const rgb = compositeOnWhite(r, g, b, a);
      const colorIndex = luminance(rgb) < options.monoThreshold ? 0 : Math.min(1, monoPalette.length - 1);

      row.push({
        x,
        y,
        colorIndex,
        colorHex: monoPalette[colorIndex] ?? monoPalette[0] ?? "#000000",
        alpha: 255,
      });
    }

    pixelMap.push(row);
  }

  return pixelMap;
}

function buildPalettePixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    palette: string[];
  },
): PixelMap {
  const totalPixels = image.width * image.height;
  // Collect only opaque pixels (composited onto white) so transparent regions
  // never steal palette slots during Wu quantization.
  const opaqueRgba = new Uint8Array(totalPixels * 4);
  const opaqueIndices = new Int32Array(totalPixels);
  let opaqueCount = 0;

  for (let pixelIdx = 0; pixelIdx < totalPixels; pixelIdx += 1) {
    const offset = pixelIdx * image.channels;
    const a = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

    if (isTransparentAlpha(a)) {
      continue;
    }

    const r = image.data[offset] ?? 0;
    const g = image.data[offset + 1] ?? 0;
    const b = image.data[offset + 2] ?? 0;
    const rgb = a < 255 ? compositeOnWhite(r, g, b, a) : { r, g, b };
    const outOffset = opaqueCount * 4;
    opaqueRgba[outOffset] = rgb.r;
    opaqueRgba[outOffset + 1] = rgb.g;
    opaqueRgba[outOffset + 2] = rgb.b;
    opaqueRgba[outOffset + 3] = 255;
    opaqueIndices[opaqueCount] = pixelIdx;
    opaqueCount += 1;
  }

  if (opaqueCount === 0) {
    return Array.from({ length: image.height }, (_, y) =>
      Array.from({ length: image.width }, (_, x): Pixel => ({
        x,
        y,
        colorIndex: -1,
        colorHex: "#ffffff",
        alpha: 0,
      })),
    );
  }

  const opaqueSlice = opaqueRgba.subarray(0, opaqueCount * 4);
  const maxColors = Math.max(2, options.palette.length);

  // Fast lossless path: if the opaque image already has <= maxColors unique RGB
  // colors, preserve them directly without WuQuant box-splitting artifacts (~60x faster!).
  const uniqueRgb = new Map<number, RgbColor>();
  for (let i = 0; i < opaqueCount; i += 1) {
    const o = i * 4;
    const r = opaqueSlice[o]!;
    const g = opaqueSlice[o + 1]!;
    const b = opaqueSlice[o + 2]!;
    const key = (r << 16) | (g << 8) | b;
    if (!uniqueRgb.has(key)) {
      uniqueRgb.set(key, { r, g, b });
      if (uniqueRgb.size > maxColors) {
        break;
      }
    }
  }

  const paletteEntries: PaletteEntry[] = [];
  if (uniqueRgb.size <= maxColors) {
    for (const rgb of uniqueRgb.values()) {
      paletteEntries.push({
        colorIndex: paletteEntries.length,
        colorHex: rgbToHex(rgb),
        rgb,
        lab: rgbToOklab(rgb),
      });
    }
  } else {
    const source = iq.utils.PointContainer.fromUint8Array(opaqueSlice, opaqueCount, 1);
    const palette = iq.buildPaletteSync([source], {
      colors: maxColors,
      paletteQuantization: "wuquant",
      colorDistanceFormula: "euclidean-bt709",
    });
    const palettePoints = palette.getPointContainer().getPointArray();
    const seenHexes = new Set<string>();

    for (const point of palettePoints) {
      const rgb: RgbColor = { r: point.r, g: point.g, b: point.b };
      const colorHex = rgbToHex(rgb);
      if (seenHexes.has(colorHex)) {
        continue;
      }
      seenHexes.add(colorHex);
      paletteEntries.push({
        colorIndex: paletteEntries.length,
        colorHex,
        rgb,
        lab: rgbToOklab(rgb),
      });
    }
  }

  const mappedIndexByPixel = new Int32Array(totalPixels).fill(-1);
  const mappedEntries = mapRgbaArrayToEntriesOklab(opaqueSlice, opaqueCount, paletteEntries);
  for (let i = 0; i < opaqueCount; i += 1) {
    mappedIndexByPixel[opaqueIndices[i]!] = mappedEntries[i]!;
  }

  const pixelMap: PixelMap = [];
  for (let y = 0; y < image.height; y += 1) {
    const row: Pixel[] = [];
    for (let x = 0; x < image.width; x += 1) {
      const entryIdx = mappedIndexByPixel[y * image.width + x] ?? -1;
      if (entryIdx < 0) {
        row.push({
          x,
          y,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const entry = paletteEntries[entryIdx] ?? paletteEntries[0];
      row.push({
        x,
        y,
        colorIndex: entry?.colorIndex ?? 0,
        colorHex: entry?.colorHex ?? "#000000",
        alpha: 255,
      });
    }
    pixelMap.push(row);
  }

  return pixelMap;
}

function mapRgbaArrayToEntriesOklab(
  rgba: Uint8Array,
  count: number,
  paletteEntries: readonly PaletteEntry[],
): Int32Array {
  const entryCount = paletteEntries.length;
  const labL = new Float64Array(entryCount);
  const labA = new Float64Array(entryCount);
  const labB = new Float64Array(entryCount);

  for (let i = 0; i < entryCount; i += 1) {
    const lab = paletteEntries[i]!.lab;
    labL[i] = lab.L;
    labA[i] = lab.a;
    labB[i] = lab.b;
  }

  const cache = new Map<number, number>();
  const out = new Int32Array(count);

  for (let i = 0; i < count; i += 1) {
    const offset = i * 4;
    const r = rgba[offset] ?? 0;
    const g = rgba[offset + 1] ?? 0;
    const b = rgba[offset + 2] ?? 0;
    const key = (r << 16) | (g << 8) | b;
    const cached = cache.get(key);

    if (cached !== undefined) {
      out[i] = cached;
      continue;
    }

    const lab = rgbToOklab({ r, g, b });
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let j = 0; j < entryCount; j += 1) {
      const dL = lab.L - labL[j]!;
      const da = lab.a - labA[j]!;
      const db = lab.b - labB[j]!;
      const dist = dL * dL + da * da + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = j;
      }
    }

    cache.set(key, bestIdx);
    out[i] = bestIdx;
  }

  return out;
}

function buildFixedPalettePixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  paletteEntries: readonly PaletteEntry[],
): PixelMap {
  const entryCount = paletteEntries.length;
  const labL = new Float64Array(entryCount);
  const labA = new Float64Array(entryCount);
  const labB = new Float64Array(entryCount);

  for (let i = 0; i < entryCount; i += 1) {
    const lab = paletteEntries[i]!.lab;
    labL[i] = lab.L;
    labA[i] = lab.a;
    labB[i] = lab.b;
  }

  // Exact 24-bit RGB -> nearest Oklab palette entry memoization table.
  const exactCache = new Map<number, PaletteEntry>();
  const pixelMap: PixelMap = [];

  for (let y = 0; y < image.height; y += 1) {
    const row: Pixel[] = [];

    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * image.channels;
      const r = image.data[offset] ?? 0;
      const g = image.data[offset + 1] ?? 0;
      const b = image.data[offset + 2] ?? 0;
      const a = image.channels >= 4 ? (image.data[offset + 3] ?? 255) : 255;

      if (isTransparentAlpha(a)) {
        row.push({
          x,
          y,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const rgb = a < 255 ? compositeOnWhite(r, g, b, a) : { r, g, b };
      const key = (rgb.r << 16) | (rgb.g << 8) | rgb.b;
      let nearestColor = exactCache.get(key);

      if (!nearestColor) {
        const lab = rgbToOklab(rgb);
        let bestIdx = 0;
        let bestDist = Number.POSITIVE_INFINITY;

        for (let j = 0; j < entryCount; j += 1) {
          const dL = lab.L - labL[j]!;
          const da = lab.a - labA[j]!;
          const db = lab.b - labB[j]!;
          const dist = dL * dL + da * da + db * db;

          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = j;
          }
        }

        nearestColor = paletteEntries[bestIdx] ?? paletteEntries[0];
        if (nearestColor) {
          exactCache.set(key, nearestColor);
        }
      }

      row.push({
        x,
        y,
        colorIndex: nearestColor?.colorIndex ?? 0,
        colorHex: nearestColor?.colorHex ?? "#000000",
        alpha: 255,
      });
    }

    pixelMap.push(row);
  }

  return pixelMap;
}

function buildOfficialPalettePixelMap(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    palette: string[];
    colorCount: number;
  },
): PixelMap {
  const officialPaletteEntries: PaletteEntry[] = options.palette.map((colorHex, colorIndex) => {
    const rgb = parseHexColor(colorHex);
    return {
      colorHex,
      colorIndex,
      rgb,
      lab: rgbToOklab(rgb),
    };
  });

  return buildFixedPalettePixelMap(image, officialPaletteEntries);
}

export function quantizePixels(
  image: {
    width: number;
    height: number;
    channels: number;
    data: Buffer;
  },
  options: {
    colorMode: ColorMode;
    colorCount: number;
    monoThreshold: number;
    palette: string[];
  },
): PixelMap {
  if (options.colorMode === "mono") {
    return buildMonoPixelMap(image, options);
  }

  if (options.colorMode === "official") {
    return buildOfficialPalettePixelMap(image, options);
  }

  return buildPalettePixelMap(image, options);
}
