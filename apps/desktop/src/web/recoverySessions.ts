import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { deriveResumeProgress } from "../app/recovery.js";
import type {
  BrushShape,
  BrushSize,
  ColorMode,
  CommandCheckpoint,
  ResumePlan,
} from "../types.js";

export type RecoverySessionStatus =
  | "running"
  | "paused"
  | "recoverable"
  | "failed"
  | "completed"
  | "discarded";

export interface RecoveryProfileSummary {
  brushSize: BrushSize;
  brushShape: BrushShape;
  colorMode: ColorMode;
  templateId: string;
  templateLabel: string;
  imageScalePercent: number;
  imageOffsetXPercent: number;
  imageOffsetYPercent: number;
}

export interface RecoverySessionSerialOptions {
  baudRate: number;
  ackTimeoutMs: number;
  retries: number;
}

export interface RecoverySessionRecord {
  version: 1;
  jobId: string;
  status: RecoverySessionStatus;
  sourceLabel: string;
  commandsFilePath: string;
  createdAt: number;
  updatedAt: number;
  totalCommands: number;
  completedCommands: number;
  lastCompletedSegmentIndex: number | null;
  nextResumeSegmentIndex: number | null;
  nextResumeLabel: string | null;
  lastCheckpoint?: CommandCheckpoint | null;
  profileSummary: RecoveryProfileSummary;
  serialOptions: RecoverySessionSerialOptions;
  resumePlan: ResumePlan;
  error: string | null;
}

export interface RecoverySessionSummary {
  jobId: string;
  status: RecoverySessionStatus;
  sourceLabel: string;
  commandsFilePath: string;
  createdAt: number;
  updatedAt: number;
  totalCommands: number;
  completedCommands: number;
  lastCompletedSegmentIndex: number | null;
  nextResumeSegmentIndex: number | null;
  nextResumeLabel: string | null;
  lastCheckpoint?: CommandCheckpoint | null;
  profileSummary: RecoveryProfileSummary;
  error: string | null;
}

interface RecoverySessionCleanupOptions {
  now?: number;
  startup?: boolean;
}

export interface RecoveryCheckpointThrottleOptions {
  minIntervalMs?: number;
  minCommandDelta?: number;
  force?: boolean;
}

const DAY_IN_MS = 24 * 60 * 60 * 1_000;
const COMPLETED_SESSION_RETENTION_MS = 7 * DAY_IN_MS;
const FAILED_SESSION_RETENTION_MS = 14 * DAY_IN_MS;
const RECOVERABLE_SESSION_RETENTION_MS = 30 * DAY_IN_MS;
const DEFAULT_CHECKPOINT_INTERVAL_MS = 2_000;
const DEFAULT_CHECKPOINT_COMMAND_DELTA = 100;
const STALE_ACTIVE_SESSION_MESSAGE =
  "The previous drawing session ended unexpectedly. Re-enter the drawing page on your Switch and resume from the saved recovery point; the app will switch back to the saved brush automatically.";

