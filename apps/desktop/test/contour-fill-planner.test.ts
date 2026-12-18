import assert from "node:assert/strict";
import test from "node:test";

import sharp from "sharp";

import { generateDrawPlan } from "../src/app/generateDrawPlan.js";
import {
  buildRecoveryExecutionPlan,
  createCommandLevelResumePlan,
} from "../src/app/recovery.js";
import { buildBrushSwitchCommands } from "../src/brushBehavior.js";
import {
  DEFAULT_OFFICIAL_PALETTE,
  DEFAULT_PROFILE,
  DEFAULT_TURBO_OPTIONS,
} from "../src/config/defaultProfile.js";
import { loadProfile } from "../src/config/loadProfile.js";
import {
  DEFAULT_PALETTE_SLOT_CELLS,
  OFFICIAL_COLOR_GRID,
} from "../src/config/officialPalette.js";
import { poleOfInaccessibility } from "../src/path/contourFill.js";
import { pixelizeImage } from "../src/image/pixelize.js";
import {
  expandPixelMapToCanvas,
  rasterizeCommandsToCanvas,
} from "../src/path/multiBrush.js";
import { estimateRuntimeMs, generateScanlinePlan } from "../src/path/scanline.js";
import {
  basicPaletteConfigCommand,
  basicPaletteResetCommand,
  colorCommand,
  drawCommand,
  endCommand,
  fillCommand,
  homeCommand,
  inputConfigCommand,
  lineCommand,
  moveCommand,
  paletteConfigCommand,
  polyCommand,
  pressButtonCommand,
  waitCommand,
  type DrawCommand,
} from "../src/protocol/commands.js";
import { parsePolyCommand, POLY_DIRECTION_DELTAS } from "../src/protocol/lineMetrics.js";
import { serializeCommand, serializeCommands } from "../src/protocol/serializer.js";
import {
  DEFAULT_FILL_TIMING,
  estimateFillCommandDurationMs,
  parseFillCommand,
  parseInputConfigCommand,
} from "../src/protocol/timing.js";
import type {
  BrushShape,
  BrushSize,
  DrawingMask,
  DrawingProfile,
  PixelMap,
} from "../src/types.js";

function makeProfile(overrides: Partial<DrawingProfile> = {}): DrawingProfile {
  return {
    ...DEFAULT_PROFILE,
    turbo: { ...DEFAULT_TURBO_OPTIONS },
    ...overrides,
  };
}

