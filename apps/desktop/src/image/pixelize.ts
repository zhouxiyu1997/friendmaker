import type { DrawingMask, DrawingProfile, PixelMap, PixelizationResult, RawImageData, RgbColor } from "../types.js";
import { createBrushGrid } from "../brushGrid.js";
import { parseHexColor } from "../utils/colors.js";
import { loadImage, type ImageSource } from "./loadImage.js";
import {
  applyDrawingMask,
  createDrawingMaskCoverageMap,
  isDrawingMaskCellEnabled,
  type DrawingMaskCoverageMap,
} from "./drawingMask.js";
import { oklabDistanceSquared, rgbToOklab, type OklabColor } from "./oklab.js";
import { autoRemoveBackground } from "./removeBackground.js";
import { resizeImage } from "./resizeImage.js";
import { quantizePixels } from "./quantize.js";

interface PixelColorUsage {
  colorIndex: number;
  colorHex: string;
  rgb: RgbColor;
  lab: OklabColor;
  count: number;
}

async function readRawImage(imageSource: ImageSource): Promise<RawImageData> {
  const { data, info } = await loadImage(imageSource)
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    width: info.width,
    height: info.height,
    channels: info.channels,
    data,
  };
}

function collapsePixelMapForBrush(
  pixelMap: PixelizationResult["pixelMap"],
  profile: DrawingProfile,
  drawingMaskCoverageMap: DrawingMaskCoverageMap | null,
): PixelizationResult["pixelMap"] {
  const grid = createBrushGrid(profile);
  const collapsed: PixelizationResult["pixelMap"] = [];

  for (let logicalY = 0; logicalY < grid.gridHeight; logicalY += 1) {
    const row = [];
    const originY = grid.originY + logicalY * grid.brushSize;

    for (let logicalX = 0; logicalX < grid.gridWidth; logicalX += 1) {
      if (!isDrawingMaskCellEnabled(drawingMaskCoverageMap, { x: logicalX, y: logicalY })) {
        row.push({
          x: logicalX,
          y: logicalY,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      const originX = grid.originX + logicalX * grid.brushSize;
      const colorCounts = new Map<
        number,
        {
          count: number;
          colorHex: string;
        }
      >();

      let fallbackPixel:
        | {
            colorIndex: number;
            colorHex: string;
          }
        | null = null;

      for (let dy = 0; dy < grid.brushSize; dy += 1) {
        const y = originY + dy;

        if (y >= pixelMap.length) {
          break;
        }

        const sourceRow = pixelMap[y];

        if (!sourceRow) {
          continue;
        }

        for (let dx = 0; dx < grid.brushSize; dx += 1) {
          const x = originX + dx;

          if (x >= sourceRow.length) {
            break;
          }

          const pixel = sourceRow[x];

          if (!pixel || pixel.alpha <= 0 || pixel.colorIndex < 0) {
            continue;
          }

          if (!fallbackPixel) {
            fallbackPixel = {
              colorIndex: pixel.colorIndex,
              colorHex: pixel.colorHex,
            };
          }

          const existing = colorCounts.get(pixel.colorIndex);

          if (existing) {
            existing.count += 1;
          } else {
            colorCounts.set(pixel.colorIndex, {
              count: 1,
              colorHex: pixel.colorHex,
            });
          }
        }
      }

      if (colorCounts.size === 0) {
        row.push({
          x: logicalX,
          y: logicalY,
          colorIndex: -1,
          colorHex: "#ffffff",
          alpha: 0,
        });
        continue;
      }

      let selectedColorIndex = fallbackPixel?.colorIndex ?? 0;
      let selectedColorHex = fallbackPixel?.colorHex ?? "#000000";
      let selectedCount = -1;

      for (const [colorIndex, info] of colorCounts.entries()) {
        if (info.count > selectedCount) {
          selectedColorIndex = colorIndex;
          selectedColorHex = info.colorHex;
          selectedCount = info.count;
        }
      }

      row.push({
        x: logicalX,
        y: logicalY,
        colorIndex: selectedColorIndex,
        colorHex: selectedColorHex,
        alpha: 255,
      });
    }

    collapsed.push(row);
  }

  return collapsed;
}

function findNearestPixelColorUsage(
  lab: OklabColor,
  usages: readonly PixelColorUsage[],
): PixelColorUsage | undefined {
  let nearestUsage = usages[0];
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (const usage of usages) {
    const distance = oklabDistanceSquared(lab, usage.lab);

    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestUsage = usage;
    }
  }

  return nearestUsage;
}

function selectPerceptualSubset(
  allUsages: readonly PixelColorUsage[],
  colorCount: number,
): PixelColorUsage[] {
  // Deterministic perceptual error-minimizing subset selection (weighted farthest-point
  // in Oklab): starts with the dominant color, then greedily adds the color whose
  // inclusion reduces weighted perceptual error `sqrt(count) * minDistSq(u, selected)`
  // the most. This preserves small high-contrast accents (eyes, outlines, highlights)
  // while merging near-duplicate background shades.
  const sorted = [...allUsages].sort(
    (left, right) => right.count - left.count || left.colorIndex - right.colorIndex,
  );
  const first = sorted[0];
  if (!first) {
    return [];
  }

  const selected: PixelColorUsage[] = [first];
  const chosen = new Uint8Array(sorted.length);
  chosen[0] = 1;
  const minDistSq = new Float64Array(sorted.length);

  for (let i = 1; i < sorted.length; i += 1) {
    minDistSq[i] = oklabDistanceSquared(sorted[i]!.lab, first.lab);
  }

  while (selected.length < colorCount && selected.length < sorted.length) {
    let bestIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < sorted.length; i += 1) {
      if (chosen[i] === 1) {
        continue;
      }

      const usage = sorted[i]!;
      const score = Math.sqrt(usage.count) * (minDistSq[i] ?? 0);
      if (
        score > bestScore ||
        (score === bestScore &&
          bestIdx >= 0 &&
          usage.colorIndex < sorted[bestIdx]!.colorIndex)
      ) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) {
      break;
    }

    const picked = sorted[bestIdx]!;
    chosen[bestIdx] = 1;
    selected.push(picked);

    for (let i = 0; i < sorted.length; i += 1) {
      if (chosen[i] === 1) {
        continue;
      }
      const distSq = oklabDistanceSquared(sorted[i]!.lab, picked.lab);
      if (distSq < (minDistSq[i] ?? Number.POSITIVE_INFINITY)) {
        minDistSq[i] = distSq;
      }
    }
  }

  return selected;
}

function limitPixelMapColors(pixelMap: PixelMap, colorCount: number): PixelMap {
  if (colorCount <= 0) {
    return pixelMap;
  }

  const colorUsageByIndex = new Map<number, PixelColorUsage>();

  for (const row of pixelMap) {
    for (const pixel of row) {
      if (pixel.alpha <= 0 || pixel.colorIndex < 0) {
        continue;
      }

      const existing = colorUsageByIndex.get(pixel.colorIndex);

      if (existing) {
        existing.count += 1;
        continue;
      }

      const rgb = parseHexColor(pixel.colorHex);
      colorUsageByIndex.set(pixel.colorIndex, {
        colorIndex: pixel.colorIndex,
        colorHex: pixel.colorHex,
        rgb,
        lab: rgbToOklab(rgb),
        count: 1,
      });
    }
  }

  if (colorUsageByIndex.size <= colorCount) {
    return pixelMap;
  }

  const selectedUsages = selectPerceptualSubset(Array.from(colorUsageByIndex.values()), colorCount);
  const selectedUsageIndexes = new Set(selectedUsages.map((usage) => usage.colorIndex));
  const remapByColorIndex = new Map<number, PixelColorUsage>();

  for (const [colorIndex, usage] of colorUsageByIndex.entries()) {
    if (selectedUsageIndexes.has(colorIndex)) {
      continue;
    }
    const nearest = findNearestPixelColorUsage(usage.lab, selectedUsages);
    if (nearest) {
      remapByColorIndex.set(colorIndex, nearest);
    }
  }

  return pixelMap.map((row) =>
    row.map((pixel) => {
      if (pixel.alpha <= 0 || pixel.colorIndex < 0 || selectedUsageIndexes.has(pixel.colorIndex)) {
        return pixel;
      }

      const nearestUsage = remapByColorIndex.get(pixel.colorIndex);
      if (!nearestUsage) {
        return pixel;
      }

      return {
        ...pixel,
        colorIndex: nearestUsage.colorIndex,
        colorHex: nearestUsage.colorHex,
      };
    }),
  );
}

export async function pixelizeImage(
  imageSource: ImageSource,
  profile: DrawingProfile,
  options?: {
    imageScalePercent?: number;
    imageOffsetXPercent?: number;
    imageOffsetYPercent?: number;
    removeBackground?: boolean;
    drawingMask?: DrawingMask | null;
  },
): Promise<PixelizationResult> {
  const grid = createBrushGrid(profile);
  const resizeOptions = {
    width: profile.canvasWidth,
    height: profile.canvasHeight,
    resizeMode: profile.resizeMode,
    ...(options?.imageScalePercent !== undefined
      ? { scalePercent: options.imageScalePercent }
      : {}),
    ...(options?.imageOffsetXPercent !== undefined
      ? { offsetXPercent: options.imageOffsetXPercent }
      : {}),
    ...(options?.imageOffsetYPercent !== undefined
      ? { offsetYPercent: options.imageOffsetYPercent }
      : {}),
  };
  // Pass RawImageData directly to resizeImage after background removal — zero PNG re-encode!
  const resizeSource: ImageSource | RawImageData =
    options?.removeBackground === true
      ? autoRemoveBackground(await readRawImage(imageSource))
      : imageSource;
  const resizedImage = await resizeImage(resizeSource, resizeOptions);
  const maskedImage = applyDrawingMask(resizedImage, options?.drawingMask ?? null);
  const drawingMaskCoverageMap = createDrawingMaskCoverageMap(options?.drawingMask ?? null, grid);

  const fullPixelMap = quantizePixels(maskedImage, {
    colorMode: profile.colorMode,
    colorCount: profile.colorCount,
    monoThreshold: profile.monoThreshold,
    palette: profile.palette,
  });
  const collapsedPixelMap = collapsePixelMapForBrush(fullPixelMap, profile, drawingMaskCoverageMap);
  const pixelMap =
    profile.colorMode === "mono"
      ? collapsedPixelMap
      : limitPixelMapColors(collapsedPixelMap, profile.colorCount);

  const usedColorIndexes = Array.from(
    new Set(
      pixelMap.flatMap((row) =>
        row.filter((pixel) => pixel.alpha > 0 && pixel.colorIndex >= 0).map((pixel) => pixel.colorIndex),
      ),
    ),
  ).sort((a, b) => a - b);

  return {
    pixelMap,
    usedColorIndexes,
  };
}
