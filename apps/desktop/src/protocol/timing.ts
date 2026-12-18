export interface InputTiming {
  buttonPressMs: number;
  inputDelayMs: number;
  homeMs: number;
  menuPressMs?: number;
  menuInputDelayMs?: number;
  fastPalette?: boolean;
}

export const DEFAULT_SAFE_INPUT_TIMING: InputTiming = {
  buttonPressMs: 100,
  inputDelayMs: 100,
  homeMs: 1800,
};

export const TIMING_PRESETS = {
  conservative: {
    buttonPressMs: 65,
    inputDelayMs: 45,
    homeMs: 1800,
    menuPressMs: 90,
    menuInputDelayMs: 150,
  },
  balanced: {
    buttonPressMs: 24,
    inputDelayMs: 21,
    homeMs: 1800,
    menuPressMs: 40,
    menuInputDelayMs: 45,
  },
  turbo: {
    buttonPressMs: 18,
    inputDelayMs: 18,
    homeMs: 1800,
    menuPressMs: 32,
    menuInputDelayMs: 36,
  },
} as const;

export const HID_REPEAT_INTERVAL_MS = 16;

export const DEFAULT_FILL_TIMING = {
  switchSettleMs: 650,
  fillSettleMs: 600,
  returnSettleMs: 650,
  useSubmenu: false,
} as const;

export const FILL_RELIABLE_PRESS_MS = 100;

export interface ParsedFillCommand {
  switchSettleMs: number;
  fillSettleMs: number;
  returnSettleMs: number;
  useSubmenu: boolean;
}

export function parseFillCommand(command: string): ParsedFillCommand | null {
  const trimmed = command.trim();
  if (trimmed === "FILL") {
    return { ...DEFAULT_FILL_TIMING };
  }

  const match = /^FILL\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+([01]))?$/u.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) {
    return null;
  }

  const switchSettleMs = Number.parseInt(match[1], 10);
  const fillSettleMs = Number.parseInt(match[2], 10);
  const returnSettleMs = Number.parseInt(match[3], 10);
  const useSubmenu = match[4] === "1";

  if (
    !Number.isSafeInteger(switchSettleMs) ||
    switchSettleMs < 100 ||
    switchSettleMs > 3000 ||
    !Number.isSafeInteger(fillSettleMs) ||
    fillSettleMs < 100 ||
    fillSettleMs > 5000 ||
    !Number.isSafeInteger(returnSettleMs) ||
    returnSettleMs < 100 ||
    returnSettleMs > 3000
  ) {
    return null;
  }

  return {
    switchSettleMs,
    fillSettleMs,
    returnSettleMs,
    useSubmenu,
  };
}

export function estimateFillCommandDurationMs(
  params: Partial<ParsedFillCommand> = {},
  timing?: InputTiming,
): number {
  const switchSettleMs = params.switchSettleMs ?? DEFAULT_FILL_TIMING.switchSettleMs;
  const fillSettleMs = params.fillSettleMs ?? DEFAULT_FILL_TIMING.fillSettleMs;
  const returnSettleMs = params.returnSettleMs ?? DEFAULT_FILL_TIMING.returnSettleMs;
  const useSubmenu = params.useSubmenu ?? DEFAULT_FILL_TIMING.useSubmenu;

  const menuPressMs = timing?.menuPressMs ?? 90;
  const menuDelayMs = timing?.menuInputDelayMs ?? 150;
  const menuStepMs = menuPressMs + menuDelayMs;

  // Step 1: X -> LEFT -> (useSubmenu ? X + A : A) + switchSettleMs
  const switchNavSteps = useSubmenu ? 4 : 3;
  // Step 2: reliable 100ms A fill tap + menuDelayMs + fillSettleMs
  const fillPressTotalMs = FILL_RELIABLE_PRESS_MS + menuDelayMs + fillSettleMs;
  // Step 3: X -> RIGHT -> A + returnSettleMs
  const returnNavSteps = 3;

  return (
    switchNavSteps * menuStepMs +
    switchSettleMs +
    fillPressTotalMs +
    returnNavSteps * menuStepMs +
    returnSettleMs
  );
}

export function parseInputConfigCommand(command: string): InputTiming | null {
  const match = /^CFG\s+INPUT\s+(\d+)\s+(\d+)\s+(\d+)$/u.exec(command.trim());

  if (!match?.[1] || !match[2] || !match[3]) {
    return null;
  }

  const buttonPressMs = Number.parseInt(match[1], 10);
  const inputDelayMs = Number.parseInt(match[2], 10);
  const homeMs = Number.parseInt(match[3], 10);

  if (
    !Number.isSafeInteger(buttonPressMs) ||
    !Number.isSafeInteger(inputDelayMs) ||
    !Number.isSafeInteger(homeMs)
  ) {
    return null;
  }

  return {
    buttonPressMs,
    inputDelayMs,
    homeMs,
  };
}

export function parseTimingCommand(
  command: string,
  fallbackHomeMs = DEFAULT_SAFE_INPUT_TIMING.homeMs,
): InputTiming | null {
  const match = /^T\s+(\d+)\s+(\d+)(?:\s+(\d+)\s+(\d+))?$/u.exec(command.trim());

  if (!match?.[1] || !match[2]) {
    return null;
  }

  const buttonPressMs = Number.parseInt(match[1], 10);
  const inputDelayMs = Number.parseInt(match[2], 10);
  const menuPressMs = match[3] ? Number.parseInt(match[3], 10) : undefined;
  const menuInputDelayMs = match[4] ? Number.parseInt(match[4], 10) : undefined;

  if (
    !Number.isSafeInteger(buttonPressMs) ||
    !Number.isSafeInteger(inputDelayMs) ||
    buttonPressMs < 16 ||
    buttonPressMs > 1000 ||
    inputDelayMs < 16 ||
    inputDelayMs > 1000
  ) {
    return null;
  }

  if (
    (menuPressMs !== undefined && (!Number.isSafeInteger(menuPressMs) || menuPressMs < 24 || menuPressMs > 500)) ||
    (menuInputDelayMs !== undefined &&
      (!Number.isSafeInteger(menuInputDelayMs) || menuInputDelayMs < 24 || menuInputDelayMs > 500))
  ) {
    return null;
  }

  return {
    buttonPressMs,
    inputDelayMs,
    homeMs: fallbackHomeMs,
    ...(menuPressMs !== undefined ? { menuPressMs } : {}),
    ...(menuInputDelayMs !== undefined ? { menuInputDelayMs } : {}),
  };
}

export function isControllerInputReportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /controller input report failed/iu.test(message);
}

export function formatControllerInputFailureMessage(message: string): string {
  if (!/controller input report failed/iu.test(message)) {
    return message;
  }

  return `${message} Please reconnect the controller or switch to slower input timing before retrying.`;
}