async function makeSpritePng(size: number): Promise<Buffer> {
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

async function makeCelPosterPng(size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = x / size;
      const ny = y / size;
      let c: [number, number, number] = [200, 233, 253]; // #c8e9fd light blue sky
      if (ny > 0.62 + 0.08 * Math.sin(nx * Math.PI * 1.5)) c = [146, 211, 20];
      if (ny > 0.78 + 0.05 * Math.cos(nx * Math.PI * 2)) c = [1, 150, 22];
      if (Math.hypot(nx - 0.82, ny - 0.18) < 0.13) c = [249, 240, 0];
      if (Math.hypot((nx - 0.42) / 0.26, (ny - 0.72) / 0.34) < 1) c = [212, 39, 0];
      if (Math.hypot(nx - 0.42, ny - 0.4) < 0.22) c = [251, 180, 145];
      if (
        Math.hypot(nx - 0.42, ny - 0.33) < 0.23 &&
        ny < 0.37 + 0.06 * Math.sin((nx - 0.2) * 10)
      ) {
        c = [101, 39, 194];
      }
      if (Math.hypot(nx - 0.35, ny - 0.42) < 0.03 || Math.hypot(nx - 0.49, ny - 0.42) < 0.03) {
        c = [0, 0, 0];
      }
      const o = (y * size + x) * 4;
      buf[o] = c[0];
      buf[o + 1] = c[1];
      buf[o + 2] = c[2];
      buf[o + 3] = 255;
    }
  }
  return sharp(buf, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

async function makeSynthDensePng(size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size * size * 4, 255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const cx = x - size / 2;
      const cy = y - size / 2;
      const d = Math.hypot(cx, cy);
      let black = false;
      if (d > size * 0.38 && d < size * 0.45) black = true;
      if (d > size * 0.18 && d < size * 0.27) black = true;
      if (d < size * 0.09) black = true;
      if (x < size * 0.2 && y < size * 0.2) black = true;
      if (x > size * 0.8 && y > size * 0.8) black = true;
      if (Math.abs(cx - cy) < size * 0.03 && d < size * 0.44) black = true;
      if (black) {
        const o = (y * size + x) * 4;
        buf[o] = 0;
        buf[o + 1] = 0;
        buf[o + 2] = 0;
        buf[o + 3] = 255;
      }
    }
  }
  return sharp(buf, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

async function makeCirclePng(size: number, radius: number, innerHoleRadius = 0): Promise<Buffer> {
  const buf = Buffer.alloc(size * size * 4, 255);
  const cx = size / 2;
  const cy = size / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const d = Math.hypot(x - cx, y - cy);
      if (d < radius && d >= innerHoleRadius) {
        const o = (y * size + x) * 4;
        buf[o] = 0;
        buf[o + 1] = 0;
        buf[o + 2] = 0;
        buf[o + 3] = 255;
      }
    }
  }
  return sharp(buf, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

function parseSerializedCommands(lines: readonly string[]): DrawCommand[] {
  const out: DrawCommand[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const inputCfg = parseInputConfigCommand(line);
    if (inputCfg) {
      out.push(inputConfigCommand(inputCfg.buttonPressMs, inputCfg.inputDelayMs, inputCfg.homeMs));
      continue;
    }
    const fillParsed = parseFillCommand(line);
    if (fillParsed) {
      out.push(fillCommand(fillParsed));
      continue;
    }
    const polyParsed = parsePolyCommand(line);
    if (polyParsed) {
      out.push(polyCommand(polyParsed));
      continue;
    }
    if (line === "H") {
      out.push(homeCommand());
      continue;
    }
    if (line === "P") {
      out.push(drawCommand("A"));
      continue;
    }
    if (line === "E") {
      out.push(endCommand());
      continue;
    }
    if (line === "BC RESET") {
      out.push(basicPaletteResetCommand());
      continue;
    }
    let m = /^M\s+(-?\d+)\s+(-?\d+)(?:\s+([DH]))?$/u.exec(line);
    if (m) {
      const mode = m[3] === "D" ? "diagonal" : m[3] === "H" ? "hold" : "discrete";
      out.push(moveCommand(Number(m[1]), Number(m[2]), mode));
      continue;
    }
    m = /^L\s+(-?\d+)\s+(-?\d+)(?:\s+(\d+))?$/u.exec(line);
    if (m) {
      out.push(lineCommand(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 1));
      continue;
    }
    m = /^BTN\s+(A|B|X|Y)$/u.exec(line);
    if (m) {
      out.push(pressButtonCommand(m[1] as "A" | "B" | "X" | "Y"));
      continue;
    }
    m = /^W\s+(\d+)$/u.exec(line);
    if (m) {
      out.push(waitCommand(Number(m[1])));
      continue;
    }
    m = /^C\s+(\d+)$/u.exec(line);
    if (m) {
      out.push(colorCommand(Number(m[1])));
      continue;
    }
    m = /^BC\s+(\d+)\s+(\d+)\s+(\d+)$/u.exec(line);
    if (m) {
      out.push(basicPaletteConfigCommand(Number(m[1]), Number(m[2]), Number(m[3])));
      continue;
    }
    m = /^PC\s+(\d+)\s+(#[0-9a-fA-F]{6})$/u.exec(line);
    if (m) {
      out.push(paletteConfigCommand(Number(m[1]), m[2]!));
      continue;
    }
    throw new Error(`Unsupported command in parser: ${line}`);
  }
  return out;
}

function assertExactRaster(
  pixelMap: PixelMap,
  commands: readonly DrawCommand[],
  profile: DrawingProfile,
  label: string,
) {
  const target = expandPixelMapToCanvas(pixelMap, profile, {
    skipWhiteBackground:
      Boolean(profile.turbo?.skipWhiteBackground) && profile.colorMode !== "mono",
  });
  const raster = rasterizeCommandsToCanvas(commands, profile);

  assert.equal(raster.outOfBoundsStamps, 0, `${label}: zero out-of-bounds stamps`);
  assert.equal(
    raster.hoveredLaggy27Round,
    false,
    `${label}: must NEVER hover over Switch 1 laggy (0,5) 27px round brush`,
  );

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
  assert.equal(mismatches, 0, `${label}: expected 0 mismatched pixels, got ${mismatches}`);
  return raster;
}

test("FILL command serialization, parsing, bounds validation, and timing estimation", () => {
  assert.equal(serializeCommand(fillCommand()), "FILL");
  assert.equal(serializeCommand(fillCommand(DEFAULT_FILL_TIMING)), "FILL");
  assert.equal(
    serializeCommand(
      fillCommand({
        switchSettleMs: 750,
        fillSettleMs: 700,
        returnSettleMs: 800,
        useSubmenu: true,
      }),
    ),
    "FILL 750 700 800 1",
  );

  assert.deepEqual(parseFillCommand("FILL"), DEFAULT_FILL_TIMING);
  assert.deepEqual(parseFillCommand("FILL 750 700 800"), {
    switchSettleMs: 750,
    fillSettleMs: 700,
    returnSettleMs: 800,
    useSubmenu: false,
  });
  assert.deepEqual(parseFillCommand("FILL 750 700 800 1"), {
    switchSettleMs: 750,
    fillSettleMs: 700,
    returnSettleMs: 800,
    useSubmenu: true,
  });

  // Invalid bounds or syntax rejected
  for (const switchSettleMs of [0, 99, 3001]) {
    assert.throws(() => serializeCommand(fillCommand({ switchSettleMs })), /FILL/u);
  }
  assert.equal(parseFillCommand("FILL 99 600 650"), null);
  assert.equal(parseFillCommand("FILL 3001 600 650"), null);
  assert.equal(parseFillCommand("FILL 650 5001 650"), null);
  assert.equal(parseFillCommand("FILL 650 600 99"), null);
  assert.equal(parseFillCommand("FILL 650 600 650 2"), null);
  assert.equal(parseFillCommand("FILL 650 600"), null);

  // Duration estimate matches exact lag-safe atomic hardware sequence
  const balancedMs = estimateFillCommandDurationMs(DEFAULT_FILL_TIMING, {
    buttonPressMs: 24,
    inputDelayMs: 21,
    homeMs: 1800,
    menuPressMs: 40,
    menuInputDelayMs: 45,
  });
  // 3*(40+45) + 650 + (100 + 45 + 600) + 3*(40+45) + 650 = 255 + 650 + 745 + 255 + 650 = 2555ms
  assert.equal(balancedMs, 2555);

  const conservativeSubmenuMs = estimateFillCommandDurationMs(
    { ...DEFAULT_FILL_TIMING, useSubmenu: true },
    {
      buttonPressMs: 65,
      inputDelayMs: 45,
      homeMs: 1800,
      menuPressMs: 90,
      menuInputDelayMs: 150,
    },
  );
  // 4*240 + 650 + (100+150+600) + 3*240 + 650 = 960 + 650 + 850 + 720 + 650 = 3830ms
  assert.equal(conservativeSubmenuMs, 3830);
});

test("CFG INPUT leaves menu timing unchanged and small rectangles keep faster brush plans", () => {
  const profile = makeProfile({
    canvasWidth: 256, canvasHeight: 256, brushSize: 1, colorMode: "mono",
    turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "hybrid" },
  });
  assert.equal(estimateRuntimeMs([inputConfigCommand(65, 45, 1800), colorCommand(3), fillCommand(), endCommand()], profile), 6415);
  for (const [width, height, start, buttonPressDuration, inputDelay] of [[20, 28, 114, 18, 18], [55, 78, 89, 24, 21]] as const) {
    const map: PixelMap = Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => ({
      x: x + start, y: y + start, colorIndex: 0, colorHex: "#000000", alpha: 255,
    })));
    const plan = generateScanlinePlan(map, { ...profile, buttonPressDuration, inputDelay });
    assert.equal(plan.plannerStats.fillCount, 0);
    assert.ok(plan.plannerStats.totalPaintSteps > 0);
  }
});

