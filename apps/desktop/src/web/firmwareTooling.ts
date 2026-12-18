import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

import { extract } from "tar";

const PLATFORMIO_INSTALLER_COMMIT = "7d1203d1a6d075a2cb560295888e23bc43c12abb";
const PLATFORMIO_INSTALLER_SHA256 = "068d5dca983b22ed36a00dea7d42e58b646f0ac495885892f5746357f39a0470";
const PLATFORMIO_INSTALLER_URL =
  `https://raw.githubusercontent.com/platformio/platformio-core-installer/${PLATFORMIO_INSTALLER_COMMIT}/get-platformio.py`;
const MAX_INSTALL_LOG_LINES = 400;
const PLATFORMIO_REQUIRED_PYPARSING_VERSION = "2.2.1";
const PLATFORMIO_REQUIRED_PIP_PACKAGES = [
  "idf-component-manager",
  "kconfiglib",
  "future",
] as const;
const PLATFORMIO_REQUIRED_PYTHON_MODULES = [
  "idf_component_manager",
  "kconfiglib",
  "future",
] as const;

type ToolingSource = "saved" | "app-local" | "env" | "home" | "path";
type InstallStatus = "idle" | "running" | "completed" | "failed";

interface PythonRuntimeAsset {
  system: string;
  url: string;
  sha256: string;
}

const PYTHON_RUNTIME_ASSETS: Record<string, PythonRuntimeAsset> = {
  "darwin-arm64": {
    system: "darwin-arm64",
    url: "https://github.com/astral-sh/python-build-standalone/releases/download/20260414/cpython-3.12.13+20260414-aarch64-apple-darwin-install_only_stripped.tar.gz",
    sha256: "38f71c324ae14ee5ef844c62e06b6faa5ba3040c898b4c1d03b8b6e88794356b",
  },
  "darwin-x64": {
    system: "darwin-x64",
    url: "https://github.com/astral-sh/python-build-standalone/releases/download/20260414/cpython-3.12.13+20260414-x86_64-apple-darwin-install_only_stripped.tar.gz",
    sha256: "bf9e2eb4834272cae196e4a8473d48f15878114cedbc278fe53cd85ab28dc0ed",
  },
  "win32-x64": {
    system: "win32-x64",
    url: "https://github.com/astral-sh/python-build-standalone/releases/download/20260414/cpython-3.12.13+20260414-x86_64-pc-windows-msvc-install_only_stripped.tar.gz",
    sha256: "d785d2e901a8194dcdb8c23c2b37a46ed84fdc04e87398dc5b832644330de71e",
  },
};

export interface ToolingConfig {
  platformioExe?: string;
  platformioCoreDir?: string;
  pythonExe?: string;
  pythonRoot?: string;
}

export interface ToolingExecutableStatus {
  available: boolean;
  path: string | null;
  source: ToolingSource | null;
}

export interface PythonToolingStatus extends ToolingExecutableStatus {
  runtimeSupported: boolean;
  runtimeSystem: string | null;
}

export interface ToolingInstallSnapshot {
  status: InstallStatus;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  platformIoExe: string | null;
  lineOffset: number;
  totalLineCount: number;
  lines: string[];
}

export interface FirmwareToolingInfo {
  platformIo: ToolingExecutableStatus;
  python: PythonToolingStatus;
  install: ToolingInstallSnapshot;
}

interface PlatformIoPythonTarget {
  kind: "penv" | "espidf";
  label: string;
  pythonPath: string;
}

interface PlatformIoPythonDependencyStatus {
  missingModules: string[];
  pyparsingVersion: string | null;
}

type PlatformIoPythonProbeState = "ready" | "missing" | "probe_failed";

export interface PlatformIoPythonDependencyProbe {
  state: PlatformIoPythonProbeState;
  missingModules: string[];
  pyparsingVersion: string | null;
  probeError: string | null;
}

interface PlatformIoCompatibilityResult {
  checked: number;
  repaired: number;
  targets: string[];
}

