import type { ControllerButton, MoveMode, PolySegment } from "../types.js";

export interface InputConfigCommand {
  type: "inputConfig";
  buttonPressMs: number;
  inputDelayMs: number;
  homeMs: number;
}

export interface TimingCommand {
  type: "timing";
  buttonPressMs: number;
  inputDelayMs: number;
  menuPressDuration?: number;
  menuInputDelay?: number;
}

export interface HomeCommand {
  type: "home";
}

export interface MoveCommand {
  type: "move";
  dx: number;
  dy: number;
  mode?: MoveMode;
}

export interface StickCommand {
  type: "stick";
  x: -1 | 0 | 1;
  y: -1 | 0 | 1;
  ms: number;
}

export interface LineCommand {
  type: "line";
  dx: number;
  dy: number;
  stride?: number;
}

export interface PolyCommand {
  type: "poly";
  segments: PolySegment[];
}

export interface DrawPointCommand {
  type: "draw";
  button: ControllerButton;
}

export interface FillCommand {
  type: "fill";
  switchSettleMs?: number;
  fillSettleMs?: number;
  returnSettleMs?: number;
  useSubmenu?: boolean;
}

export interface PressCommand {
  type: "press";
  button: ControllerButton;
}

export interface ColorCommand {
  type: "color";
  index: number;
}

export interface BasicPaletteResetCommand {
  type: "basicPaletteReset";
}

export interface PaletteConfigCommand {
  type: "paletteConfig";
  slot: number;
  colorHex: string;
}

export interface BasicPaletteConfigCommand {
  type: "basicPaletteConfig";
  slot: number;
  row: number;
  col: number;
}

export interface WaitCommand {
  type: "wait";
  ms: number;
}

export interface PauseCommand {
  type: "pause";
}

export interface ResumeCommand {
  type: "resume";
}

export interface EndCommand {
  type: "end";
}

export type DrawCommand =
  | InputConfigCommand
  | TimingCommand
  | HomeCommand
  | MoveCommand
  | StickCommand
  | LineCommand
  | PolyCommand
  | DrawPointCommand
  | FillCommand
  | PressCommand
  | ColorCommand
  | BasicPaletteResetCommand
  | PaletteConfigCommand
  | BasicPaletteConfigCommand
  | WaitCommand
  | PauseCommand
  | ResumeCommand
  | EndCommand;

export function homeCommand(): HomeCommand {
  return { type: "home" };
}

export function inputConfigCommand(
  buttonPressMs: number,
  inputDelayMs: number,
  homeMs: number,
): InputConfigCommand {
  return { type: "inputConfig", buttonPressMs, inputDelayMs, homeMs };
}

export function timingCommand(
  buttonPressMs: number,
  inputDelayMs: number,
  menuPressDuration?: number,
  menuInputDelay?: number,
): TimingCommand {
  return {
    type: "timing",
    buttonPressMs,
    inputDelayMs,
    ...(menuPressDuration !== undefined ? { menuPressDuration } : {}),
    ...(menuInputDelay !== undefined ? { menuInputDelay } : {}),
  };
}

export function moveCommand(dx: number, dy: number, mode?: MoveMode): MoveCommand {
  return mode && mode !== "discrete" ? { type: "move", dx, dy, mode } : { type: "move", dx, dy };
}

export function stickCommand(x: -1 | 0 | 1, y: -1 | 0 | 1, ms: number): StickCommand {
  return { type: "stick", x, y, ms };
}

export function lineCommand(dx: number, dy: number, stride = 1): LineCommand {
  return stride > 1 ? { type: "line", dx, dy, stride } : { type: "line", dx, dy };
}

export function polyCommand(segments: PolySegment[]): PolyCommand {
  return { type: "poly", segments };
}

export function drawCommand(button: ControllerButton): DrawPointCommand {
  return { type: "draw", button };
}

export function fillCommand(options?: {
  switchSettleMs?: number;
  fillSettleMs?: number;
  returnSettleMs?: number;
  useSubmenu?: boolean;
}): FillCommand {
  return {
    type: "fill",
    ...(options?.switchSettleMs !== undefined ? { switchSettleMs: options.switchSettleMs } : {}),
    ...(options?.fillSettleMs !== undefined ? { fillSettleMs: options.fillSettleMs } : {}),
    ...(options?.returnSettleMs !== undefined ? { returnSettleMs: options.returnSettleMs } : {}),
    ...(options?.useSubmenu !== undefined ? { useSubmenu: options.useSubmenu } : {}),
  };
}

export function pressButtonCommand(button: ControllerButton): PressCommand {
  return { type: "press", button };
}

export function colorCommand(index: number): ColorCommand {
  return { type: "color", index };
}

export function basicPaletteResetCommand(): BasicPaletteResetCommand {
  return { type: "basicPaletteReset" };
}

export function paletteConfigCommand(slot: number, colorHex: string): PaletteConfigCommand {
  return { type: "paletteConfig", slot, colorHex };
}

export function basicPaletteConfigCommand(
  slot: number,
  row: number,
  col: number,
): BasicPaletteConfigCommand {
  return { type: "basicPaletteConfig", slot, row, col };
}

export function waitCommand(ms: number): WaitCommand {
  return { type: "wait", ms };
}

export function pauseCommand(): PauseCommand {
  return { type: "pause" };
}

export function resumeCommand(): ResumeCommand {
  return { type: "resume" };
}

export function endCommand(): EndCommand {
  return { type: "end" };
}