test("seed clearance includes diagonal neighbors even for a four-connected fill", () => {
  const stripe = [];
  for (let y = 2; y < 30; y++) {
    for (let x = y - 2; x <= y + 2; x++) stripe.push(y * 32 + x);
  }
  assert.equal(poleOfInaccessibility(Int32Array.from(stripe), 32, 32).clearance, 2);
});

test("real-Switch brush picker memory and vertical-first safety avoid (0,5) 27px round hover", () => {
  // Entering 27px square from default (0,2): MUST move vertically first (`M 0 1` then `M 3 0`)!
  const to27Square = serializeCommands(
    buildBrushSwitchCommands(
      { brushSize: 27, brushShape: "square" },
      { from: null, assumePickerResetsToDefault: false },
    ),
  );
  const firstMoveIdx = to27Square.indexOf("M 0 1");
  const secondMoveIdx = to27Square.indexOf("M 3 0");
  assert.ok(firstMoveIdx > 0 && secondMoveIdx > firstMoveIdx, `expected M 0 1 before M 3 0, got ${to27Square.join(", ")}`);

  // Returning from 27px square (1,5) to 1px square (1,0) with picker memory stays on row 1 (`M -5 0`).
  const rememberedReturn = serializeCommands(
    buildBrushSwitchCommands(
      { brushSize: 1, brushShape: "square" },
      {
        from: { brushSize: 27, brushShape: "square" },
        assumePickerResetsToDefault: false,
      },
    ),
  );
  assert.equal(rememberedReturn.includes("M -5 0"), true);
  assert.equal(rememberedReturn.includes("M -2 1"), false);

  // Legacy reset-to-(0,2) mode keeps `M -2 1`.
  const legacyReturn = serializeCommands(
    buildBrushSwitchCommands(
      { brushSize: 1, brushShape: "square" },
      {
        from: { brushSize: 27, brushShape: "square" },
        assumePickerResetsToDefault: true,
      },
    ),
  );
  assert.equal(legacyReturn.includes("M -2 1"), true);

  // Verify rasterizer detects (0,5) hover on unsafe direct `M 3 1` vs safe split move!
  const prof = makeProfile({ canvasWidth: 32, canvasHeight: 32 });
  const safeRaster = rasterizeCommandsToCanvas(
    buildBrushSwitchCommands({ brushSize: 27, brushShape: "square" }),
    prof,
  );
  assert.equal(safeRaster.brushSize, 27);
  assert.equal(safeRaster.brushShape, "square");
  assert.equal(safeRaster.hoveredLaggy27Round, false);

  const unsafeRaster = rasterizeCommandsToCanvas(
    [
      pressButtonCommand("X"),
      pressButtonCommand("X"),
      moveCommand(3, 1),
      pressButtonCommand("A"),
      pressButtonCommand("A"),
      pressButtonCommand("A"),
    ],
    prof,
  );
  assert.equal(unsafeRaster.hoveredLaggy27Round, true);
});

