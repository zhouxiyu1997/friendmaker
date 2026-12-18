import assert from "node:assert/strict";
import test from "node:test";

import sharp from "sharp";

import { generateDrawPlan } from "../src/app/generateDrawPlan.js";
import { createCommandLevelResumePlan } from "../src/app/recovery.js";
import { DEFAULT_OFFICIAL_PALETTE, DEFAULT_PALETTE, DEFAULT_PROFILE, DEFAULT_TURBO_OPTIONS } from "../src/config/defaultProfile.js";
import { loadProfile } from "../src/config/loadProfile.js";
import { OFFICIAL_COLOR_GRID } from "../src/config/officialPalette.js";
import { pixelizeImage } from "../src/image/pixelize.js";
import { autoRemoveBackground } from "../src/image/removeBackground.js";
import {
  expandPixelMapToCanvas,
  rasterizeCommandsToCanvas,
} from "../src/path/multiBrush.js";
import { estimateRuntimeMs, generateScanlinePlan } from "../src/path/scanline.js";
import {
  lineCommand,
  moveCommand,
  polyCommand,
  timingCommand,
  type DrawCommand,
} from "../src/protocol/commands.js";
import {
  getLineCommandMetrics,
  getPolyCommandMetrics,
  parsePolyCommand,
  POLY_MAX_STEPS,
  POLY_MAX_TOKENS,
} from "../src/protocol/lineMetrics.js";
import { serializeCommand, serializeCommands } from "../src/protocol/serializer.js";
import { parseTimingCommand } from "../src/protocol/timing.js";
import type { DrawingMask, DrawingProfile, Pixel, PixelMap, RawImageData } from "../src/types.js";

function makeTurboProfile(overrides: Partial<DrawingProfile> = {}): DrawingProfile {
  return {
    ...DEFAULT_PROFILE,
    turbo: { ...DEFAULT_TURBO_OPTIONS },
    ...overrides,
  };
}

function makeLegacyProfile(overrides: Partial<DrawingProfile> = {}): DrawingProfile {
  const { turbo: _ignored, ...rest } = DEFAULT_PROFILE;
  return {
    ...rest,
    buttonPressDuration: 65,
    inputDelay: 45,
    ...overrides,
  };
}