interface PlatformIoCompatibilityHooks {
  collectTargets: typeof collectPlatformIoPythonTargets;
  inspectDependencies: (
    pythonPath: string,
    options?: { env?: NodeJS.ProcessEnv },
  ) => PlatformIoPythonDependencyProbe | Promise<PlatformIoPythonDependencyProbe>;
  repairDependencies: typeof repairPlatformIoPythonDependencies;
}

interface ResolvedExecutable extends ToolingExecutableStatus {
  path: string | null;
}

interface ResolvedPython extends PythonToolingStatus {
  path: string | null;
}

interface FirmwareToolingManagerOptions {
  appDataRoot: string;
  initialConfig?: ToolingConfig;
  compatibilityHooks?: Partial<PlatformIoCompatibilityHooks>;
}

function createIdleInstallState(): ToolingInstallSnapshot {
  return {
    status: "idle",
    startedAt: null,
    finishedAt: null,
    error: null,
    platformIoExe: null,
    lineOffset: 0,
    totalLineCount: 0,
    lines: [],
  };
}

function compactConfig(config: ToolingConfig): ToolingConfig {
  return Object.fromEntries(
    Object.entries(config).filter(([, value]) => typeof value === "string" && value.length > 0),
  ) as ToolingConfig;
}

function getPythonRuntimeAsset(): PythonRuntimeAsset | null {
  const key = `${process.platform}-${process.arch}`;
  return PYTHON_RUNTIME_ASSETS[key] ?? null;
}

function runCaptureAsync(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timeoutMs = options.timeoutMs ?? 15_000;

    const child = spawn(command, args, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const finish = (result: { status: number | null; stdout: string; stderr: string; error?: Error }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ status: null, stdout, stderr, error: new Error(`Process timed out after ${timeoutMs}ms`) });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      finish({ status: null, stdout, stderr, error });
    });
    child.on("close", (status) => {
      finish({ status, stdout, stderr });
    });
  });
}

async function findOnPathAsync(commands: string[]): Promise<string | null> {
  const lookup = process.platform === "win32" ? "where" : "which";

  for (const command of commands) {
    const result = await runCaptureAsync(lookup, [command], { timeoutMs: 5_000 });
    if (result.status !== 0) {
      continue;
    }

    const resolvedPath = result.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0);

    if (resolvedPath) {
      return resolvedPath;
    }
  }

  return null;
}