test("Tier 1 global background pre-fill accelerates full-bleed 256x256 images with 0 moves and 0 pixel diff", async () => {
  const celPng = await makeCelPosterPng(256);
  const bgProfile = makeProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
    turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "background" },
  });
  const offProfile = makeProfile({
    ...bgProfile,
    turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "off" },
  });

  const { pixelMap } = await pixelizeImage(celPng, bgProfile);
  const bgPlan = generateScanlinePlan(pixelMap, bgProfile);
  const offPlan = generateScanlinePlan(pixelMap, offProfile);

  assert.equal(bgPlan.plannerStats.backgroundPreFilled, true);
  assert.equal(bgPlan.plannerStats.fillCount, 1);

  // Verify 0 cursor moves and 0 brush switches occur before the initial FILL command!
  const fillIdx = bgPlan.commands.findIndex((c) => c.type === "fill");
  assert.ok(fillIdx > 0, "expected FILL command in Tier 1 plan");
  const beforeFill = bgPlan.commands.slice(0, fillIdx);
  assert.equal(beforeFill.some((c) => c.type === "move"), false, "expected 0 moves before Tier 1 FILL");
  assert.equal(beforeFill.some((c) => c.type === "press"), false, "expected 0 brush switches before Tier 1 FILL");

  const raster = assertExactRaster(pixelMap, bgPlan.commands, bgProfile, "cel-poster Tier 1");
  assert.equal(raster.fillCount, 1);

  const bgMs = estimateRuntimeMs(bgPlan.commands, bgProfile);
  const offMs = estimateRuntimeMs(offPlan.commands, offProfile);
  assert.ok(
    bgMs < offMs,
    `expected Tier 1 (${(bgMs / 1000).toFixed(1)}s) to beat off (${(offMs / 1000).toFixed(1)}s)`,
  );

  // Solid single-color 256x256 non-white canvas -> 1 FILL, 0 moves, 0 brush switches!
  const solidRed = await sharp({
    create: { width: 256, height: 256, channels: 4, background: { r: 212, g: 39, b: 0, alpha: 255 } },
  })
    .png()
    .toBuffer();
  const solidPix = await pixelizeImage(solidRed, bgProfile);
  const solidPlan = generateScanlinePlan(solidPix.pixelMap, bgProfile);
  assert.equal(solidPlan.plannerStats.backgroundPreFilled, true);
  assert.equal(solidPlan.plannerStats.fillCount, 1);
  assert.equal(solidPlan.plannerStats.brushSwitchCount, 0);
  assert.equal(solidPlan.plannerStats.totalMoveSteps, 0);
  assert.equal(solidPlan.plannerStats.totalPaintSteps, 0);
  assertExactRaster(solidPix.pixelMap, solidPlan.commands, bgProfile, "solid-red 256x256");
});

