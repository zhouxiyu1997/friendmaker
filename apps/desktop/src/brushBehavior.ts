import { moveCommand, pressButtonCommand, waitCommand, type DrawCommand } from "./protocol/commands.js";
import type { BrushShape, BrushSize, DrawingProfile } from "./types.js";

export const BRUSH_PICKER_EXIT_SETTLE_MS = 3_000;
export const BRUSH_PICKER_UI_SETTLE_MS = 150;
export const DEFAULT_BRUSH_SELECTOR_COLUMN = 2;
export const DEFAULT_BRUSH_SELECTOR_ROW = 0;

export const BRUSH_SELECTOR_ROW_BY_SHAPE: Record<BrushShape, number> = {
  round: 0,
  square: 1,
};

export const BRUSH_SELECTOR_COLUMN_BY_SIZE: Record<BrushSize, number> = {
  1: 0,
  3: 1,
  7: 2,
  13: 3,
  19: 4,
  27: 5,
};

export const ALL_SQUARE_BRUSH_SIZES: readonly BrushSize[] = [27, 19, 13, 7, 3, 1];

export function normalizeBrushShape(
  value: unknown,
  fallback: BrushShape = "square",
): BrushShape {
  if (value === "round" || value === "square") {
    return value;
  }

  return fallback;
}

export function isUnsupportedBrushShapeSelection(
  brushShape: BrushShape,
  brushSize: BrushSize,
): boolean {
  return brushShape === "round" && brushSize > 1;
}

export function getUnsupportedBrushShapeMessage(
  brushShape: BrushShape,
  brushSize: BrushSize,
): string | null {
  if (!isUnsupportedBrushShapeSelection(brushShape, brushSize)) {
    return null;
  }

  return `当前仅支持 1 号圆形笔刷；圆形 ${brushSize} 号大笔刷暂不支持，请切回方形笔刷或使用 1 号笔。`;
}

export function getUnsupportedBrushShapeMessageForProfile(
  profile: Pick<DrawingProfile, "brushShape" | "brushSize">,
): string | null {
  return getUnsupportedBrushShapeMessage(profile.brushShape, profile.brushSize);
}

export function buildBrushSwitchCommands(
  target: Pick<DrawingProfile, "brushSize" | "brushShape">,
  options: {
    from?: Pick<DrawingProfile, "brushSize" | "brushShape"> | null;
    exitSettleMs?: number;
    uiSettleMs?: number;
    assumePickerResetsToDefault?: boolean;
  } = {},
): DrawCommand[] {
  const exitSettleMs = Math.max(0, Math.round(options.exitSettleMs ?? BRUSH_PICKER_EXIT_SETTLE_MS));
  const uiSettleMs = Math.max(0, Math.round(options.uiSettleMs ?? BRUSH_PICKER_UI_SETTLE_MS));
  const targetColumn = BRUSH_SELECTOR_COLUMN_BY_SIZE[target.brushSize];
  const targetRow = BRUSH_SELECTOR_ROW_BY_SHAPE[target.brushShape];
  const originColumn =
    options.assumePickerResetsToDefault === false && options.from
      ? BRUSH_SELECTOR_COLUMN_BY_SIZE[options.from.brushSize]
      : DEFAULT_BRUSH_SELECTOR_COLUMN;
  const originRow =
    options.assumePickerResetsToDefault === false && options.from
      ? BRUSH_SELECTOR_ROW_BY_SHAPE[options.from.brushShape]
      : DEFAULT_BRUSH_SELECTOR_ROW;
  const dx = targetColumn - originColumn;
  const dy = targetRow - originRow;

  const commands: DrawCommand[] = [
    pressButtonCommand("X"),
    waitCommand(uiSettleMs),
    pressButtonCommand("X"),
    waitCommand(uiSettleMs),
  ];

  if (dx !== 0 && dy !== 0) {
    // Safety invariant (#35/#38): Switch 1 lags heavily when hovering over large
    // round brushes at row 0, cols 3..5 (especially (0,5) 27px round!).
    // - Moving round -> square (dy > 0) toward larger columns (dx > 0): MUST move
    //   vertically FIRST (`M 0 dy` then `M dx 0`) so we leave row 0 before moving right!
    // - Moving square -> round (dy < 0) toward smaller columns (dx < 0): horizontal
    //   FIRST (`M dx 0` then `M 0 dy`) leaves high columns while still on row 1.
    // - Moving round -> square toward smaller columns (dx < 0, e.g. 7px round -> 1/3px
    //   square): single `M dx dy` visits only tiny 3px/1px round brushes and keeps
    //   compact legacy prefix compatibility.
    if (originRow === 0 && targetRow === 1 && dx > 0) {
      commands.push(moveCommand(0, dy));
      commands.push(waitCommand(uiSettleMs));
      commands.push(moveCommand(dx, 0));
      commands.push(waitCommand(uiSettleMs));
    } else if (originRow === 1 && targetRow === 0 && dx < 0) {
      commands.push(moveCommand(dx, 0));
      commands.push(waitCommand(uiSettleMs));
      commands.push(moveCommand(0, dy));
      commands.push(waitCommand(uiSettleMs));
    } else {
      commands.push(moveCommand(dx, dy));
      commands.push(waitCommand(uiSettleMs));
    }
  } else if (dx !== 0 || dy !== 0) {
    commands.push(moveCommand(dx, dy));
    commands.push(waitCommand(uiSettleMs));
  }

  commands.push(pressButtonCommand("A"));
  commands.push(waitCommand(uiSettleMs));
  commands.push(pressButtonCommand("A"));
  commands.push(waitCommand(uiSettleMs));
  commands.push(pressButtonCommand("A"));
  if (exitSettleMs > 0) {
    commands.push(waitCommand(exitSettleMs));
  }
  return commands;
}