async function isPythonExecutableAsync(candidate: string): Promise<boolean> {
  if (!existsSync(candidate)) {
    return false;
  }

  const result = await runCaptureAsync(candidate, ["--version"], { timeoutMs: 5_000 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return result.status === 0 && /^Python 3\./u.test(output.trim());
}

function hasWhitespace(value: string): boolean {
  return /\s/u.test(value);
}

function getPlatformIoCandidates(config: ToolingConfig, appLocalCoreDir: string): string[] {
  return [
    config.platformioExe,
    process.env.PLATFORMIO_BIN,
    path.join(appLocalCoreDir, "penv", "bin", "pio"),
    path.join(appLocalCoreDir, "penv", "bin", "platformio"),
    path.join(appLocalCoreDir, "penv", "Scripts", "pio.exe"),
    path.join(appLocalCoreDir, "penv", "Scripts", "platformio.exe"),
    path.join(os.homedir(), ".platformio", "penv", "bin", "pio"),
    path.join(os.homedir(), ".platformio", "penv", "Scripts", "pio.exe"),
    path.join(os.homedir(), ".platformio", "penv", "Scripts", "platformio.exe"),
    path.join(os.homedir(), ".local", "bin", "pio"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

function getPythonCandidates(config: ToolingConfig, appLocalPythonRoot: string): string[] {
  return [
    config.pythonExe,
    process.env.PYTHON_BIN,
    path.join(appLocalPythonRoot, "python", "bin", "python3"),
    path.join(appLocalPythonRoot, "python", "bin", "python"),
    path.join(appLocalPythonRoot, "python", "python.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

function getVirtualEnvPythonCandidates(virtualEnvRoot: string): string[] {
  return process.platform === "win32"
    ? [path.join(virtualEnvRoot, "Scripts", "python.exe")]
    : [
        path.join(virtualEnvRoot, "bin", "python3"),
        path.join(virtualEnvRoot, "bin", "python"),
      ];
}

function getVirtualEnvPythonPath(virtualEnvRoot: string): string | null {
  return getVirtualEnvPythonCandidates(virtualEnvRoot).find((candidate) => existsSync(candidate)) ?? null;
}

function getPlatformIoVirtualEnvRoot(platformIoPath: string): string | null {
  const executableName = path.basename(platformIoPath).toLowerCase();
  if (
    executableName !== "pio" &&
    executableName !== "pio.exe" &&
    executableName !== "platformio" &&
    executableName !== "platformio.exe"
  ) {
    return null;
  }

  const executableDir = path.dirname(platformIoPath);
  const virtualEnvDirName = path.basename(executableDir).toLowerCase();
  if (virtualEnvDirName !== "bin" && virtualEnvDirName !== "scripts") {
    return null;
  }

  return path.dirname(executableDir);
}

export async function collectPlatformIoPythonTargets(platformIoPath: string): Promise<PlatformIoPythonTarget[]> {
  const virtualEnvRoot = getPlatformIoVirtualEnvRoot(platformIoPath);
  if (!virtualEnvRoot) {
    return [];
  }

  const targets: PlatformIoPythonTarget[] = [];
  const penvPython = getVirtualEnvPythonPath(virtualEnvRoot);
  if (penvPython) {
    targets.push({
      kind: "penv",
      label: "PlatformIO penv",
      pythonPath: penvPython,
    });
  }

  let entries: string[] = [];
  try {
    entries = (await readdir(virtualEnvRoot))
      .filter((entry) => entry.startsWith(".espidf-"))
      .sort((left, right) => left.localeCompare(right));
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    const pythonPath = getVirtualEnvPythonPath(path.join(virtualEnvRoot, entry));
    if (!pythonPath) {
      continue;
    }

    targets.push({
      kind: "espidf",
      label: entry,
      pythonPath,
    });
  }

  return targets;
}

function toPlatformIoPythonDependencyProbe(
  status: PlatformIoPythonDependencyStatus,
  probeError: string | null = null,
): PlatformIoPythonDependencyProbe {
  if (probeError) {
    return {
      state: "probe_failed",
      missingModules: status.missingModules,
      pyparsingVersion: status.pyparsingVersion,
      probeError,
    };
  }

  return {
    state:
      status.missingModules.length === 0 &&
      status.pyparsingVersion === PLATFORMIO_REQUIRED_PYPARSING_VERSION
        ? "ready"
        : "missing",
    missingModules: status.missingModules,
    pyparsingVersion: status.pyparsingVersion,
    probeError: null,
  };
}

function createPlatformIoPythonDependencyProbeFailure(
  probeError: string,
  status?: PlatformIoPythonDependencyStatus | null,
): PlatformIoPythonDependencyProbe {
  return {
    state: "probe_failed",
    missingModules: status?.missingModules ?? [],
    pyparsingVersion: status?.pyparsingVersion ?? null,
    probeError: probeError.trim() || "probe failed",
  };
}

export function parsePlatformIoPythonDependencyProbe(
  rawStatus: string,
): PlatformIoPythonDependencyProbe | null {
  try {
    const parsed = JSON.parse(rawStatus) as {
      missingModules?: unknown;
      pyparsingVersion?: unknown;
      probeError?: unknown;
    };
    if (!Array.isArray(parsed.missingModules)) {
      return null;
    }

    const status: PlatformIoPythonDependencyStatus = {
      missingModules: parsed.missingModules.filter((value): value is string => typeof value === "string"),
      pyparsingVersion:
        typeof parsed.pyparsingVersion === "string" && parsed.pyparsingVersion.length > 0
          ? parsed.pyparsingVersion
          : null,
    };
    const probeError =
      typeof parsed.probeError === "string" && parsed.probeError.trim().length > 0
        ? parsed.probeError.trim()
        : null;

    return probeError
      ? createPlatformIoPythonDependencyProbeFailure(probeError, status)
      : toPlatformIoPythonDependencyProbe(status);
  } catch {
    return null;
  }
}

function summarizePlatformIoPythonProbeFailure(result: {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}): string {
  if (result.error) {
    return result.error.message;
  }

  const stderrLines = result.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (stderrLines.length > 0) {
    return stderrLines.at(-1) ?? stderrLines[0] ?? "probe failed";
  }

  const stdoutLines = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (stdoutLines.length > 0) {
    return stdoutLines.at(-1) ?? stdoutLines[0] ?? "probe failed";
  }

  return `probe exited with code ${String(result.status ?? "unknown")}`;
}

export function buildPlatformIoPythonDependencyProbeFromProcessResult(
  result: Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error">,
): PlatformIoPythonDependencyProbe {
  if (result.status !== 0) {
    return createPlatformIoPythonDependencyProbeFailure(
      summarizePlatformIoPythonProbeFailure({
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        ...(result.error ? { error: result.error } : {}),
      }),
    );
  }

  const parsed = parsePlatformIoPythonDependencyProbe((result.stdout ?? "").trim());
  if (parsed) {
    return parsed;
  }

  const stdout = (result.stdout ?? "").trim();
  const stderr = (result.stderr ?? "").trim();
  const details = [
    ...(stderr.length > 0 ? [`stderr=${stderr}`] : []),
    ...(stdout.length > 0 ? [`stdout=${stdout}`] : []),
  ];
  return createPlatformIoPythonDependencyProbeFailure(
    details.length > 0 ? `probe returned invalid JSON (${details.join("; ")})` : "probe returned invalid JSON",
  );
}

function buildPythonDependencyProbeCode(): string {
  return [
    "import importlib.util",
    "import json",
    "missing = []",
    "pyparsing_version = None",
    "probe_error = None",
    "try:",
    `    for module in ${JSON.stringify(PLATFORMIO_REQUIRED_PYTHON_MODULES)}:`,
    "        if importlib.util.find_spec(module) is None:",
    "            missing.append(module)",
    "    if importlib.util.find_spec('pyparsing') is None:",
    "        missing.append('pyparsing')",
    "    else:",
    "        try:",
    "            import pyparsing",
    "            pyparsing_version = getattr(pyparsing, '__version__', None)",
    "        except Exception as exc:",
    "            probe_error = f'{type(exc).__name__}: {exc}'",
    "except Exception as exc:",
    "    probe_error = f'{type(exc).__name__}: {exc}'",
    "print(json.dumps({'missingModules': missing, 'pyparsingVersion': pyparsing_version, 'probeError': probe_error}))",
  ].join("\n");
}

export function inspectPlatformIoPythonDependencies(
  pythonPath: string,
  options: {
    env?: NodeJS.ProcessEnv;
  } = {},
): PlatformIoPythonDependencyProbe {
  const checkCode = buildPythonDependencyProbeCode();
  const result = spawnSync(pythonPath, ["-c", checkCode], {
    encoding: "utf8",
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return buildPlatformIoPythonDependencyProbeFromProcessResult(result);
}

export async function inspectPlatformIoPythonDependenciesAsync(
  pythonPath: string,
  options: {
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<PlatformIoPythonDependencyProbe> {
  const checkCode = buildPythonDependencyProbeCode();
  const result = await runCaptureAsync(pythonPath, ["-c", checkCode], {
    ...(options.env ? { env: options.env } : {}),
    timeoutMs: 15_000,
  });

  return buildPlatformIoPythonDependencyProbeFromProcessResult(result);
}

function isPlatformIoPythonCompatibilityReady(probe: PlatformIoPythonDependencyProbe): boolean {
  return probe.state === "ready";
}

function formatPlatformIoPythonDependencyProbe(probe: PlatformIoPythonDependencyProbe): string {
  if (probe.state === "probe_failed") {
    return `probe failed: ${probe.probeError ?? "unknown error"}`;
  }

  const details: string[] = [];
  if (probe.missingModules.length > 0) {
    details.push(`missing=${probe.missingModules.join(",")}`);
  }
  if (probe.pyparsingVersion !== PLATFORMIO_REQUIRED_PYPARSING_VERSION) {
    details.push(`pyparsing=${probe.pyparsingVersion ?? "missing"}`);
  }

  return details.join(" ") || "ready";
}

async function repairPlatformIoPythonDependencies(
  pythonPath: string,
  options: {
    onLine?: (line: string) => void;
  } = {},
): Promise<void> {
  await runProcess(
    pythonPath,
    [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "--upgrade",
      ...PLATFORMIO_REQUIRED_PIP_PACKAGES,
      `pyparsing==${PLATFORMIO_REQUIRED_PYPARSING_VERSION}`,
    ],
    options.onLine
      ? {
          onLine: options.onLine,
        }
      : {},
  );
}

function getPlatformIoCompatibilityHooks(
  overrides?: Partial<PlatformIoCompatibilityHooks>,
): PlatformIoCompatibilityHooks {
  return {
    collectTargets: overrides?.collectTargets ?? collectPlatformIoPythonTargets,
    inspectDependencies: overrides?.inspectDependencies ?? inspectPlatformIoPythonDependenciesAsync,
    repairDependencies: overrides?.repairDependencies ?? repairPlatformIoPythonDependencies,
  };
}

async function sha256File(filePath: string): Promise<string> {
  const content = await readFile(filePath);
  return createHash("sha256").update(content).digest("hex");
}

function downloadFile(url: string, destination: string, redirects = 0): Promise<void> {
  if (redirects > 5) {
    return Promise.reject(new Error("Too many redirects while downloading."));
  }

  const parsedUrl = new URL(url);
  const client = parsedUrl.protocol === "http:" ? http : https;

  return new Promise((resolve, reject) => {
    const request = client.get(
      parsedUrl,
      {
        headers: {
          "user-agent": "FriendMaker/0.1",
        },
      },
      (response) => {
        const location = response.headers.location;

        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          location
        ) {
          response.resume();
          const redirectUrl = new URL(location, parsedUrl).toString();
          void downloadFile(redirectUrl, destination, redirects + 1).then(resolve, reject);
          return;
        }

        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`Download failed with HTTP ${String(response.statusCode)}`));
          return;
        }

        const file = createWriteStream(destination);
        response.pipe(file);
        file.on("finish", () => {
          file.close((error) => {
            if (error) {
              reject(error);
              return;
            }

            resolve();
          });
        });
        file.on("error", reject);
      },
    );

    request.on("error", reject);
  });
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onLine?: (line: string) => void;
  } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
    });

    let bufferedOutput = "";

    const handleChunk = (chunk: string | Buffer): void => {
      bufferedOutput += chunk.toString();
      const lines = bufferedOutput.split(/\r?\n/u);
      bufferedOutput = lines.pop() ?? "";
      lines.filter(Boolean).forEach((line) => options.onLine?.(line));
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.on("error", reject);
    child.on("close", (exitCode) => {
      if (bufferedOutput.trim().length > 0) {
        options.onLine?.(bufferedOutput.trim());
      }

      if (exitCode === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} exited with code ${String(exitCode)}`));
    });
  });
}

export class FirmwareToolingManager {
  private installState: ToolingInstallSnapshot = createIdleInstallState();
  private readonly compatibilityHooks: PlatformIoCompatibilityHooks;

  constructor(private readonly options: FirmwareToolingManagerOptions) {
    this.compatibilityHooks = getPlatformIoCompatibilityHooks(options.compatibilityHooks);
  }

  async getInfo(): Promise<FirmwareToolingInfo> {
    return {
      platformIo: await this.resolvePlatformIo(),
      python: await this.resolvePython(),
      install: this.getInstallStatus(),
    };
  }

  getInstallStatus(): ToolingInstallSnapshot {
    return {
      ...this.installState,
      lines: [...this.installState.lines],
    };
  }

  async resolvePlatformIo(): Promise<ResolvedExecutable> {
    const config = await this.readConfig();

    for (const candidate of getPlatformIoCandidates(config, this.platformIoCoreDir)) {
      if (existsSync(candidate)) {
        return {
          available: true,
          path: candidate,
          source: this.classifyPlatformIoSource(candidate, config),
        };
      }
    }

    const pathResult = await findOnPathAsync(["pio", "platformio"]);
    if (pathResult) {
      return {
        available: true,
        path: pathResult,
        source: "path",
      };
    }

    return {
      available: false,
      path: null,
      source: null,
    };
  }

  async getPlatformIoEnv(): Promise<NodeJS.ProcessEnv> {
    const config = await this.readConfig();
    const configuredCoreDir = config.platformioCoreDir;
    const coreDir =
      configuredCoreDir && !hasWhitespace(configuredCoreDir)
        ? configuredCoreDir
        : this.platformIoCoreDir;

    return {
      ...process.env,
      PLATFORMIO_CORE_DIR: coreDir,
    };
  }

  isAppManagedPlatformIo(platformIoPath: string): boolean {
    return (
      platformIoPath === this.platformIoCoreDir ||
      platformIoPath.startsWith(`${this.platformIoCoreDir}${path.sep}`)
    );
  }

  async ensureManagedPlatformIoCompatibility(options: {
    platformIoPath: string;
    onLine?: (line: string) => void;
  }): Promise<PlatformIoCompatibilityResult> {
    if (!this.isAppManagedPlatformIo(options.platformIoPath)) {
      return {
        checked: 0,
        repaired: 0,
        targets: [],
      };
    }

    const targets = await this.compatibilityHooks.collectTargets(options.platformIoPath);
    const result: PlatformIoCompatibilityResult = {
      checked: 0,
      repaired: 0,
      targets: targets.map((target) => target.pythonPath),
    };

    if (targets.length === 0) {
      options.onLine?.("PlatformIO Python compatibility: no managed virtualenv targets found yet.");
      return result;
    }

    for (const target of targets) {
      result.checked += 1;
      const initialProbe = await this.compatibilityHooks.inspectDependencies(target.pythonPath);
      if (isPlatformIoPythonCompatibilityReady(initialProbe)) {
        options.onLine?.(`PlatformIO Python compatibility ready: ${target.label}`);
        continue;
      }

      options.onLine?.(
        `Repairing PlatformIO Python compatibility for ${target.label} (${formatPlatformIoPythonDependencyProbe(initialProbe)})...`,
      );
      await this.compatibilityHooks.repairDependencies(
        target.pythonPath,
        options.onLine
          ? {
              onLine: options.onLine,
            }
          : {},
      );

      const verifiedProbe = await this.compatibilityHooks.inspectDependencies(target.pythonPath);
      if (verifiedProbe.state === "probe_failed") {
        throw new Error(
          `PlatformIO Python compatibility repair could not be verified for ${target.label}: ${formatPlatformIoPythonDependencyProbe(verifiedProbe)}`,
        );
      }

      if (!isPlatformIoPythonCompatibilityReady(verifiedProbe)) {
        throw new Error(
          `PlatformIO Python compatibility repair did not converge for ${target.label}: ${formatPlatformIoPythonDependencyProbe(verifiedProbe)}`,
        );
      }

      result.repaired += 1;
      options.onLine?.(`PlatformIO Python compatibility repaired: ${target.label}`);
    }

    return result;
  }

  async startInstall(options: { allowPythonDownload?: boolean }): Promise<ToolingInstallSnapshot> {
    if (this.installState.status === "running") {
      return this.getInstallStatus();
    }

    this.installState = {
      status: "running",
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
      platformIoExe: null,
      lineOffset: 0,
      totalLineCount: 0,
      lines: [],
    };

    void this.runInstall(options.allowPythonDownload === true);
    return this.getInstallStatus();
  }

  private async resolvePython(): Promise<ResolvedPython> {
    const config = await this.readConfig();
    const runtimeAsset = getPythonRuntimeAsset();

    for (const candidate of getPythonCandidates(config, this.pythonRoot)) {
      if (await isPythonExecutableAsync(candidate)) {
        return {
          available: true,
          path: candidate,
          source: this.classifyPythonSource(candidate, config),
          runtimeSupported: runtimeAsset !== null,
          runtimeSystem: runtimeAsset?.system ?? null,
        };
      }
    }

    const pathResult = await findOnPathAsync(
      process.platform === "win32" ? ["python"] : ["python3", "python"],
    );
    if (pathResult && (await isPythonExecutableAsync(pathResult))) {
      return {
        available: true,
        path: pathResult,
        source: "path",
        runtimeSupported: runtimeAsset !== null,
        runtimeSystem: runtimeAsset?.system ?? null,
      };
    }

    return {
      available: false,
      path: null,
      source: null,
      runtimeSupported: runtimeAsset !== null,
      runtimeSystem: runtimeAsset?.system ?? null,
    };
  }

  private async runInstall(allowPythonDownload: boolean): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true });
      await mkdir(this.platformIoCoreDir, { recursive: true });

      const existingPlatformIo = await this.resolvePlatformIo();
      if (existingPlatformIo.path) {
        this.appendInstallLine(`PlatformIO already available: ${existingPlatformIo.path}`);
        await this.saveConfig({
          platformioExe: existingPlatformIo.path,
          ...(existingPlatformIo.path.startsWith(this.platformIoCoreDir)
            ? { platformioCoreDir: this.platformIoCoreDir }
            : {}),
        });
        this.finishInstall("completed", existingPlatformIo.path);
        return;
      }

      let python = await this.resolvePython();
      if (!python.path) {
        if (!allowPythonDownload) {
          throw new Error("Python 3 was not found.");
        }

        const pythonPath = await this.installAppLocalPython();
        python = {
          available: true,
          path: pythonPath,
          source: "app-local",
          runtimeSupported: true,
          runtimeSystem: getPythonRuntimeAsset()?.system ?? null,
        };
      }

      const pythonPath = python.path;
      if (!pythonPath) {
        throw new Error("Python 3 was not found.");
      }

      this.appendInstallLine(`Using Python: ${pythonPath}`);
      const installerPath = path.join(this.cacheDir, "get-platformio.py");
      this.appendInstallLine("Downloading PlatformIO installer...");
      await downloadFile(PLATFORMIO_INSTALLER_URL, installerPath);
      this.appendInstallLine("Verifying PlatformIO installer...");

      const installerDigest = await sha256File(installerPath);
      if (installerDigest !== PLATFORMIO_INSTALLER_SHA256) {
        throw new Error("Downloaded PlatformIO installer failed SHA256 verification.");
      }

      this.appendInstallLine("Installing PlatformIO...");

      await runProcess(pythonPath, [installerPath], {
        env: {
          ...process.env,
          PLATFORMIO_CORE_DIR: this.platformIoCoreDir,
        },
        onLine: (line) => this.appendInstallLine(line),
      });

      const platformIo = await this.resolvePlatformIo();
      if (!platformIo.path) {
        throw new Error("PlatformIO installation finished, but no executable was found.");
      }

      await this.saveConfig({
        platformioExe: platformIo.path,
        platformioCoreDir: this.platformIoCoreDir,
        pythonExe: pythonPath,
        ...(python.source === "app-local" ? { pythonRoot: this.pythonRoot } : {}),
      });
      await this.ensureManagedPlatformIoCompatibility({
        platformIoPath: platformIo.path,
        onLine: (line) => this.appendInstallLine(line),
      });
      this.finishInstall("completed", platformIo.path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.appendInstallLine(`ERR ${message}`);
      this.finishInstall("failed", null, message);
    }
  }

  private async installAppLocalPython(): Promise<string> {
    const asset = getPythonRuntimeAsset();
    if (!asset) {
      throw new Error(`No app-local Python runtime is configured for ${process.platform}/${process.arch}.`);
    }

    await rm(this.pythonRoot, { recursive: true, force: true });
    await mkdir(this.pythonRoot, { recursive: true });
    await mkdir(this.cacheDir, { recursive: true });

    const archivePath = path.join(this.cacheDir, `${asset.system}-python.tar.gz`);
    this.appendInstallLine(`Downloading app-local Python runtime: ${asset.system}`);
    await downloadFile(asset.url, archivePath);

    const digest = await sha256File(archivePath);
    if (digest !== asset.sha256) {
      throw new Error("Downloaded Python runtime failed SHA256 verification.");
    }

    this.appendInstallLine("Extracting app-local Python runtime...");
    await extract({
      file: archivePath,
      cwd: this.pythonRoot,
    });

    let pythonPath: string | undefined;
    for (const candidate of getPythonCandidates({}, this.pythonRoot)) {
      if (await isPythonExecutableAsync(candidate)) {
        pythonPath = candidate;
        break;
      }
    }
    if (!pythonPath) {
      throw new Error("App-local Python was extracted, but no Python executable was found.");
    }

    await this.saveConfig({
      ...(await this.readConfig()),
      pythonExe: pythonPath,
      pythonRoot: this.pythonRoot,
    });

    return pythonPath;
  }

  private appendInstallLine(line: string): void {
    this.installState.totalLineCount += 1;
    this.installState.lines.push(line);

    if (this.installState.lines.length > MAX_INSTALL_LOG_LINES) {
      this.installState.lines.splice(0, this.installState.lines.length - MAX_INSTALL_LOG_LINES);
    }

    this.installState.lineOffset = this.installState.totalLineCount - this.installState.lines.length;
  }

  private finishInstall(status: "completed" | "failed", platformIoExe: string | null, error?: string): void {
    this.installState.status = status;
    this.installState.finishedAt = Date.now();
    this.installState.platformIoExe = platformIoExe;
    this.installState.error = error ?? null;

    if (status === "completed" && platformIoExe) {
      this.appendInstallLine(`PlatformIO ready: ${platformIoExe}`);
    }
  }

  private classifyPlatformIoSource(candidate: string, config: ToolingConfig): ToolingSource {
    if (config.platformioExe === candidate) {
      return "saved";
    }

    if (candidate.startsWith(this.platformIoCoreDir)) {
      return "app-local";
    }

    if (process.env.PLATFORMIO_BIN === candidate) {
      return "env";
    }

    return candidate.startsWith(os.homedir()) ? "home" : "path";
  }

  private classifyPythonSource(candidate: string, config: ToolingConfig): ToolingSource {
    if (config.pythonExe === candidate) {
      return "saved";
    }

    if (candidate.startsWith(this.pythonRoot)) {
      return "app-local";
    }

    if (process.env.PYTHON_BIN === candidate) {
      return "env";
    }

    return "path";
  }

  private async readConfig(): Promise<ToolingConfig> {
    let fileConfig: ToolingConfig = {};

    try {
      fileConfig = JSON.parse(await readFile(this.configPath, "utf8")) as ToolingConfig;
    } catch {
      fileConfig = {};
    }

    return compactConfig({
      ...fileConfig,
      ...this.options.initialConfig,
    });
  }

  private async saveConfig(config: ToolingConfig): Promise<void> {
    await mkdir(this.toolingRoot, { recursive: true });
    await writeFile(this.configPath, `${JSON.stringify(compactConfig(config), null, 2)}\n`, "utf8");
  }

  private get toolingRoot(): string {
    return path.join(this.options.appDataRoot, "tooling");
  }

  private get cacheDir(): string {
    return path.join(this.toolingRoot, "cache");
  }

  private get configPath(): string {
    return path.join(this.toolingRoot, "tooling.json");
  }

  private get platformIoCoreDir(): string {
    return path.join(this.toolingRoot, "platformio");
  }

  private get pythonRoot(): string {
    return path.join(this.toolingRoot, "python", `${process.platform}-${process.arch}`);
  }
}