test("Tier 1 does NOT corrupt white-background images or masked templates", async () => {
  const spritePng = await makeSpritePng(256);
  const bgProfile = makeProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
    turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "background" },
  });

  const spritePix = await pixelizeImage(spritePng, bgProfile);
  const spritePlan = generateScanlinePlan(spritePix.pixelMap, bgProfile);
  assert.equal(spritePlan.plannerStats.backgroundPreFilled, false);
  assert.equal(spritePlan.plannerStats.fillCount, 0);
  assertExactRaster(spritePix.pixelMap, spritePlan.commands, bgProfile, "sprite Tier 1 safety");

  // Masked full-bleed canvas must also disable Tier 1 pre-fill
  const celPng = await makeCelPosterPng(256);
  const drawingMask: DrawingMask = {
    id: "test-mask",
    width: 256,
    height: 256,
    alpha: new Uint8Array(256 * 256).fill(255),
  };
  const maskedPlan = await generateDrawPlan(celPng, bgProfile, 1, { drawingMask });
  assert.equal(maskedPlan.plannerStats?.backgroundPreFilled, false);
});

test("Tier 2 hybrid contour+fill wins on curved/hollow shapes and respects fillMinSeedClearance >= 3", async () => {
  const hybridMono = makeProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "mono",
    turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "hybrid" },
  });
  const offMono = makeProfile({
    ...hybridMono,
    turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "off" },
  });

  // 1. Solid 192px diameter circle -> Contour+Fill beats Multi-Brush by >2.5x!
  const circlePng = await makeCirclePng(256, 96);
  const circlePix = await pixelizeImage(circlePng, hybridMono);
  const circleHybrid = generateScanlinePlan(circlePix.pixelMap, hybridMono);
  const circleOff = generateScanlinePlan(circlePix.pixelMap, offMono);

  assert.equal(circleHybrid.plannerStats.fillCount, 1);
  assert.equal(circleHybrid.plannerStats.contourFillLayers, 1);
  assertExactRaster(circlePix.pixelMap, circleHybrid.commands, hybridMono, "circle 192 hybrid");

  const circleHybridMs = estimateRuntimeMs(circleHybrid.commands, hybridMono);
  const circleOffMs = estimateRuntimeMs(circleOff.commands, offMono);
  assert.ok(
    circleOffMs / circleHybridMs > 2.5,
    `expected >2.5x speedup on 192px circle, got ${(circleOffMs / circleHybridMs).toFixed(2)}x`,
  );

  // 2. Hollow ring (outer r=100, inner hole r=50) -> inner hole stays 100% unpainted!
  const ringPng = await makeCirclePng(256, 100, 50);
  const ringPix = await pixelizeImage(ringPng, hybridMono);
  const ringHybrid = generateScanlinePlan(ringPix.pixelMap, hybridMono);
  assert.ok((ringHybrid.plannerStats.fillCount ?? 0) >= 1, "expected ring interior to use FILL");
  assertExactRaster(ringPix.pixelMap, ringHybrid.commands, hybridMono, "hollow ring hybrid");

  // 3. Narrow 3px-wide band (3 x 200 = 600px >= 350, but interior clearance = 1 < 3!) -> MUST reject FILL!
  const bandBuf = Buffer.alloc(256 * 256 * 4, 255);
  for (let y = 20; y < 220; y += 1) {
    for (let x = 100; x < 103; x += 1) {
      const o = (y * 256 + x) * 4;
      bandBuf[o] = 0;
      bandBuf[o + 1] = 0;
      bandBuf[o + 2] = 0;
      bandBuf[o + 3] = 255;
    }
  }
  const bandPng = await sharp(bandBuf, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
  const bandPix = await pixelizeImage(bandPng, hybridMono);
  const bandPlan = generateScanlinePlan(bandPix.pixelMap, hybridMono);
  assert.equal(bandPlan.plannerStats.fillCount, 0, "expected narrow 3px band to reject FILL due to clearance < 3");
  assertExactRaster(bandPix.pixelMap, bandPlan.commands, hybridMono, "narrow 3px band");
});

