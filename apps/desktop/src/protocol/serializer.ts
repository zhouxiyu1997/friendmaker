import type { DrawCommand } from "./commands.js";

export function serializeCommand(command: DrawCommand): string {
  switch (command.type) {
    case "inputConfig":
      return `CFG INPUT ${command.buttonPressMs} ${command.inputDelayMs} ${command.homeMs}`;
    case "timing":
      if (command.menuPressDuration !== undefined && command.menuInputDelay !== undefined) {
        return `T ${command.buttonPressMs} ${command.inputDelayMs} ${command.menuPressDuration} ${command.menuInputDelay}`;
      }
      return `T ${command.buttonPressMs} ${command.inputDelayMs}`;
    case "home":
      return "H";
    case "move":
      if (command.mode === "diagonal") {
        return `M ${command.dx} ${command.dy} D`;
      }
      if (command.mode === "hold") {
        return `M ${command.dx} ${command.dy} H`;
      }
      return `M ${command.dx} ${command.dy}`;
    case "stick":
      return `STICK ${command.x} ${command.y} ${command.ms}`;
    case "line":
      return command.stride && command.stride > 1
        ? `L ${command.dx} ${command.dy} ${command.stride}`
        : `L ${command.dx} ${command.dy}`;
    case "poly":
      return `POLY ${command.segments.map((segment) => `${segment.dir}${segment.steps}`).join(" ")}`;
    case "draw":
      return "P";
    case "press":
      return `BTN ${command.button}`;
    case "color":
      return `C ${command.index}`;
    case "basicPaletteReset":
      return "BC RESET";
    case "paletteConfig":
      return `PC ${command.slot} ${command.colorHex}`;
    case "basicPaletteConfig":
      return `BC ${command.slot} ${command.row} ${command.col}`;
    case "wait":
      return `W ${command.ms}`;
    case "pause":
      return "S";
    case "resume":
      return "R";
    case "end":
      return "E";
    default:
      throw new Error(`Unknown command: ${JSON.stringify(command)}`);
  }
}

export function serializeCommands(commands: DrawCommand[]): string[] {
  return commands.map(serializeCommand);
}
