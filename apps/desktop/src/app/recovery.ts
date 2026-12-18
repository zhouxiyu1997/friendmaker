import { buildBrushSwitchCommands } from "../brushBehavior.js";
import { moveCommand } from "../protocol/commands.js";
import { serializeCommand, serializeCommands } from "../protocol/serializer.js";
import type {
  CommandCheckpoint,
  ResumePlan,
  ResumeSegment,
} from "../types.js";

export interface ResumeProgressSnapshot {
  completedCommands: number;
  lastCompletedSegmentIndex: number | null;
  nextResumeSegmentIndex: number | null;
  nextResumeLabel: string | null;
}

export interface RecoveryExecutionPlan {
  commands: string[];
  progressMap: number[];
  resumeSegment: ResumeSegment;
  resumedFromCompletedCommands: number;
  resumedCheckpoint?: CommandCheckpoint | null;
}

function clampCompletedCommands(value: number, totalCommands: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.min(totalCommands, Math.floor(value)));
}

export function deriveResumeProgress(
  resumePlan: ResumePlan,
  completedCommands: number,
  totalCommands: number,
): ResumeProgressSnapshot {
  const normalizedCompletedCommands = clampCompletedCommands(completedCommands, totalCommands);
  let lastCompletedSegmentIndex: number | null = null;
  let nextResumeSegment: ResumeSegment | null = null;

  for (const segment of resumePlan.segments) {
    if (normalizedCompletedCommands >= segment.commandEndExclusive) {
      lastCompletedSegmentIndex = segment.segmentIndex;
      continue;
    }

    nextResumeSegment = segment;
    break;
  }

  return {
    completedCommands: normalizedCompletedCommands,
    lastCompletedSegmentIndex,
    nextResumeSegmentIndex: nextResumeSegment?.segmentIndex ?? null,
    nextResumeLabel: nextResumeSegment?.label ?? null,
  };
}

export function getResumeSegmentByIndex(
  resumePlan: ResumePlan,
  segmentIndex: number | null,
): ResumeSegment | null {
  if (segmentIndex === null) {
    return null;
  }

  return resumePlan.segments.find((segment) => segment.segmentIndex === segmentIndex) ?? null;
}

export function getNextResumeSegment(
  resumePlan: ResumePlan,
  completedCommands: number,
  totalCommands: number,
): ResumeSegment | null {
  const progress = deriveResumeProgress(resumePlan, completedCommands, totalCommands);
  return getResumeSegmentByIndex(resumePlan, progress.nextResumeSegmentIndex);
}

export function getLastCompletedResumeSegmentIndex(
  resumePlan: ResumePlan,
  completedCommands: number,
  totalCommands: number,
): number | null {
  return deriveResumeProgress(resumePlan, completedCommands, totalCommands).lastCompletedSegmentIndex;
}

export function buildRecoveryExecutionPlan(input: {
  commands: string[];
  resumePlan: ResumePlan;
  completedCommands: number;
}): RecoveryExecutionPlan {
  const { commands, resumePlan } = input;
  const progress = deriveResumeProgress(resumePlan, input.completedCommands, commands.length);
  const resumeSegment = getResumeSegmentByIndex(resumePlan, progress.nextResumeSegmentIndex);

  if (!resumeSegment) {
    throw new Error("No recoverable drawing segment remains.");
  }

  const resumedFromCompletedCommands =
    progress.lastCompletedSegmentIndex === null
      ? 0
      : (resumePlan.segments[progress.lastCompletedSegmentIndex]?.commandEndExclusive ?? 0);
  const firstTailCommandIndex = resumeSegment.bodyStartCommandIndex;
  const prefixCommands = [
    resumePlan.inputConfigCommand,
    ...resumeSegment.resumePrefixCommands,
  ];
  const dx = resumeSegment.firstCanvasPosition.x - resumePlan.initialCursor.x;
  const dy = resumeSegment.firstCanvasPosition.y - resumePlan.initialCursor.y;

  if (dx !== 0 || dy !== 0) {
    prefixCommands.push(serializeCommand(moveCommand(dx, dy)));
  }

  const originalTail = commands.slice(firstTailCommandIndex);
  const progressMap = [
    ...Array.from({ length: prefixCommands.length }, () => resumedFromCompletedCommands),
    ...originalTail.map((_, index) => firstTailCommandIndex + index + 1),
  ];

  return {
    commands: [...prefixCommands, ...originalTail],
    progressMap,
    resumeSegment,
    resumedFromCompletedCommands,
    resumedCheckpoint: null,
  };
}