async function makeRealisticSpritePng(size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x / size) * 2 - 1;
      const ny = (y / size) * 2 - 1;
      const r = Math.hypot(nx, ny);
      let c: [number, number, number, number] = [255, 255, 255, 255];
      if (r < 0.75) c = [245, 208, 103, 255];
      if (r >= 0.7 && r < 0.75) c = [0, 0, 0, 255];
      if (Math.hypot(nx + 0.25, ny + 0.15) < 0.1 || Math.hypot(nx - 0.25, ny + 0.15) < 0.1) {
        c = [0, 0, 0, 255];
      }
      if (Math.hypot(nx + 0.27, ny + 0.18) < 0.03 || Math.hypot(nx - 0.23, ny + 0.18) < 0.03) {
        c = [255, 255, 255, 255];
      }
      if (Math.hypot(nx + 0.42, ny - 0.02) < 0.11 || Math.hypot(nx - 0.42, ny - 0.02) < 0.11) {
        c = [244, 162, 120, 255];
      }
      const mr = Math.hypot(nx, ny - 0.15);
      if (ny > 0.15 && mr > 0.22 && mr < 0.28) c = [212, 39, 0, 255];
      if (ny < -0.45 && Math.abs(nx) < 0.55) c = [46, 123, 78, 255];
      if (ny < -0.55 && Math.abs(nx) < 0.35) c = [0, 74, 192, 255];
      const o = (y * size + x) * 4;
      buf[o] = c[0];
      buf[o + 1] = c[1];
      buf[o + 2] = c[2];
      buf[o + 3] = c[3];
    }
  }
  return sharp(buf, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

async function makeGradientPhotoPng(size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const o = (y * size + x) * 4;
      const band = Math.floor((y / size) * 4);
      const wave = Math.sin(x * 0.08) * 30;
      buf[o] = Math.max(0, Math.min(255, Math.round((x / size) * 255)));
      buf[o + 1] = Math.max(0, Math.min(255, Math.round((y / size) * 200 + wave)));
      buf[o + 2] = Math.max(0, Math.min(255, Math.round(band * 60 + 30)));
      buf[o + 3] = 255;
    }
  }
  return sharp(buf, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

function assertPixelExactPlan(
  pixelMap: PixelMap,
  commands: readonly DrawCommand[],
  profile: DrawingProfile,
  options: { skipWhiteBackground?: boolean } = {},
): void {
  const target = expandPixelMapToCanvas(pixelMap, profile, {
    skipWhiteBackground:
      options.skipWhiteBackground ??
      (Boolean(profile.turbo?.skipWhiteBackground) && profile.colorMode !== "mono"),
  });
  const raster = rasterizeCommandsToCanvas(commands, profile);

  assert.equal(raster.outOfBoundsStamps, 0, "expected zero out-of-bounds brush stamps");

  let mismatches = 0;
  for (let i = 0; i < target.colorGrid.length; i += 1) {
    const colorIndex = target.colorGrid[i]!;
    const expectedHex =
      colorIndex < 0
        ? null
        : profile.colorMode === "mono"
          ? "#000000"
          : (target.hexByColorIndex.get(colorIndex)?.toLowerCase() ?? null);
    const actualHex = raster.pixels[i] ?? null;

    if (expectedHex !== actualHex) {
      mismatches += 1;
    }
  }

  assert.equal(mismatches, 0, `expected 0 mismatched pixels on ${profile.canvasWidth}x${profile.canvasHeight} canvas`);

  // Verify every emitted POLY command respects wire contract (#10 Section 2).
  for (const cmd of commands) {
    if (cmd.type !== "poly") {
      continue;
    }
    const serialized = serializeCommand(cmd);
    const parsed = parsePolyCommand(serialized);
    assert.ok(parsed, `invalid POLY serialization: ${serialized}`);
    assert.ok(parsed.length >= 1 && parsed.length <= POLY_MAX_TOKENS);
    const metrics = getPolyCommandMetrics(parsed);
    assert.ok(metrics.steps > 0 && metrics.steps <= POLY_MAX_STEPS);
  }
}

test("pixel-exact multi-brush cover on demo.svg across 32x32, 128x128, and 256x256 (b=1 & b=3)", async () => {
  const configs: Array<{ label: string; profile: DrawingProfile; minSpeedup: number }> = [
    {
      label: "32x32 mono",
      profile: await loadProfile("./profiles/switch-mono-32.json"),
      minSpeedup: 3,
    },
    {
      label: "128x128 mono",
      profile: await loadProfile("./profiles/switch-mono-128.json"),
      minSpeedup: 15,
    },
    {
      label: "256x256 b=3 mono",
      profile: await loadProfile("./profiles/switch-mono-256.json"),
      minSpeedup: 15,
    },
    {
      label: "256x256 b=1 mono",
      profile: makeTurboProfile({ canvasWidth: 256, canvasHeight: 256, brushSize: 1, colorMode: "mono" }),
      minSpeedup: 35,
    },
  ];

  for (const { label, profile, minSpeedup } of configs) {
    const { pixelMap } = await pixelizeImage("./examples/demo.svg", profile);
    const turboPlan = generateScanlinePlan(pixelMap, profile);
    assertPixelExactPlan(pixelMap, turboPlan.commands, profile);

    const legacyProfile = makeLegacyProfile({
      canvasWidth: profile.canvasWidth,
      canvasHeight: profile.canvasHeight,
      brushSize: profile.brushSize,
      colorMode: profile.colorMode,
      resizeMode: profile.resizeMode,
      buttonPressDuration: 100,
      inputDelay: 100,
    });
    const legacyPlan = generateScanlinePlan(pixelMap, legacyProfile);
    const legacyMs = estimateRuntimeMs(legacyPlan.commands, legacyProfile);
    const turboMs = estimateRuntimeMs(turboPlan.commands, profile);
    const speedup = legacyMs / turboMs;

    assert.ok(
      speedup >= minSpeedup,
      `${label}: expected speedup >= ${minSpeedup}x, got ${speedup.toFixed(1)}x (legacy=${(legacyMs / 1000).toFixed(1)}s, turbo=${(turboMs / 1000).toFixed(1)}s)`,
    );
  }
});

test("pixel-exact Painter's Algorithm multi-brush cover on 256x256 multi-color sprite & photo (official + palette)", async () => {
  const spritePng = await makeRealisticSpritePng(256);
  const photoPng = await makeGradientPhotoPng(256);

  // 1. 256x256 b=1 official-32 sprite
  const spriteOfficial = makeTurboProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });
  const spritePixelized = await pixelizeImage(spritePng, spriteOfficial);
  const spritePlan = generateScanlinePlan(spritePixelized.pixelMap, spriteOfficial);
  assertPixelExactPlan(spritePixelized.pixelMap, spritePlan.commands, spriteOfficial);
  assert.ok(spritePlan.plannerStats.brushesUsed.length >= 2, "expected multiple square brushes to be used");
  assert.ok(spritePlan.plannerStats.skippedWhitePixels > 20_000, "expected white background to be skipped");

  // Compare against legacy 110ms b=1 official baseline: should achieve > 30x speedup!
  const legacySpriteProfile = makeLegacyProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });
  const legacySpritePlan = generateScanlinePlan(spritePixelized.pixelMap, legacySpriteProfile);
  const legacySpriteMs = estimateRuntimeMs(legacySpritePlan.commands, legacySpriteProfile);
  const turboSpriteMs = estimateRuntimeMs(spritePlan.commands, spriteOfficial);
  assert.ok(
    legacySpriteMs / turboSpriteMs > 30,
    `expected >30x speedup on 256x256 official sprite, got ${(legacySpriteMs / turboSpriteMs).toFixed(1)}x`,
  );

  // 2. 256x256 b=3 official-32 sprite (superpixel exactness!)
  const spriteB3 = makeTurboProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 3,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });
  const spriteB3Pix = await pixelizeImage(spritePng, spriteB3);
  const spriteB3Plan = generateScanlinePlan(spriteB3Pix.pixelMap, spriteB3);
  assertPixelExactPlan(spriteB3Pix.pixelMap, spriteB3Plan.commands, spriteB3);

  // 3. 256x256 b=1 official-32 photo (high entropy)
  const photoOfficial = makeTurboProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });
  const photoPix = await pixelizeImage(photoPng, photoOfficial);
  const photoPlan = generateScanlinePlan(photoPix.pixelMap, photoOfficial);
  assertPixelExactPlan(photoPix.pixelMap, photoPlan.commands, photoOfficial);
});