export function estimateBrushSwitchDurationMs(
  target: Pick<DrawingProfile, "brushSize" | "brushShape">,
  stepMs: number,
  options: {
    from?: Pick<DrawingProfile, "brushSize" | "brushShape"> | null;
    exitSettleMs?: number;
    uiSettleMs?: number;
    assumePickerResetsToDefault?: boolean;
  } = {},
): number {
  const exitSettleMs = Math.max(0, Math.round(options.exitSettleMs ?? BRUSH_PICKER_EXIT_SETTLE_MS));
  const uiSettleMs = Math.max(0, Math.round(options.uiSettleMs ?? BRUSH_PICKER_UI_SETTLE_MS));
  const originCol =
    options.assumePickerResetsToDefault === false && options.from
      ? BRUSH_SELECTOR_COLUMN_BY_SIZE[options.from.brushSize]
      : DEFAULT_BRUSH_SELECTOR_COLUMN;
  const originRow =
    options.assumePickerResetsToDefault === false && options.from
      ? BRUSH_SELECTOR_ROW_BY_SHAPE[options.from.brushShape]
      : DEFAULT_BRUSH_SELECTOR_ROW;
  const targetCol = BRUSH_SELECTOR_COLUMN_BY_SIZE[target.brushSize];
  const targetRow = BRUSH_SELECTOR_ROW_BY_SHAPE[target.brushShape];
  const dx = targetCol - originCol;
  const dy = targetRow - originRow;
  const moveSteps = Math.abs(dx) + Math.abs(dy);
  const splitsMove =
    (originRow === 0 && targetRow === 1 && dx > 0) ||
    (originRow === 1 && targetRow === 0 && dx < 0);
  const waitCount = moveSteps === 0 ? 4 : splitsMove ? 6 : 5;
  return (5 + moveSteps) * stepMs + waitCount * uiSettleMs + exitSettleMs;
}

export function buildAutomaticBrushSetupCommands(
  profile: Pick<DrawingProfile, "brushSize" | "brushShape"> & {
    turbo?: DrawingProfile["turbo"];
  },
): DrawCommand[] {
  return buildBrushSwitchCommands(profile, {
    exitSettleMs: profile.turbo?.brushExitSettleMs ?? BRUSH_PICKER_EXIT_SETTLE_MS,
    uiSettleMs: BRUSH_PICKER_UI_SETTLE_MS,
    assumePickerResetsToDefault: true,
  });
}