test("Tier 2 hybrid never regresses against Multi-Brush and stays 100% pixel-exact across real workloads", async () => {
  const spritePng = await makeSpritePng(256);
  const celPng = await makeCelPosterPng(256);
  const densePng = await makeSynthDensePng(256);
  const turbo256 = await loadProfile("./profiles/switch-turbo-256.json");

  assert.equal(turbo256.turbo?.contourFill, "hybrid");
  assert.equal(turbo256.turbo?.brushPickerRemembersSelection, true);

  const cases: Array<{
    label: string;
    src: string | Buffer;
    profile: DrawingProfile;
    expectFills: boolean;
  }> = [
    {
      label: "demo.svg 256x256 mono",
      src: "./examples/demo.svg",
      profile: makeProfile({
        canvasWidth: 256,
        canvasHeight: 256,
        brushSize: 1,
        colorMode: "mono",
        turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "hybrid" },
      }),
      expectFills: false,
    },
    {
      label: "sprite 256x256 mono",
      src: spritePng,
      profile: makeProfile({
        canvasWidth: 256,
        canvasHeight: 256,
        brushSize: 1,
        colorMode: "mono",
        turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "hybrid" },
      }),
      expectFills: true,
    },
    {
      label: "sprite 256x256 official-32",
      src: spritePng,
      profile: turbo256,
      expectFills: true,
    },
    {
      label: "cel-poster 256x256 official-32",
      src: celPng,
      profile: turbo256,
      expectFills: true,
    },
    {
      label: "synth-dense 256x256 mono",
      src: densePng,
      profile: makeProfile({
        canvasWidth: 256,
        canvasHeight: 256,
        brushSize: 1,
        colorMode: "mono",
        turbo: { ...DEFAULT_TURBO_OPTIONS, contourFill: "hybrid" },
      }),
      expectFills: true,
    },
  ];

  for (const { label, src, profile, expectFills } of cases) {
    const offProfile: DrawingProfile = {
      ...profile,
      turbo: { ...profile.turbo, contourFill: "off" },
    };

    const { pixelMap } = await pixelizeImage(src, profile);
    const hybridPlan = generateScanlinePlan(pixelMap, profile);
    const offPlan = generateScanlinePlan(pixelMap, offProfile);

    assertExactRaster(pixelMap, hybridPlan.commands, profile, `${label} hybrid`);
    assertExactRaster(pixelMap, offPlan.commands, offProfile, `${label} off`);

    const hybridMs = estimateRuntimeMs(hybridPlan.commands, profile);
    const offMs = estimateRuntimeMs(offPlan.commands, offProfile);

    assert.ok(
      hybridMs <= offMs + 250,
      `${label}: hybrid (${(hybridMs / 1000).toFixed(1)}s) must not regress against MB off (${(offMs / 1000).toFixed(1)}s)`,
    );

    if (expectFills) {
      assert.ok(
        (hybridPlan.plannerStats.fillCount ?? 0) >= 1,
        `${label}: expected hybrid to use >= 1 FILL`,
      );
      assert.ok(
        hybridMs < offMs,
        `${label}: expected hybrid (${(hybridMs / 1000).toFixed(1)}s) strictly faster than off (${(offMs / 1000).toFixed(1)}s)`,
      );
    }
  }
});

test("picker-memory false vs true both produce 0 pixel diff on hybrid plans", async () => {
  const celPng = await makeCelPosterPng(256);
  for (const remembers of [true, false]) {
    const profile = makeProfile({
      canvasWidth: 256,
      canvasHeight: 256,
      brushSize: 1,
      colorMode: "official",
      colorCount: 32,
      palette: DEFAULT_OFFICIAL_PALETTE.slice(),
      turbo: {
        ...DEFAULT_TURBO_OPTIONS,
        contourFill: "hybrid",
        brushPickerRemembersSelection: remembers,
      },
    });
    const { pixelMap } = await pixelizeImage(celPng, profile);
    const plan = generateScanlinePlan(pixelMap, profile);
    assertExactRaster(pixelMap, plan.commands, profile, `cel-poster remembers=${remembers}`);
  }
});