test("fast palette eliminates redundant C commands, reuses preloaded default slots, and routes official matches to BC", () => {
  // Official mode using 2 preloaded default slots (#000000 slot 0, #d42700 slot 3) + 2 non-default official slots
  const blackIdx = 6 * 12 + 0; // default slot 0
  const redIdx = 3 * 12 + 9; // default slot 3
  const customOfficialA = 1 * 12 + 3; // #c8e9fd (not default)
  const customOfficialB = 2 * 12 + 4; // #92bdba (not default)

  const pixels: Pixel[][] = Array.from({ length: 16 }, (_, y) =>
    Array.from({ length: 16 }, (_, x): Pixel => {
      if (y < 8 && x < 8) {
        return { x, y, colorIndex: blackIdx, colorHex: OFFICIAL_COLOR_GRID[6][0], alpha: 255 };
      }
      if (y < 8 && x >= 8) {
        return { x, y, colorIndex: redIdx, colorHex: OFFICIAL_COLOR_GRID[3][9], alpha: 255 };
      }
      if (y >= 8 && x < 8) {
        return { x, y, colorIndex: customOfficialA, colorHex: OFFICIAL_COLOR_GRID[1][3], alpha: 255 };
      }
      return { x, y, colorIndex: customOfficialB, colorHex: OFFICIAL_COLOR_GRID[2][4], alpha: 255 };
    }),
  );

  const profile = makeTurboProfile({
    canvasWidth: 16,
    canvasHeight: 16,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });
  const plan = generateScanlinePlan(pixels, profile);
  const serialized = serializeCommands(plan.commands);

  assertPixelExactPlan(pixels, plan.commands, profile);

  // Non-default official colors use BC 8 directly with ZERO redundant `C 8`!
  const bcCommands = serialized.filter((cmd) => cmd.startsWith("BC 8 "));
  assert.equal(bcCommands.length, 2, "expected exactly 2 BC 8 commands for the 2 non-default colors");
  assert.equal(serialized.includes("C 8"), false, "expected zero redundant C 8 after BC 8");
  assert.equal(serialized.includes("W 500"), false, "expected zero redundant W 500 waits in fastPalette");
  // Default slot 0 (#000000) is active on entry -> no C 0 needed when drawn first!
  assert.equal(serialized.includes("C 0"), false, "expected zero C 0 when default slot 0 is drawn first");
  // Default slot 3 (#d42700) uses C 3 instead of reconfiguring via BC!
  assert.equal(serialized.includes("C 3"), true, "expected C 3 to reuse preloaded default red slot");
});

