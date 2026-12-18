import sharp from "sharp";

import type { RawImageData, ResizeMode } from "../types.js";
import { loadImage, type ImageSource } from "./loadImage.js";

function isRawImageData(input: ImageSource | RawImageData): input is RawImageData {
  return (
    typeof input === "object" &&
    input !== null &&
    !Buffer.isBuffer(input) &&
    "width" in input &&
    "height" in input &&
    "channels" in input &&
    "data" in input
  );
}

export async function resizeImage(
  imageSource: ImageSource | RawImageData,
  options: {
    width: number;
    height: number;
    resizeMode: ResizeMode;
    scalePercent?: number;
    offsetXPercent?: number;
    offsetYPercent?: number;
  },
): Promise<RawImageData> {
  const fit = options.resizeMode === "cover" ? "outside" : "inside";
  const scalePercent = normalizeScalePercent(options.scalePercent);
  const offsetXPercent = normalizeOffsetPercent(options.offsetXPercent);
  const offsetYPercent = normalizeOffsetPercent(options.offsetYPercent);
  const scaledWidth = Math.max(1, Math.round((options.width * scalePercent) / 100));
  const scaledHeight = Math.max(1, Math.round((options.height * scalePercent) / 100));

  // Single sharp pipeline: decode (or wrap raw buffer directly) + nearest resize.
  const baseSharp = isRawImageData(imageSource)
    ? sharp(imageSource.data, {
        raw: {
          width: imageSource.width,
          height: imageSource.height,
          channels: imageSource.channels as 1 | 2 | 3 | 4,
        },
      }).ensureAlpha()
    : loadImage(imageSource);

  const { data: resizedBuffer, info: resizedInfo } = await baseSharp
    .resize(scaledWidth, scaledHeight, {
      fit,
      kernel: sharp.kernel.nearest,
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const visibleWidth = Math.min(options.width, resizedInfo.width);
  const visibleHeight = Math.min(options.height, resizedInfo.height);
  const cropLeft = resolveOffsetStart(
    offsetXPercent,
    Math.max(0, resizedInfo.width - visibleWidth),
  );
  const cropTop = resolveOffsetStart(
    offsetYPercent,
    Math.max(0, resizedInfo.height - visibleHeight),
  );
  const placementLeft = resolveOffsetStart(
    offsetXPercent,
    Math.max(0, options.width - visibleWidth),
  );
  const placementTop = resolveOffsetStart(
    offsetYPercent,
    Math.max(0, options.height - visibleHeight),
  );

  // Fast path: resized image already matches target dimensions with zero offset.
  if (
    resizedInfo.channels === 4 &&
    resizedInfo.width === options.width &&
    resizedInfo.height === options.height &&
    cropLeft === 0 &&
    cropTop === 0 &&
    placementLeft === 0 &&
    placementTop === 0
  ) {
    return {
      width: options.width,
      height: options.height,
      channels: 4,
      data: resizedBuffer,
    };
  }

  // Zero-reencode crop + transparent canvas composite via direct row copies.
  const output = Buffer.alloc(options.width * options.height * 4);
  const srcChannels = resizedInfo.channels;
  const srcRowBytes = resizedInfo.width * srcChannels;
  const dstRowBytes = options.width * 4;

  if (srcChannels === 4) {
    const copyBytes = visibleWidth * 4;
    for (let y = 0; y < visibleHeight; y += 1) {
      const srcStart = (cropTop + y) * srcRowBytes + cropLeft * 4;
      const dstStart = (placementTop + y) * dstRowBytes + placementLeft * 4;
      resizedBuffer.copy(output, dstStart, srcStart, srcStart + copyBytes);
    }
  } else {
    for (let y = 0; y < visibleHeight; y += 1) {
      for (let x = 0; x < visibleWidth; x += 1) {
        const srcOffset = (cropTop + y) * srcRowBytes + (cropLeft + x) * srcChannels;
        const dstOffset = (placementTop + y) * dstRowBytes + (placementLeft + x) * 4;
        output[dstOffset] = resizedBuffer[srcOffset] ?? 0;
        output[dstOffset + 1] = resizedBuffer[srcOffset + 1] ?? 0;
        output[dstOffset + 2] = resizedBuffer[srcOffset + 2] ?? 0;
        output[dstOffset + 3] = srcChannels >= 4 ? (resizedBuffer[srcOffset + 3] ?? 255) : 255;
      }
    }
  }

  return {
    width: options.width,
    height: options.height,
    channels: 4,
    data: output,
  };
}

function normalizeScalePercent(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return 100;
  }

  return Math.max(25, Math.min(200, Math.round(value ?? 100)));
}

function normalizeOffsetPercent(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(-100, Math.min(100, Math.round(value ?? 0)));
}

function resolveOffsetStart(offsetPercent: number, availableSpace: number): number {
  if (availableSpace <= 0) {
    return 0;
  }

  const ratio = (offsetPercent + 100) / 200;
  return Math.round(availableSpace * ratio);
}