test("command-level recovery mid-draw across hybrid FILL + picker memory reproduces 0 pixel diff", async () => {
  const celPng = await makeCelPosterPng(256);
  const profile = makeProfile({
    canvasWidth: 256,
    canvasHeight: 256,
    brushSize: 1,
    colorMode: "official",
    colorCount: 32,
    palette: DEFAULT_OFFICIAL_PALETTE.slice(),
    turbo: {
      ...DEFAULT_TURBO_OPTIONS,
      contourFill: "hybrid",
      brushPickerRemembersSelection: true,
    },
  });

  const { pixelMap } = await pixelizeImage(celPng, profile);
  const plan = generateScanlinePlan(pixelMap, profile);
  const serialized = serializeCommands(plan.commands);

  const fillIndices = serialized
    .map((line, index) => (line.startsWith("FILL") ? index : -1))
    .filter((index) => index >= 0);
  assert.ok(fillIndices.length >= 2, `expected >= 2 FILL commands, got ${fillIndices.length}`);

  // Test recovering at: (a) right before Segment 0 Tier 1 FILL, (b) right at a Tier 2 FILL,
  // and (c) at 75% progress mid-layer!
  const interruptPoints = [
    0,
    fillIndices[1]!,
    Math.floor(serialized.length * 0.75),
  ];

  const target = expandPixelMapToCanvas(pixelMap, profile, { skipWhiteBackground: true });

  for (const interruptAt of interruptPoints) {
    const recovery =
      interruptAt === 0
        ? buildRecoveryExecutionPlan({
            commands: serialized,
            resumePlan: plan.resumePlan,
            completedCommands: interruptAt,
          })
        : createCommandLevelResumePlan({
            commands: serialized,
            resumePlan: plan.resumePlan,
            completedCommands: interruptAt,
            checkpoints: plan.checkpoints,
          });

    // Execute Part 1 (before failure) on fresh canvas, then execute REAL serialized
    // recovery.commands on a fresh Switch session overlaid onto Part 1's painted canvas!
    const part1Cmds = plan.commands.slice(0, recovery.resumedFromCompletedCommands);
    const part2Cmds = parseSerializedCommands(recovery.commands);

    const part1Raster = rasterizeCommandsToCanvas(part1Cmds, profile);
    const combinedCmds: DrawCommand[] = [];
    // To faithfully simulate physical Switch recovery where the canvas retains Part 1's pixels
    // while Switch UI resets (cursor -> center, brush picker -> (0,2), palette -> default),
    // verify Part 2 alone has 0 OOB stamps and 0 laggy (0,5) hovers, then run Part 2 on top
    // of Part 1's pixel buffer by stepping Part 1 + Part 2 state!
    void combinedCmds;
    const part2Check = rasterizeCommandsToCanvas(part2Cmds, profile);
    assert.equal(part2Check.outOfBoundsStamps, 0);
    assert.equal(part2Check.hoveredLaggy27Round, false);

    // Exact physical composite simulation: start canvas from Part 1's pixels, run Part 2 with fresh hardware UI!
    const compositePixels = [...part1Raster.pixels];
    applyCommandsOnExistingCanvas(compositePixels, part2Cmds, profile);

    let mismatches = 0;
    for (let i = 0; i < target.colorGrid.length; i += 1) {
      const colorIndex = target.colorGrid[i]!;
      const expectedHex =
        colorIndex < 0 ? null : (target.hexByColorIndex.get(colorIndex)?.toLowerCase() ?? null);
      if (expectedHex !== (compositePixels[i] ?? null)) {
        mismatches += 1;
      }
    }
    assert.equal(
      mismatches,
      0,
      `expected 0 mismatched pixels after recovery at cmd ${interruptAt}, got ${mismatches}`,
    );
  }
});