function sanitizeLabelSegment(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .replace(/\.[^.]+$/u, "")
    .replace(/[^a-zA-Z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .toLowerCase();

  return normalized.length > 0 ? normalized.slice(0, 32) : "draw-job";
}

function createJobId(sourceLabel: string, now = new Date()): string {
  const timestamp = [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
    "-",
    String(now.getMilliseconds()).padStart(3, "0"),
  ].join("");
  const uniqueSuffix = randomBytes(3).toString("hex");

  return `${timestamp}-${uniqueSuffix}-${sanitizeLabelSegment(path.basename(sourceLabel))}`;
}

function findLatestCheckpoint(
  resumePlan: ResumePlan,
  completedCommands: number,
): CommandCheckpoint | null {
  const checkpoints = resumePlan.checkpoints;
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) {
    return null;
  }

  let latest: CommandCheckpoint | null = null;
  for (const cp of checkpoints) {
    if (cp.commandIndex <= completedCommands) {
      latest = cp;
    } else {
      break;
    }
  }
  return latest;
}

function toSummary(record: RecoverySessionRecord): RecoverySessionSummary {
  return {
    jobId: record.jobId,
    status: record.status,
    sourceLabel: record.sourceLabel,
    commandsFilePath: record.commandsFilePath,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    totalCommands: record.totalCommands,
    completedCommands: record.completedCommands,
    lastCompletedSegmentIndex: record.lastCompletedSegmentIndex,
    nextResumeSegmentIndex: record.nextResumeSegmentIndex,
    nextResumeLabel: record.nextResumeLabel,
    ...(record.lastCheckpoint !== undefined ? { lastCheckpoint: record.lastCheckpoint } : {}),
    profileSummary: record.profileSummary,
    error: record.error,
  };
}

export function applyRecoveryProgress(
  record: RecoverySessionRecord,
  completedCommands: number,
): RecoverySessionRecord {
  const progress = deriveResumeProgress(record.resumePlan, completedCommands, record.totalCommands);

  record.completedCommands = progress.completedCommands;
  record.lastCompletedSegmentIndex = progress.lastCompletedSegmentIndex;
  record.nextResumeSegmentIndex = progress.nextResumeSegmentIndex;
  record.nextResumeLabel = progress.nextResumeLabel;
  record.lastCheckpoint = findLatestCheckpoint(record.resumePlan, progress.completedCommands);
  record.updatedAt = Date.now();
  return record;
}

export function applyRecoveryStatus(
  record: RecoverySessionRecord,
  status: RecoverySessionStatus,
  error: string | null = null,
): RecoverySessionRecord {
  record.status = status;
  record.error = error;
  record.updatedAt = Date.now();
  return record;
}

interface ThrottleState {
  lastPersistedAt: number;
  lastPersistedCompleted: number;
  lastPersistedSegmentIndex: number | null;
}

export class RecoverySessionStore {
  private readonly writeQueues = new Map<string, Promise<void>>();
  private readonly throttleStates = new Map<string, ThrottleState>();
  private tmpFileCounter = 0;

  constructor(private readonly rootDirectory: string) {}

  get root(): string {
    return this.rootDirectory;
  }

  private resolveSessionPath(jobId: string, suffix: string): string {
    if (jobId.length === 0 || /[\\/]/u.test(jobId)) {
      throw new Error("Invalid recovery session id.");
    }

    const rootDirectory = path.resolve(this.rootDirectory);
    const filePath = path.resolve(rootDirectory, `${jobId}${suffix}`);

    if (filePath === rootDirectory || !filePath.startsWith(`${rootDirectory}${path.sep}`)) {
      throw new Error("Invalid recovery session id.");
    }

    return filePath;
  }

  private commandsFilePath(jobId: string): string {
    return this.resolveSessionPath(jobId, ".commands.txt");
  }

  private resumeFilePath(jobId: string): string {
    return this.resolveSessionPath(jobId, ".resume.json");
  }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.rootDirectory, { recursive: true });
  }

  private async atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
    await this.ensureRoot();
    this.tmpFileCounter += 1;
    const tmpPath = `${targetPath}.${process.pid}.${this.tmpFileCounter}.tmp`;
    try {
      await writeFile(tmpPath, content, "utf8");
      await rename(tmpPath, targetPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private enqueueJobWrite(jobId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.writeQueues.get(jobId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task);
    const tracked = next.finally(() => {
      if (this.writeQueues.get(jobId) === tracked) {
        this.writeQueues.delete(jobId);
      }
    });
    this.writeQueues.set(jobId, tracked);
    return tracked;
  }

  private shouldRemoveExpiredSession(record: RecoverySessionRecord, now: number): boolean {
    const lastUpdatedAt = Math.max(record.updatedAt, record.createdAt);
    const ageMs = Math.max(0, now - lastUpdatedAt);

    switch (record.status) {
      case "completed":
        return ageMs >= COMPLETED_SESSION_RETENTION_MS;
      case "failed":
        return ageMs >= FAILED_SESSION_RETENTION_MS;
      case "paused":
      case "recoverable":
        return ageMs >= RECOVERABLE_SESSION_RETENTION_MS;
      default:
        return false;
    }
  }

  private async removeSessionFiles(jobId: string): Promise<void> {
    this.throttleStates.delete(jobId);
    await this.enqueueJobWrite(jobId, async () => {
      await Promise.all([
        rm(this.resumeFilePath(jobId), { force: true }),
        rm(this.commandsFilePath(jobId), { force: true }),
      ]);
    });
  }

  async cleanupSessions(options: RecoverySessionCleanupOptions = {}): Promise<void> {
    await this.ensureRoot();
    const now = options.now ?? Date.now();
    const entries = await readdir(this.rootDirectory, { withFileTypes: true });
    const resumeEntries = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".resume.json"));
    const commandEntries = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".commands.txt"));
    const tempEntries = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".tmp"));
    const resumeJobIds = new Set(
      resumeEntries.map((entry) => entry.name.slice(0, -".resume.json".length)),
    );

    // Clean orphaned atomic write temp files from prior crashes.
    for (const entry of tempEntries) {
      if (options.startup) {
        await rm(path.join(this.rootDirectory, entry.name), { force: true });
      }
    }

    for (const entry of commandEntries) {
      const jobId = entry.name.slice(0, -".commands.txt".length);

      if (!resumeJobIds.has(jobId)) {
        await rm(path.join(this.rootDirectory, entry.name), { force: true });
      }
    }

    for (const entry of resumeEntries) {
      const jobId = entry.name.slice(0, -".resume.json".length);
      const commandsFilePath = this.commandsFilePath(jobId);
      let record: RecoverySessionRecord;

      try {
        const content = await readFile(path.join(this.rootDirectory, entry.name), "utf8");
        record = JSON.parse(content) as RecoverySessionRecord;
      } catch {
        continue;
      }

      try {
        await readFile(commandsFilePath, "utf8");
      } catch {
        await rm(path.join(this.rootDirectory, entry.name), { force: true });
        continue;
      }

      let shouldPersistRecord = false;

      if (
        options.startup &&
        (record.status === "running" || record.status === "paused")
      ) {
        record.status = "recoverable";
        record.error = record.error ?? STALE_ACTIVE_SESSION_MESSAGE;
        record.updatedAt = now;
        shouldPersistRecord = true;
      }

      if (this.shouldRemoveExpiredSession(record, now)) {
        await this.removeSessionFiles(jobId);
        continue;
      }

      if (shouldPersistRecord) {
        await this.writeSession(record);
      }
    }
  }

  async createSession(input: {
    commands: string[];
    resumePlan: ResumePlan;
    sourceLabel: string;
    profileSummary: RecoveryProfileSummary;
    serialOptions: RecoverySessionSerialOptions;
  }): Promise<RecoverySessionRecord> {
    await this.cleanupSessions();
    await this.ensureRoot();
    const now = Date.now();
    const jobId = createJobId(input.sourceLabel, new Date(now));
    const commandsFilePath = this.commandsFilePath(jobId);
    const progress = deriveResumeProgress(input.resumePlan, 0, input.commands.length);
    const record: RecoverySessionRecord = {
      version: 1,
      jobId,
      status: "running",
      sourceLabel: input.sourceLabel,
      commandsFilePath,
      createdAt: now,
      updatedAt: now,
      totalCommands: input.commands.length,
      completedCommands: progress.completedCommands,
      lastCompletedSegmentIndex: progress.lastCompletedSegmentIndex,
      nextResumeSegmentIndex: progress.nextResumeSegmentIndex,
      nextResumeLabel: progress.nextResumeLabel,
      lastCheckpoint: findLatestCheckpoint(input.resumePlan, progress.completedCommands),
      profileSummary: input.profileSummary,
      serialOptions: input.serialOptions,
      resumePlan: input.resumePlan,
      error: null,
    };

    await this.atomicWriteUtf8(commandsFilePath, `${input.commands.join("\n")}\n`);
    await this.writeSession(record);
    this.throttleStates.set(jobId, {
      lastPersistedAt: now,
      lastPersistedCompleted: record.completedCommands,
      lastPersistedSegmentIndex: record.lastCompletedSegmentIndex,
    });
    return record;
  }

  async writeSession(record: RecoverySessionRecord): Promise<void> {
    const targetPath = this.resumeFilePath(record.jobId);
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    const now = Date.now();
    this.throttleStates.set(record.jobId, {
      lastPersistedAt: now,
      lastPersistedCompleted: record.completedCommands,
      lastPersistedSegmentIndex: record.lastCompletedSegmentIndex,
    });
    await this.enqueueJobWrite(record.jobId, async () => {
      await this.atomicWriteUtf8(targetPath, serialized);
    });
  }

  /**
   * Throttled non-blocking progress persistence: writes at most once every `minIntervalMs` (2s)
   * OR `minCommandDelta` (100 cmds) OR when crossing a segment boundary / final command.
   */
  async scheduleProgressWrite(
    record: RecoverySessionRecord,
    options: RecoveryCheckpointThrottleOptions = {},
  ): Promise<boolean> {
    const minIntervalMs = options.minIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
    const minCommandDelta = options.minCommandDelta ?? DEFAULT_CHECKPOINT_COMMAND_DELTA;
    const now = Date.now();
    const state = this.throttleStates.get(record.jobId);
    const crossedSegment =
      state !== undefined && state.lastPersistedSegmentIndex !== record.lastCompletedSegmentIndex;
    const reachedEnd = record.completedCommands >= record.totalCommands;
    const commandDelta = state
      ? Math.abs(record.completedCommands - state.lastPersistedCompleted)
      : minCommandDelta;
    const elapsedMs = state ? now - state.lastPersistedAt : minIntervalMs;

    if (
      !options.force &&
      !crossedSegment &&
      !reachedEnd &&
      commandDelta < minCommandDelta &&
      elapsedMs < minIntervalMs
    ) {
      return false;
    }

    await this.writeSession(record);
    return true;
  }

  async flushSession(record: RecoverySessionRecord): Promise<void> {
    await this.writeSession(record);
  }

  async loadSession(jobId: string): Promise<RecoverySessionRecord> {
    const pending = this.writeQueues.get(jobId);
    if (pending) {
      await pending.catch(() => undefined);
    }
    const content = await readFile(this.resumeFilePath(jobId), "utf8");
    return JSON.parse(content) as RecoverySessionRecord;
  }

  async loadCommands(jobId: string): Promise<string[]> {
    const content = await readFile(this.commandsFilePath(jobId), "utf8");
    return content
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async listSessions(): Promise<RecoverySessionSummary[]> {
    if (this.writeQueues.size > 0) {
      await Promise.allSettled([...this.writeQueues.values()]);
    }
    await this.cleanupSessions();
    await this.ensureRoot();
    const entries = await readdir(this.rootDirectory, { withFileTypes: true });
    const records: RecoverySessionSummary[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".resume.json")) {
        continue;
      }

      try {
        const content = await readFile(path.join(this.rootDirectory, entry.name), "utf8");
        records.push(toSummary(JSON.parse(content) as RecoverySessionRecord));
      } catch {
        // Ignore corrupted recovery files so one bad file does not block the UI.
      }
    }

    return records.sort((left, right) => {
      if (right.updatedAt !== left.updatedAt) {
        return right.updatedAt - left.updatedAt;
      }

      return right.createdAt - left.createdAt;
    });
  }

  async discardSession(jobId: string): Promise<void> {
    await this.removeSessionFiles(jobId);
  }
}

export function summarizeRecoverySession(record: RecoverySessionRecord): RecoverySessionSummary {
  return toSummary(record);
}
