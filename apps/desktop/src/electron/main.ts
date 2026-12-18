import { app, BrowserWindow, dialog, ipcMain, powerMonitor, powerSaveBlocker } from "electron";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startWebServer, type WebServerHandle } from "../web/server.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..", "..", "..", "..");

let mainWindow: BrowserWindow | null = null;
let webServer: WebServerHandle | null = null;
let powerSaveBlockerId: number | null = null;
let isQuitting = false;

function updatePowerSaveBlocker(active: boolean): void {
  if (active) {
    if (powerSaveBlockerId === null || !powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    }
    return;
  }

  if (powerSaveBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
    }
    powerSaveBlockerId = null;
  }
}

function getWindowFromSender(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
}

function getStaticRoot(): string {
  return path.resolve(__dirname, "..", "web", "static");
}

function getPreloadPath(): string {
  return path.resolve(__dirname, "preload.js");
}

function getBundledFirmwareRoot(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "firmware", "esp32");
  }

  return path.join(repoRoot, "firmware", "esp32");
}

function getAppIconPath(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "icon.png");
  }

  return path.join(repoRoot, "build", "icon.png");
}

function getWindowsDriverRoot(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "drivers", "windows");
  }

  return path.join(repoRoot, "drivers", "windows");
}

function getRecoverySessionsRoot(): string {
  // Store active recovery checkpoints in local userData (never OneDrive-synced Documents).
  return path.join(app.getPath("userData"), "recovery-sessions");
}

function hasWhitespace(value: string): boolean {
  return /\s/u.test(value);
}

function getPlatformIoSafeDataRoot(): string {
  const homeRoot = path.join(app.getPath("home"), ".friend-maker");
  if (!hasWhitespace(homeRoot)) {
    return homeRoot;
  }

  const windowsPublicRoot = process.env.PUBLIC
    ? path.join(process.env.PUBLIC, "FriendMaker")
    : "";
  if (process.platform === "win32" && windowsPublicRoot && !hasWhitespace(windowsPublicRoot)) {
    return windowsPublicRoot;
  }

  return homeRoot;
}

async function hashDirectory(root: string, current = root, files: string[] = []): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name === ".pio") {
      continue;
    }

    const fullPath = path.join(current, entry.name);

    if (entry.isDirectory()) {
      await hashDirectory(root, fullPath, files);
      continue;
    }

    if (entry.isFile()) {
      files.push(path.relative(root, fullPath));
    }
  }

  return files;
}

async function getFirmwareSourceFingerprint(sourceRoot: string): Promise<string> {
  const hash = createHash("sha256");
  const files = (await hashDirectory(sourceRoot)).sort();

  for (const file of files) {
    const fullPath = path.join(sourceRoot, file);
    const info = await stat(fullPath);

    hash.update(file);
    hash.update("\0");
    hash.update(String(info.size));
    hash.update("\0");
    hash.update(await readFile(fullPath));
    hash.update("\0");
  }

  return hash.digest("hex");
}

async function ensureWritableFirmwareRoot(): Promise<string> {
  const dataRoot = getPlatformIoSafeDataRoot();
  const targetRoot = path.join(dataRoot, "firmware", "esp32");
  const markerPath = path.join(dataRoot, "firmware", ".friend-maker-version");
  const sourceRoot = getBundledFirmwareRoot();
  const expectedMarker = `${app.getVersion()}:${await getFirmwareSourceFingerprint(sourceRoot)}`;
  let marker = "";

  try {
    marker = (await readFile(markerPath, "utf8")).trim();
  } catch {
    marker = "";
  }

  if (marker === expectedMarker && existsSync(path.join(targetRoot, "platformio.ini"))) {
    return targetRoot;
  }

  await rm(targetRoot, { recursive: true, force: true });
  await mkdir(path.dirname(targetRoot), { recursive: true });
  await cp(sourceRoot, targetRoot, {
    recursive: true,
    filter: (source) => !source.includes(`${path.sep}.pio${path.sep}`),
  });
  await writeFile(markerPath, `${expectedMarker}\n`, "utf8");

  return targetRoot;
}

async function createMainWindow(): Promise<void> {
  const firmwareRoot = await ensureWritableFirmwareRoot();
  const appIcon = getAppIconPath();
  const isMac = process.platform === "darwin";

  if (isMac && existsSync(appIcon)) {
    app.dock?.setIcon(appIcon);
  }

  webServer = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    staticRoot: getStaticRoot(),
    firmwareRoot,
    refreshFirmwareRoot: ensureWritableFirmwareRoot,
    appDataRoot: getPlatformIoSafeDataRoot(),
    recoverySessionsRoot: getRecoverySessionsRoot(),
    legacyRecoverySessionsRoot: path.join(app.getPath("documents"), "FriendMaker", "recovery-sessions"),
    windowsDriverRoot: getWindowsDriverRoot(),
    onActiveWorkChanged: (active) => {
      updatePowerSaveBlocker(active);
    },
  });

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 720,
    title: "Friend Maker",
    frame: isMac ? true : false,
    ...(isMac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 13, y: 12 } } : {}),
    backgroundColor: "#F7F1DF",
    roundedCorners: true,
    ...(existsSync(appIcon) ? { icon: appIcon } : {}),
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.on("close", (event) => {
    if (isQuitting || !webServer?.hasActiveWork()) {
      return;
    }

    const choice = dialog.showMessageBoxSync(mainWindow!, {
      type: "warning",
      buttons: ["继续运行", "停止并关闭"],
      defaultId: 0,
      cancelId: 0,
      title: "绘制或刷入仍在进行中",
      message: "当前仍有活跃的绘制或固件刷入任务。直接关闭会中断任务并保存恢复点，确定要关闭窗口吗？",
    });

    if (choice === 0) {
      event.preventDefault();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(webServer.url);
}

async function stopWebServer(): Promise<void> {
  updatePowerSaveBlocker(false);
  const handle = webServer;
  webServer = null;
  await handle?.close().catch(() => undefined);
}

const hasLock = app.requestSingleInstanceLock();

if (!hasLock) {
  app.quit();
} else {
  ipcMain.handle("friend-maker-window:minimize", (event) => {
    getWindowFromSender(event)?.minimize();
  });

  ipcMain.handle("friend-maker-window:toggle-maximize", (event) => {
    const window = getWindowFromSender(event);
    if (!window) {
      return false;
    }

    if (window.isMaximized()) {
      window.unmaximize();
      return false;
    }

    window.maximize();
    return true;
  });

  ipcMain.handle("friend-maker-window:close", (event) => {
    getWindowFromSender(event)?.close();
  });

  app.on("second-instance", () => {
    if (!mainWindow) {
      return;
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }

    mainWindow.focus();
  });

  app.on("before-quit", (event) => {
    if (isQuitting || !webServer) {
      updatePowerSaveBlocker(false);
      return;
    }

    event.preventDefault();
    isQuitting = true;
    void stopWebServer().finally(() => {
      app.exit(0);
    });
  });

  app.whenReady()
    .then(async () => {
      powerMonitor.on("suspend", () => {
        void webServer?.handleSystemSuspend().catch(() => undefined);
      });
      powerMonitor.on("resume", () => {
        void webServer?.handleSystemResume().catch(() => undefined);
      });

      await createMainWindow();
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      void dialog.showMessageBox({
        type: "error",
        title: "Friend Maker 启动失败",
        message,
      });
      app.quit();
    });

  app.on("window-all-closed", () => {
    void stopWebServer().finally(() => {
      if (process.platform !== "darwin") {
        app.quit();
      }
    });
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
}