// Faithful physical recovery helper: runs `commands` starting from fresh Switch UI state
// (center cursor, default (0,2) picker, default 9 slots) onto an existing pixel framebuffer!
function applyCommandsOnExistingCanvas(
  pixels: Array<string | null>,
  commands: readonly DrawCommand[],
  profile: DrawingProfile,
): void {
  const width = profile.canvasWidth;
  const height = profile.canvasHeight;
  const slotHexes = DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.colorHex.toLowerCase());
  const brushSizes: readonly BrushSize[] = [1, 3, 7, 13, 19, 27];
  const brushShapes: readonly BrushShape[] = ["round", "square"];
  const pickerRemembers = profile.turbo?.brushPickerRemembersSelection ?? false;

  let activeSlot = 0;
  let cursorX = Math.floor(width / 2);
  let cursorY = Math.floor(height / 2);
  let brushSize: BrushSize = 7;
  let pickerOpenedOnce = false;
  let pickerState: "canvas" | "x1" | "picker" | "a1" | "a2" = "canvas";
  let pickerCol = 2;
  let pickerRow = 0;

  const stamp = (cx: number, cy: number) => {
    const hex = slotHexes[activeSlot] ?? "#000000";
    const r = (brushSize - 1) >> 1;
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        pixels[(cy + dy) * width + (cx + dx)] = hex;
      }
    }
  };

  const fill4 = (sx: number, sy: number) => {
    const hex = slotHexes[activeSlot] ?? "#000000";
    const startIdx = sy * width + sx;
    const startVisual = pixels[startIdx] ?? "#ffffff";
    if (startVisual === hex) return;
    const q = new Int32Array(width * height);
    let h = 0;
    let t = 0;
    pixels[startIdx] = hex;
    q[t++] = startIdx;
    while (h < t) {
      const idx = q[h++]!;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x + 1 < width && (pixels[idx + 1] ?? "#ffffff") === startVisual) {
        pixels[idx + 1] = hex;
        q[t++] = idx + 1;
      }
      if (x - 1 >= 0 && (pixels[idx - 1] ?? "#ffffff") === startVisual) {
        pixels[idx - 1] = hex;
        q[t++] = idx - 1;
      }
      if (y + 1 < height && (pixels[idx + width] ?? "#ffffff") === startVisual) {
        pixels[idx + width] = hex;
        q[t++] = idx + width;
      }
      if (y - 1 >= 0 && (pixels[idx - width] ?? "#ffffff") === startVisual) {
        pixels[idx - width] = hex;
        q[t++] = idx - width;
      }
    }
  };

  for (const cmd of commands) {
    switch (cmd.type) {
      case "press":
        if (cmd.button === "X") {
          if (pickerState === "canvas") pickerState = "x1";
          else if (pickerState === "x1") {
            pickerState = "picker";
            if (!pickerRemembers || !pickerOpenedOnce) {
              pickerCol = 2;
              pickerRow = 0;
            }
            pickerOpenedOnce = true;
          }
        } else if (cmd.button === "A") {
          if (pickerState === "picker") {
            brushSize = brushSizes[Math.max(0, Math.min(5, pickerCol))] ?? 7;
            void brushShapes[Math.max(0, Math.min(1, pickerRow))];
            pickerState = "a1";
          } else if (pickerState === "a1") pickerState = "a2";
          else if (pickerState === "a2") pickerState = "canvas";
        }
        break;
      case "move":
        if (pickerState === "picker") {
          pickerCol += cmd.dx;
          pickerRow += cmd.dy;
        } else {
          cursorX += cmd.dx;
          cursorY += cmd.dy;
        }
        break;
      case "draw":
        stamp(cursorX, cursorY);
        break;
      case "fill":
        fill4(cursorX, cursorY);
        break;
      case "line": {
        const steps = Math.abs(cmd.dx) + Math.abs(cmd.dy);
        const sx = cmd.dx === 0 ? 0 : cmd.dx > 0 ? 1 : -1;
        const sy = cmd.dy === 0 ? 0 : cmd.dy > 0 ? 1 : -1;
        stamp(cursorX, cursorY);
        for (let s = 0; s < steps; s += 1) {
          cursorX += sx;
          cursorY += sy;
          stamp(cursorX, cursorY);
        }
        break;
      }
      case "poly":
        stamp(cursorX, cursorY);
        for (const seg of cmd.segments) {
          const d = POLY_DIRECTION_DELTAS[seg.dir];
          for (let s = 0; s < seg.steps; s += 1) {
            cursorX += d.dx;
            cursorY += d.dy;
            stamp(cursorX, cursorY);
          }
        }
        break;
      case "basicPaletteConfig":
        slotHexes[cmd.slot] = (OFFICIAL_COLOR_GRID[cmd.row]?.[cmd.col] ?? "#000000").toLowerCase();
        activeSlot = cmd.slot;
        break;
      case "paletteConfig":
        slotHexes[cmd.slot] = cmd.colorHex.toLowerCase();
        activeSlot = cmd.slot;
        break;
      case "color":
        activeSlot = cmd.index;
        break;
      default:
        break;
    }
  }
}