test("opaque white on transparency and custom colors one RGB step apart retain their coverage and color", () => {
  const profile = makeTurboProfile({ canvasWidth: 32, canvasHeight: 32, brushSize: 1, colorMode: "palette" });
  const pixels: PixelMap = [[
    { x: 0, y: 0, alpha: 0, colorIndex: -1, colorHex: "#ffffff" },
    { x: 1, y: 0, alpha: 255, colorIndex: 0, colorHex: "#ffffff" },
    { x: 2, y: 0, alpha: 255, colorIndex: 1, colorHex: "#d42700" },
    { x: 3, y: 0, alpha: 255, colorIndex: 2, colorHex: "#d52700" },
  ]];
  const plan = generateScanlinePlan(pixels, profile);
  assert.equal(plan.plannerStats.skippedWhitePixels, 0);
  assert.ok(plan.commands.some((c) => c.type === "paletteConfig" && c.colorHex === "#d52700"));
  const raster = rasterizeCommandsToCanvas(plan.commands, profile);
  assert.deepEqual(raster.pixels.slice(0, 4), [null, "#ffffff", "#d42700", "#d52700"]);
});

test("skipWhiteBackground is disabled automatically when a drawingMask template is active", async () => {
  const whiteSquare = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 255 } },
  })
    .png()
    .toBuffer();
  const profile = makeTurboProfile({
    canvasWidth: 16,
    canvasHeight: 16,
    brushSize: 1,
    colorMode: "official",
    colorCount: 8,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });

  const withoutMask = await generateDrawPlan(whiteSquare, profile, 1);
  assert.ok((withoutMask.plannerStats?.skippedWhitePixels ?? 0) > 0);

  const maskAlpha = new Uint8Array(16 * 16).fill(255);
  const drawingMask: DrawingMask = { id: "test-shirt", width: 16, height: 16, alpha: maskAlpha };
  const withMask = await generateDrawPlan(whiteSquare, profile, 1, { drawingMask });
  assert.equal(withMask.plannerStats?.skippedWhitePixels, 0);
  assert.ok((withMask.plannerStats?.totalPaintSteps ?? 0) > 0);
});

test("command-level checkpoint recovery resumes mid-draw with zero lost or mismatched pixels", async () => {
  const spritePng = await makeRealisticSpritePng(64);
  const profile = makeTurboProfile({
    canvasWidth: 64,
    canvasHeight: 64,
    brushSize: 1,
    colorMode: "mono",
    turbo: { ...DEFAULT_TURBO_OPTIONS, multiBrush: true },
  });
  const { pixelMap } = await pixelizeImage(spritePng, profile);
  const plan = generateScanlinePlan(pixelMap, profile);
  const serialized = serializeCommands(plan.commands);

  assert.ok(plan.checkpoints.length >= 4, "expected multiple command-level checkpoints");

  // Simulate interruption at ~70% of commands
  const interruptAt = Math.floor(serialized.length * 0.7);
  const recovery = createCommandLevelResumePlan({
    commands: serialized,
    resumePlan: plan.resumePlan,
    completedCommands: interruptAt,
    checkpoints: plan.checkpoints,
  });

  assert.ok(recovery.resumedCheckpoint, "expected command-level checkpoint to be selected");
  assert.ok(
    recovery.resumedFromCompletedCommands > plan.resumePlan.segments[0]!.bodyStartCommandIndex,
    "expected recovery to skip already-completed strokes instead of restarting from segment start",
  );
  assert.ok(
    recovery.commands.length < serialized.length,
    "expected command-level recovery tail to be shorter than full redraw",
  );

  // Parse serialized recovery commands back to verify full composite pixel-exactness:
  // Part 1: original commands [0 .. resumedFromCompletedCommands)
  // Part 2: recovery commands (starting fresh from canvas center!)
  const part1Commands = plan.commands.slice(0, recovery.resumedFromCompletedCommands);
  const part1Raster = rasterizeCommandsToCanvas(part1Commands, profile);
  const tailOriginalCommands = plan.commands.slice(recovery.resumedFromCompletedCommands);
  const cp = recovery.resumedCheckpoint!;
  const centerX = Math.floor(profile.canvasWidth / 2);
  const centerY = Math.floor(profile.canvasHeight / 2);
  const part2Commands: DrawCommand[] = [
    ...plan.commands.slice(0, 1), // CFG INPUT
    ...serializePrefixToCommands(cp.brushSize, cp.cursorX - centerX, cp.cursorY - centerY),
    ...tailOriginalCommands,
  ];
  const part2Raster = rasterizeCommandsToCanvas(part2Commands, profile);

  // Merge part1 canvas then overlay part2 canvas (exact physical Switch behavior on resume!)
  const target = expandPixelMapToCanvas(pixelMap, profile);
  let mismatches = 0;
  for (let i = 0; i < target.colorGrid.length; i += 1) {
    const expected = target.colorGrid[i]! < 0 ? null : "#000000";
    const actual = part2Raster.pixels[i] ?? part1Raster.pixels[i] ?? null;
    if (expected !== actual) {
      mismatches += 1;
    }
  }
  assert.equal(mismatches, 0, "expected 0 mismatched pixels after mid-draw command-level recovery");
});