// Backward-compatible alias matching shared contract #10 Section 3.
export function createResumePlan(input: {
  commands: string[];
  resumePlan: ResumePlan;
  completedCommands: number;
}): RecoveryExecutionPlan {
  return buildRecoveryExecutionPlan(input);
}

function stripLeadingBrushSetup(prefixCommands: readonly string[]): string[] {
  // Brush setup prefix starts with "BTN X" and ends at the exit settle "W <ms>"
  // immediately following the third "BTN A". Strip it so command-level recovery can
  // insert the exact brush active at the resumed checkpoint without duplicating setup.
  if (prefixCommands[0] !== "BTN X") {
    return [...prefixCommands];
  }

  let aCount = 0;
  for (let i = 0; i < prefixCommands.length; i += 1) {
    if (prefixCommands[i] === "BTN A") {
      aCount += 1;
      if (aCount === 3) {
        const nextCmd = prefixCommands[i + 1];
        const endIdx = nextCmd && /^W\s+\d+$/u.test(nextCmd) ? i + 2 : i + 1;
        return prefixCommands.slice(endIdx);
      }
    }
  }

  return [...prefixCommands];
}

export function createCommandLevelResumePlan(input: {
  commands: string[];
  resumePlan: ResumePlan;
  completedCommands: number;
  checkpoints?: CommandCheckpoint[];
  brushExitSettleMs?: number;
}): RecoveryExecutionPlan {
  const { commands, resumePlan } = input;
  const normalizedCompleted = clampCompletedCommands(input.completedCommands, commands.length);
  const checkpoints = input.checkpoints ?? resumePlan.checkpoints ?? [];
  const progress = deriveResumeProgress(resumePlan, normalizedCompleted, commands.length);
  const resumeSegment = getResumeSegmentByIndex(resumePlan, progress.nextResumeSegmentIndex);

  if (!resumeSegment) {
    throw new Error("No recoverable drawing segment remains.");
  }

  if (checkpoints.length === 0 || normalizedCompleted <= resumeSegment.bodyStartCommandIndex) {
    return buildRecoveryExecutionPlan(input);
  }

  // Pick the latest checkpoint strictly inside the current unfinished segment that is
  // at or before `normalizedCompleted` (never skipping any uncompleted command!).
  let targetCheckpoint: CommandCheckpoint | null = null;
  for (const cp of checkpoints) {
    if (cp.commandIndex < resumeSegment.bodyStartCommandIndex) {
      continue;
    }
    if (cp.commandIndex >= resumeSegment.commandEndExclusive) {
      break;
    }
    if (cp.commandIndex <= normalizedCompleted) {
      targetCheckpoint = cp;
    } else {
      break;
    }
  }

  if (!targetCheckpoint || targetCheckpoint.commandIndex <= resumeSegment.bodyStartCommandIndex) {
    return buildRecoveryExecutionPlan(input);
  }

  const needsBrushSetup = !(
    targetCheckpoint.brushSize === 7 && targetCheckpoint.brushShape === "round"
  );
  const brushCommands = needsBrushSetup
    ? serializeCommands(
        buildBrushSwitchCommands(
          {
            brushSize: targetCheckpoint.brushSize,
            brushShape: targetCheckpoint.brushShape,
          },
          {
            assumePickerResetsToDefault: true,
            ...(input.brushExitSettleMs !== undefined
              ? { exitSettleMs: input.brushExitSettleMs }
              : {}),
          },
        ),
      )
    : [];
  const colorCommands = stripLeadingBrushSetup(resumeSegment.resumePrefixCommands);
  const prefixCommands = [
    resumePlan.inputConfigCommand,
    ...brushCommands,
    ...colorCommands,
  ];

  const dx = targetCheckpoint.cursorX - resumePlan.initialCursor.x;
  const dy = targetCheckpoint.cursorY - resumePlan.initialCursor.y;
  if (dx !== 0 || dy !== 0) {
    prefixCommands.push(serializeCommand(moveCommand(dx, dy)));
  }

  const firstTailCommandIndex = targetCheckpoint.commandIndex;
  const originalTail = commands.slice(firstTailCommandIndex);
  const progressMap = [
    ...Array.from({ length: prefixCommands.length }, () => firstTailCommandIndex),
    ...originalTail.map((_, index) => firstTailCommandIndex + index + 1),
  ];

  return {
    commands: [...prefixCommands, ...originalTail],
    progressMap,
    resumeSegment,
    resumedFromCompletedCommands: firstTailCommandIndex,
    resumedCheckpoint: targetCheckpoint,
  };
}