function serializePrefixToCommands(brushSize: DrawingProfile["brushSize"], dx: number, dy: number): DrawCommand[] {
  const colBySize: Record<DrawingProfile["brushSize"], number> = { 1: 0, 3: 1, 7: 2, 13: 3, 19: 4, 27: 5 };
  const cmds: DrawCommand[] = [
    { type: "press", button: "X" },
    { type: "press", button: "X" },
  ];
  const bdx = colBySize[brushSize] - 2;
  const bdy = 1; // square
  cmds.push(moveCommand(bdx, bdy));
  cmds.push({ type: "press", button: "A" });
  cmds.push({ type: "press", button: "A" });
  cmds.push({ type: "press", button: "A" });
  if (dx !== 0 || dy !== 0) {
    cmds.push(moveCommand(dx, dy));
  }
  return cmds;
}

test("protocol v2 command serialization, explicit stride and continuous line metrics, diagonal/hold moves, and T timing", () => {
  assert.equal(getLineCommandMetrics(6, 0).actionCount, 7);
  const m3 = getLineCommandMetrics(6, 0, 3);
  assert.equal(m3.steps, 6);
  assert.equal(m3.actionCount, 9);
  assert.equal(m3.drawCount, 3);
  assert.equal(m3.usesDiscreteStride, true);

  // POLY serialization and parsing
  const poly = polyCommand([
    { dir: "R", steps: 10 },
    { dir: "D", steps: 1 },
    { dir: "L", steps: 10 },
  ]);
  const wire = serializeCommand(poly);
  assert.equal(wire, "POLY R10 D1 L10");
  const parsed = parsePolyCommand(wire);
  assert.deepEqual(parsed, [
    { dir: "R", steps: 10 },
    { dir: "D", steps: 1 },
    { dir: "L", steps: 10 },
  ]);
  const polyMetrics = getPolyCommandMetrics(parsed!);
  assert.equal(polyMetrics.steps, 21);
  assert.equal(polyMetrics.dx, 0);
  assert.equal(polyMetrics.dy, 1);
  assert.equal(polyMetrics.actionCount, 22);

  // Move modes D / H
  assert.equal(serializeCommand(moveCommand(12, -8, "diagonal")), "M 12 -8 D");
  assert.equal(serializeCommand(moveCommand(40, 0, "hold")), "M 40 0 H");
  assert.equal(serializeCommand(moveCommand(4, 2, "discrete")), "M 4 2");

  // Timing command T
  const tCmd = timingCommand(24, 21, 40, 45);
  assert.equal(serializeCommand(tCmd), "T 24 21 40 45");
  const parsedT = parseTimingCommand("T 24 21 40 45");
  assert.deepEqual(parsedT, {
    buttonPressMs: 24,
    inputDelayMs: 21,
    homeMs: 1800,
    menuPressMs: 40,
    menuInputDelayMs: 45,
  });

  // Diagonal move saves steps over discrete Manhattan move in runtime estimate
  const prof = makeTurboProfile({ buttonPressDuration: 24, inputDelay: 21 });
  const discreteMs = estimateRuntimeMs([moveCommand(20, 20, "discrete")], prof);
  const diagMs = estimateRuntimeMs([moveCommand(20, 20, "diagonal")], prof);
  assert.equal(discreteMs, 40 * 45);
  assert.equal(diagMs, 20 * 45);

  // Each of the two extra stamps costs one press/delay cycle.
  assert.equal(
    estimateRuntimeMs([lineCommand(6, 0, 3)], prof),
    estimateRuntimeMs([lineCommand(6, 0, 1)], prof) + 2 * 45,
  );
});

test("wuquant excludes transparent pixels and Oklab subset selection preserves small high-contrast accents", async () => {
  // 32x32 image: 90% transparent + 3 distinct opaque squares (red, green, blue)
  const buf = Buffer.alloc(32 * 32 * 4, 0);
  const fillBox = (x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) => {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) {
        const o = (y * 32 + x) * 4;
        buf[o] = r;
        buf[o + 1] = g;
        buf[o + 2] = b;
        buf[o + 3] = 255;
      }
    }
  };
  fillBox(2, 2, 4, 4, 220, 20, 20);
  fillBox(10, 10, 4, 4, 20, 200, 40);
  fillBox(20, 20, 4, 4, 20, 60, 230);
  const png = await sharp(buf, { raw: { width: 32, height: 32, channels: 4 } }).png().toBuffer();

  const paletteProfile = makeTurboProfile({
    canvasWidth: 32,
    canvasHeight: 32,
    brushSize: 1,
    colorMode: "palette",
    colorCount: 3,
    palette: DEFAULT_PALETTE.slice(0, 3),
  });
  const quantized = await pixelizeImage(png, paletteProfile);
  // All 3 opaque colors must be preserved (transparent pixels must NOT steal a slot!).
  assert.equal(quantized.usedColorIndexes.length, 3);

  // Perceptual subset selection: 92% sky in 10 slightly different light-blue shades + tiny bright red heart (4px) + black dot (4px).
  // Limiting to 4 colors MUST retain red and black instead of keeping 4 redundant light-blue shades!
  const skyBuf = Buffer.alloc(32 * 32 * 4, 255);
  for (let y = 0; y < 32; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      const o = (y * 32 + x) * 4;
      const shade = (y % 6) * 6;
      skyBuf[o] = 200 + shade;
      skyBuf[o + 1] = 225 + Math.floor(shade / 2);
      skyBuf[o + 2] = 250;
      skyBuf[o + 3] = 255;
    }
  }
  // Tiny bright red accent (2x2) and black accent (2x2)
  for (let y = 14; y < 16; y += 1) {
    for (let x = 14; x < 16; x += 1) {
      const o = (y * 32 + x) * 4;
      skyBuf[o] = 254;
      skyBuf[o + 1] = 37;
      skyBuf[o + 2] = 0;
    }
    for (let x = 18; x < 20; x += 1) {
      const o = (y * 32 + x) * 4;
      skyBuf[o] = 0;
      skyBuf[o + 1] = 0;
      skyBuf[o + 2] = 0;
    }
  }
  const skyPng = await sharp(skyBuf, { raw: { width: 32, height: 32, channels: 4 } }).png().toBuffer();
  const officialLimited = makeTurboProfile({
    canvasWidth: 32,
    canvasHeight: 32,
    brushSize: 1,
    colorMode: "official",
    colorCount: 4,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
  });
  const limited = await pixelizeImage(skyPng, officialLimited);
  const redHex = limited.pixelMap[14]?.[14]?.colorHex.toLowerCase();
  const blackHex = limited.pixelMap[14]?.[18]?.colorHex.toLowerCase();
  assert.equal(redHex, "#fe2500", "expected Oklab subset selection to preserve small bright red accent");
  assert.equal(blackHex, "#000000", "expected Oklab subset selection to preserve small black accent");

  // Zero-alloc Int32Array BFS background removal still removes connected edge background cleanly.
  const rawBg: RawImageData = { width: 8, height: 8, channels: 4, data: Buffer.alloc(8 * 8 * 4, 255) };
  rawBg.data[(4 * 8 + 4) * 4] = 0;
  rawBg.data[(4 * 8 + 4) * 4 + 1] = 0;
  rawBg.data[(4 * 8 + 4) * 4 + 2] = 0;
  const cut = autoRemoveBackground(rawBg);
  assert.equal(cut.data[3], 0);
  assert.equal(cut.data[(4 * 8 + 4) * 4 + 3], 255);
});
