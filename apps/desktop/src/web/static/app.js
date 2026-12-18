import {
  deriveControllerStatus,
  normalizeControllerDeviceLines,
  shouldReuseExistingControllerConnection,
} from "./controllerStatus.js";
import {
  COLOR_COUNT_OPTIONS_BY_MODE,
  rememberStudioColorCount,
  syncStudioColorCountState,
} from "./studioColorCountState.js";

document.documentElement.dataset.platform = window.friendMakerWindow?.platform ?? "browser";

function translateUiText(value) {
  try {
    return window.FriendMakerI18n?.translateText?.(value) ?? value;
  } catch {
    return value;
  }
}

function translateUiBlock(value) {
  return value
    .split("\n")
    .map((line) => translateUiText(line))
    .join("\n");
}

function confirmUi(message) {
  return window.confirm(translateUiText(message));
}

const PANEL_LAYOUT_STORAGE_KEY = "friendmaker.panelLayout.v1";
const PANEL_LAYOUT_RATIO_MIN = 0.08;
const STUDIO_PREVIEW_COLUMN_MIN_PX = 300;
const RECENTER_DIAGNOSTIC_INPUT_CONFIG_COMMAND = "CFG INPUT 65 45 1800";
const RECENTER_DIAGNOSTIC_STICK_LEFT_COMMAND = "STICK -1 0 2000";
const RECENTER_DIAGNOSTIC_STICK_UP_COMMAND = "STICK 0 -1 2000";

const PANEL_LAYOUTS = {
  studio: {
    columns: {
      count: 3,
      vars: ["--layout-studio-col-1", "--layout-studio-col-2", "--layout-studio-col-3"],
      defaults: [0.95, 1, 0.82],
      minPixels: [260, STUDIO_PREVIEW_COLUMN_MIN_PX, 150],
    },
    rows: {
      count: 2,
      vars: ["--layout-studio-row-1", "--layout-studio-row-2"],
      defaults: [1.15, 0.85],
      minPixels: [260, 160],
    },
  },
  firmware: {
    columns: {
      count: 2,
      vars: ["--layout-firmware-col-1", "--layout-firmware-col-2"],
      defaults: [0.95, 0.75],
      minPixels: [280, 260],
    },
    rows: {
      count: 2,
      vars: ["--layout-firmware-row-1", "--layout-firmware-row-2"],
      defaults: [0.9, 1],
      minPixels: [220, 180],
    },
  },
  controller: {
    columns: {
      count: 2,
      vars: ["--layout-controller-col-1", "--layout-controller-col-2"],
      defaults: [1, 0.8],
      minPixels: [300, 260],
    },
    rows: {
      count: 2,
      vars: ["--layout-controller-row-1", "--layout-controller-row-2"],
      defaults: [1, 0.58],
      minPixels: [260, 160],
    },
  },
  timing: {
    columns: {
      count: 2,
      vars: ["--layout-timing-col-1", "--layout-timing-col-2"],
      defaults: [1, 0.9],
      minPixels: [300, 280],
    },
    rows: {
      count: 3,
      vars: ["--layout-timing-row-1", "--layout-timing-row-2", "--layout-timing-row-3"],
      defaults: [0.42, 1, 0.42],
      minPixels: [150, 260, 140],
    },
  },
};

const state = {
  activePage: "studio",
  imageDataUrl: null,
  imageSourceLabel: null,
  planId: null,
  commandCount: 0,
  commandsTruncated: false,
  commands: [],
  ports: [],
  selectedPortPath: "",
  missingSelectedPortPath: null,
  serialSession: {
    connected: false,
    portPath: null,
    baudRate: null,
    busy: false,
    idleTimeoutMs: 0,
    lastUsedAt: null,
    protocolVersion: 1,
    transportMetrics: null,
    supervisorState: null,
  },
  firmwareSwitchModels: [],
  firmwareEnvironments: [],
  firmwareTooling: {
    available: false,
    path: null,
    firmwareRoot: null,
    source: null,
    python: {
      available: false,
      path: null,
      source: null,
      runtimeSupported: false,
      runtimeSystem: null,
    },
    install: {
      status: "idle",
      lines: [],
      error: null,
      platformIoExe: null,
      lineOffset: 0,
      totalLineCount: 0,
    },
    installLineCount: 0,
  },
  windowsSerialDrivers: {
    supported: false,
    platform: null,
    arch: null,
    reason: null,
    drivers: [],
    install: {
      status: "idle",
      driverId: null,
      lines: [],
      error: null,
      lineOffset: 0,
      totalLineCount: 0,
    },
    installLineCount: 0,
  },
  sharedTiming: {
    inputDelay: 45,
    buttonPressDuration: 65,
    homeDuration: 1800,
  },
  studio: {
    busy: false,
    target: "serial",
    canvasSize: 256,
    brushSize: 3,
    brushShape: "square",
    templateCategory: "all",
    templateId: "none",
    templateLabel: "无模板（正方形）",
    templates: [],
    imageScalePercent: 100,
    imageOffsetXPercent: 0,
    imageOffsetYPercent: 0,
    previewGuideMode: "none",
    recenterStrategy: "off",
    contourFill: "background",
    brushPickerRemembersSelection: true,
    colorMode: "mono",
    colorCount: 32,
    colorCountByMode: {
      palette: 32,
      official: 32,
    },
    removeBackground: false,
    usedColorIndexes: [],
    generatedPalette: [],
    fillCount: 0,
    resumePlan: null,
    recoverySessions: [],
    officialPalette: {
      rows: 0,
      cols: 0,
      grid: [],
    },
    profile: {
      baudRate: 115200,
      ackTimeoutMs: 5000,
      commandRetryCount: 1,
      inputDelay: 45,
      buttonPressDuration: 65,
      homeDuration: 1800,
      brushSize: 3,
      brushShape: "square",
      colorMode: "mono",
      templateId: "none",
      templateLabel: "无模板（正方形）",
      imageScalePercent: 100,
      imageOffsetXPercent: 0,
      imageOffsetYPercent: 0,
      recenterStrategy: "off",
      contourFill: "background",
      brushPickerRemembersSelection: true,
    },
    execution: {
      id: null,
      status: "idle",
      statusSince: null,
      totalCommands: 0,
      completedCommands: 0,
      currentCommand: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      lineCount: 0,
      recoverySessionId: null,
    },
  },
  firmware: {
    busy: false,
    switchModelId: "switch_lite",
    environmentId: "esp32dev_wireless",
    flash: {
      status: "idle",
      lines: [],
      error: null,
      startedAt: null,
      finishedAt: null,
      environmentId: null,
      environmentLabel: null,
      selectedPortPath: null,
      uploadPortPath: null,
      fallbackToAutoDetect: false,
      platformIoPath: null,
      timeoutMs: 15 * 60 * 1000,
      lineOffset: 0,
      totalLineCount: 0,
    },
    flashLineCount: 0,
    result: {
      status: "idle",
      title: "等待刷入固件",
      detail: "点击“编译并刷入固件”后，这里会显示成功或失败。",
      environmentLabel: "-",
      portPath: "-",
      updatedAt: null,
    },
  },
  controller: {
    busy: false,
    target: "serial",
    autoReconnectAttempted: false,
    status: {
      tone: "idle",
      pill: "待连接",
      title: "等待连接手柄",
      detail: "点击“连接手柄”后，这里会显示当前蓝牙发现、认证、连接和报告发送状态。",
      transport: "-",
      profile: "-",
      discoverable: "未知",
      auth: "未知",
      connected: "未知",
      paired: "未知",
      ready: "未知",
      peer: "-",
      initStep: "-",
      initError: "-",
      discoverableValue: null,
      authValue: null,
      connectedValue: null,
      pairedValue: null,
      readyValue: null,
      rawReadyValue: null,
      readyInferredValue: false,
      unstableValue: false,
      reconnectRecommendedValue: false,
      sendReportFailureCount: 0,
      lastSendReportStatus: null,
      lastSendReportReason: null,
      lastAclDisconnectReason: null,
      lastDropReason: "-",
      peerReconnectableValue: null,
      updatedAt: null,
    },
  },
  timingLab: {
    busy: false,
    quickStep: 1,
    benchmark: {
      status: "idle",
      detail:
        "点任意一个测试后，这里会显示这组参数大概有多快、是否顺利跑完，以及设备最后一次返回了什么。",
      label: "快速检查（标准方圈）",
      buttonPressDuration: 65,
      inputDelay: 45,
      homeDuration: 1800,
      commandCount: 0,
      measuredMs: null,
      theoreticalMs: null,
      averageMs: null,
      deviceSummary: "-",
      updatedAt: null,
    },
  },
};

const els = {
  windowMinimizeButton: document.getElementById("window-minimize-button"),
  windowMaximizeButton: document.getElementById("window-maximize-button"),
  windowCloseButton: document.getElementById("window-close-button"),
  titlePageLabel: document.getElementById("title-page-label"),
  titlePortStatus: document.getElementById("title-port-status"),
  workspaceTitle: document.getElementById("workspace-title"),
  workspaceStatus: document.getElementById("workspace-status"),
  workspaceContent: document.querySelector(".workspace-content"),
  sidebarPortDot: document.getElementById("sidebar-port-dot"),
  sidebarControllerDot: document.getElementById("sidebar-controller-dot"),
  sidebarPortStatus: document.getElementById("sidebar-port-status"),
  sidebarControllerStatus: document.getElementById("sidebar-controller-status"),
  statusbarPage: document.getElementById("statusbar-page"),
  statusbarPort: document.getElementById("statusbar-port"),
  statusbarController: document.getElementById("statusbar-controller"),
  statusbarExecution: document.getElementById("statusbar-execution"),
  pageTabs: [...document.querySelectorAll(".page-tab")],
  pages: [...document.querySelectorAll(".page")],
  resizableLayouts: [...document.querySelectorAll("[data-layout-id].resizable-layout")],
  layoutSplitters: [...document.querySelectorAll("[data-layout-splitter]")],
  imageInput: document.getElementById("image-input"),
  fileLabel: document.getElementById("file-label"),
  studioConnectionCard: document.getElementById("studio-connection-card"),
  studioConnectionPill: document.getElementById("studio-connection-pill"),
  studioConnectionTitle: document.getElementById("studio-connection-title"),
  studioConnectionDetail: document.getElementById("studio-connection-detail"),
  studioOpenControllerButton: document.getElementById("studio-open-controller-button"),
  studioModeHint: document.getElementById("studio-mode-hint"),
  sizeSelect: document.getElementById("size-select"),
  brushSizeSelect: document.getElementById("brush-size-select"),
  brushShapeSelect: document.getElementById("brush-shape-select"),
  brushOptionButtons: [...document.querySelectorAll("[data-brush-size-option][data-brush-shape-option]")],
  templateCategorySelect: document.getElementById("template-category-select"),
  templateSelect: document.getElementById("template-select"),
  templatePreviewImage: document.getElementById("template-preview-image"),
  templatePreviewLabel: document.getElementById("template-preview-label"),
  colorModeSelect: document.getElementById("color-mode-select"),
  colorCountSelect: document.getElementById("color-count-select"),
  thresholdLabel: document.getElementById("threshold-label"),
  thresholdRange: document.getElementById("threshold-range"),
  thresholdValue: document.getElementById("threshold-value"),
  scaleRange: document.getElementById("scale-range"),
  scaleInput: document.getElementById("scale-input"),
  offsetXRange: document.getElementById("offset-x-range"),
  offsetXInput: document.getElementById("offset-x-input"),
  offsetYRange: document.getElementById("offset-y-range"),
  offsetYInput: document.getElementById("offset-y-input"),
  contourFillSelect: document.getElementById("contour-fill-select"),
  contourFillHint: document.getElementById("contour-fill-hint"),
  brushPickerMemoryCheckbox: document.getElementById("brush-picker-memory-checkbox"),
  recenterStrategyCheckbox: document.getElementById("recenter-strategy-checkbox"),
  studioPortSelect: document.getElementById("studio-port-select"),
  refreshPortsButton: document.getElementById("refresh-ports-button"),
  executionHint: document.getElementById("execution-hint"),
  quickStartButton: document.getElementById("quick-start-button"),
  generateButton: document.getElementById("generate-button"),
  executeButton: document.getElementById("execute-button"),
  pauseExecutionButton: document.getElementById("pause-execution-button"),
  resumeExecutionButton: document.getElementById("resume-execution-button"),
  stopExecutionButton: document.getElementById("stop-execution-button"),
  resetExecutionButton: document.getElementById("reset-execution-button"),
  executionEmergencyPanel: document.getElementById("execution-emergency-panel"),
  studioExecutionStatus: document.getElementById("studio-execution-status"),
  recoverySessionList: document.getElementById("recovery-session-list"),
  recoveryEmptyState: document.getElementById("recovery-empty-state"),
  autoRemoveBackgroundCheckbox: document.getElementById("auto-remove-background-checkbox"),
  previewGuideSelect: document.getElementById("preview-guide-select"),
  previewCanvas: document.getElementById("preview-canvas"),
  previewTemplateOverlay: document.getElementById("preview-template-overlay"),
  previewImage: document.getElementById("preview-image"),
  previewEmpty: document.getElementById("preview-empty"),
  officialPalettePanel: document.getElementById("official-palette-panel"),
  officialPaletteSummary: document.getElementById("official-palette-summary"),
  officialPaletteGrid: document.getElementById("official-palette-grid"),
  commandsOutput: document.getElementById("commands-output"),
  copyButton: document.getElementById("copy-button"),
  downloadButton: document.getElementById("download-button"),
  studioLogOutput: document.getElementById("log-output"),
  studioCopyLogButton: document.getElementById("studio-copy-log-button"),
  studioClearLogButton: document.getElementById("studio-clear-log-button"),
  statColors: document.getElementById("stat-colors"),
  statPixels: document.getElementById("stat-pixels"),
  statCommands: document.getElementById("stat-commands"),
  statRuntime: document.getElementById("stat-runtime"),
  statCanvasSize: document.getElementById("stat-canvas-size"),
  statCanvasRange: document.getElementById("stat-canvas-range"),
  statImageSize: document.getElementById("stat-image-size"),
  statImageScale: document.getElementById("stat-image-scale"),
  statImageOrigin: document.getElementById("stat-image-origin"),
  statImageRange: document.getElementById("stat-image-range"),
  firmwareModelSelect: document.getElementById("firmware-model-select"),
  firmwareEnvSelect: document.getElementById("firmware-env-select"),
  firmwarePortSelect: document.getElementById("firmware-port-select"),
  firmwareRefreshButton: document.getElementById("firmware-refresh-button"),
  firmwareInstallToolingButton: document.getElementById("firmware-install-tooling-button"),
  firmwareFlashButton: document.getElementById("firmware-flash-button"),
  firmwareStopButton: document.getElementById("firmware-stop-button"),
  firmwarePlatformIoHint: document.getElementById("firmware-platformio-hint"),
  firmwareEnvHint: document.getElementById("firmware-env-hint"),
  firmwareWebFlasherHint: document.getElementById("firmware-web-flasher-hint"),
  windowsDriverPanel: document.getElementById("windows-driver-panel"),
  windowsDriverHint: document.getElementById("windows-driver-hint"),
  firmwareOpenControllerButton: document.getElementById("firmware-open-controller-button"),
  installCp210xDriverButton: document.getElementById("install-cp210x-driver-button"),
  installCh341DriverButton: document.getElementById("install-ch341-driver-button"),
  firmwareStatusCard: document.getElementById("firmware-status-card"),
  firmwareStatusPill: document.getElementById("firmware-status-pill"),
  firmwareStatusTitle: document.getElementById("firmware-status-title"),
  firmwareStatusDetail: document.getElementById("firmware-status-detail"),
  firmwareStatusEnv: document.getElementById("firmware-status-env"),
  firmwareStatusPort: document.getElementById("firmware-status-port"),
  firmwareStatusTooling: document.getElementById("firmware-status-tooling"),
  firmwareStatusTime: document.getElementById("firmware-status-time"),
  firmwareLogOutput: document.getElementById("firmware-log-output"),
  firmwareCopyLogButton: document.getElementById("firmware-copy-log-button"),
  firmwareClearLogButton: document.getElementById("firmware-clear-log-button"),
  controllerPortSelect: document.getElementById("controller-port-select"),
  controllerTimingHint: document.getElementById("controller-timing-hint"),
  controllerStepSelect: document.getElementById("controller-step-select"),
  controllerRefreshButton: document.getElementById("controller-refresh-button"),
  controllerInfoButton: document.getElementById("controller-info-button"),
  controllerResetButton: document.getElementById("controller-reset-button"),
  controllerClearPeerButton: document.getElementById("controller-clear-peer-button"),
  controllerDisconnectButton: document.getElementById("controller-disconnect-button"),
  controllerSerialSessionStatus: document.getElementById("controller-serial-session-status"),
  controllerActionButtons: [...document.querySelectorAll("[data-controller-action]")],
  controllerCustomCommands: document.getElementById("controller-custom-commands"),
  controllerSendCustomButton: document.getElementById("controller-send-custom-button"),
  controllerStatusCard: document.getElementById("controller-status-card"),
  controllerStatusPill: document.getElementById("controller-status-pill"),
  controllerStatusTitle: document.getElementById("controller-status-title"),
  controllerStatusDetail: document.getElementById("controller-status-detail"),
  controllerHealthDiscoverable: document.getElementById("controller-health-discoverable"),
  controllerHealthAuth: document.getElementById("controller-health-auth"),
  controllerHealthConnected: document.getElementById("controller-health-connected"),
  controllerHealthPaired: document.getElementById("controller-health-paired"),
  controllerHealthReady: document.getElementById("controller-health-ready"),
  controllerStatusTransport: document.getElementById("controller-status-transport"),
  controllerStatusProfile: document.getElementById("controller-status-profile"),
  controllerStatusPeer: document.getElementById("controller-status-peer"),
  controllerStatusInitStep: document.getElementById("controller-status-init-step"),
  controllerStatusInitError: document.getElementById("controller-status-init-error"),
  controllerStatusTime: document.getElementById("controller-status-time"),
  controllerLogOutput: document.getElementById("controller-log-output"),
  controllerCopyLogButton: document.getElementById("controller-copy-log-button"),
  controllerClearLogButton: document.getElementById("controller-clear-log-button"),
  timingPortSelect: document.getElementById("timing-port-select"),
  timingStepSelect: document.getElementById("timing-step-select"),
  timingInputDelayRange: document.getElementById("timing-input-delay-range"),
  timingInputDelayInput: document.getElementById("timing-input-delay-input"),
  timingButtonPressRange: document.getElementById("timing-button-press-range"),
  timingButtonPressInput: document.getElementById("timing-button-press-input"),
  timingResetButton: document.getElementById("timing-reset-button"),
  timingCurrentSummary: document.getElementById("timing-current-summary"),
  timingInputDelayBadge: document.getElementById("timing-input-delay-badge"),
  timingInputDelayTip: document.getElementById("timing-input-delay-tip"),
  timingButtonPressBadge: document.getElementById("timing-button-press-badge"),
  timingButtonPressTip: document.getElementById("timing-button-press-tip"),
  timingStatusHint: document.getElementById("timing-status-hint"),
  timingActionButtons: [...document.querySelectorAll("[data-timing-action]")],
  timingBenchmarkButton: document.getElementById("timing-benchmark-button"),
  timingLongBenchmarkButton: document.getElementById("timing-long-benchmark-button"),
  timingReproBenchmarkButton: document.getElementById("timing-repro-benchmark-button"),
  timingBenchmarkStandardSummary: document.getElementById("timing-benchmark-standard-summary"),
  timingBenchmarkLongSummary: document.getElementById("timing-benchmark-long-summary"),
  timingBenchmarkReproSummary: document.getElementById("timing-benchmark-repro-summary"),
  timingBenchmarkCard: document.getElementById("timing-benchmark-card"),
  timingBenchmarkPill: document.getElementById("timing-benchmark-pill"),
  timingBenchmarkTitle: document.getElementById("timing-benchmark-title"),
  timingBenchmarkDetail: document.getElementById("timing-benchmark-detail"),
  timingBenchmarkTiming: document.getElementById("timing-benchmark-timing"),
  timingBenchmarkMeasured: document.getElementById("timing-benchmark-measured"),
  timingBenchmarkTheoretical: document.getElementById("timing-benchmark-theoretical"),
  timingBenchmarkAverage: document.getElementById("timing-benchmark-average"),
  timingBenchmarkDeviceSummary: document.getElementById("timing-benchmark-device-summary"),
  timingBenchmarkTime: document.getElementById("timing-benchmark-time"),
  timingLogOutput: document.getElementById("timing-log-output"),
  timingCopyLogButton: document.getElementById("timing-copy-log-button"),
  timingClearLogButton: document.getElementById("timing-clear-log-button"),
};

let studioExecutionPollTimer = null;
let studioExecutionPollInFlight = false;
let firmwareToolingPollTimer = null;
let windowsSerialDriverPollTimer = null;
const STUDIO_RESET_REVEAL_DELAY_MS = 4_000;
let firmwareFlashPollTimer = null;
let firmwareFlashPollInFlight = false;
let appEventSource = null;
let appEventSourceConnected = false;
let appEventSourceReconnectTimer = null;
let controllerStatusPollTimer = null;
let controllerStatusPollDeadlineMs = 0;
let controllerStatusPollInFlight = false;
let controllerStatusTimeoutRecoveryAttempted = false;
let studioPreviewRefreshTimer = null;
let studioGenerateRequestSerial = 0;
let studioPreviewBoundsRequestSerial = 0;
const studioTemplateOverlayCache = new Map();
const CONTROLLER_STATUS_POLL_INTERVAL_MS = 1_000;
const CONTROLLER_STATUS_POLL_WINDOW_MS = 45_000;
const CONTROLLER_STATUS_DIAGNOSTIC_LINE_PATTERNS = [
  /^INFO bt pin-request /u,
  /^INFO bt pin-reply /u,
  /^INFO bt confirm-request /u,
  /^INFO bt confirm-reply /u,
  /^INFO bt passkey-(?:notify|request)/u,
  /^INFO bt hid event=(?:open|close|vc-unplug) /u,
  /^WARN bt /u,
];

const STUDIO_IMAGE_SCALE_LIMITS = {
  min: 25,
  max: 200,
};

const STUDIO_IMAGE_OFFSET_LIMITS = {
  min: -100,
  max: 100,
};

const SHARED_TIMING_STORAGE_KEY = "friend-maker.shared-timing";
const DEFAULT_SHARED_TIMING = {
  inputDelay: 45,
  buttonPressDuration: 65,
  homeDuration: 1800,
};
const SHARED_TIMING_LIMITS = {
  inputDelay: { min: 16, max: 100, step: 1 },
  buttonPressDuration: { min: 16, max: 100, step: 1 },
};
const TIMING_BENCHMARK_DIRECTIONS = [
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: -1, dy: 0 },
  { dx: 0, dy: -1 },
];
const TIMING_BENCHMARK_MODES = {
  standard: {
    buttonLabel: "标准方圈",
    title: "快速检查（标准方圈）",
    pattern: "square-spiral",
    spiralDepth: 6,
    confirmMessage:
      "开始前请确认：Switch 已经进入绘画页、当前是画笔工具；这组测速不会自动切笔刷，最好先手动切到 1 号笔。画笔停在画布中心，并且从现在开始不要再碰手柄或屏幕。现在开始运行快速检查（标准方圈）吗？",
    runningDetail:
      "正在跑快速检查（标准方圈）。请观察拐角会不会失真、转向会不会歪，以及有没有明显漏笔、跳笔或漂移。",
    successDetail:
      "快速检查已经跑完。它最适合先判断这组参数到底是更稳了，还是只是看起来更快了。",
  },
  long: {
    buttonLabel: "长程方圈",
    title: "累计漂移检查（长程方圈）",
    pattern: "square-spiral",
    spiralDepth: 12,
    confirmMessage:
      "开始前请确认：Switch 已经进入绘画页、当前是画笔工具；这组测速不会自动切笔刷，最好先手动切到 1 号笔。画笔停在画布中心，并且从现在开始不要再碰手柄或屏幕。现在开始运行累计漂移检查（长程方圈）吗？",
    runningDetail:
      "正在跑累计漂移检查（长程方圈）。请重点看长一点之后会不会越跑越偏，拐角会不会越来越不规整。",
    successDetail:
      "累计漂移检查已经跑完。请重点看长时间累计后有没有偏移，以及方圈是不是还能保持规整。",
  },
  repro: {
    buttonLabel: "6 行 x 240",
    title: "真实长程复现（以中心为基准的 6 行 x 240 点阵）",
    pattern: "dot-matrix",
    rowCount: 6,
    columnCount: 240,
    centerAroundCurrent: true,
    confirmMessage:
      "开始前请确认：Switch 已经进入绘画页、当前是画笔工具；这组测速不会自动切笔刷，最好先手动切到 1 号笔。画笔停在画布中心，并且从现在开始不要再碰手柄或屏幕。这个基准会先以当前中心为中线左移到起画点，再连续画 6 行 x 240 点，共 1440 次落笔、2998 条动作，专门复现长直线和蛇形换行后的慢性偏移。现在开始运行 6 行 x 240 点阵复现基准吗？",
    runningDetail:
      "正在跑真实长程复现（以中心为基准的 6 行 x 240 点阵）。请重点观察每行后半段、换行后的首点，以及长时间连续落笔后有没有慢性累积偏移。",
    successDetail:
      "真实长程复现已经跑完。请重点看长直线末段、蛇形换行处和最后几行是否仍然整齐，这一档最接近真实问题场景。",
  },
};

const VALID_PAGE_NAMES = new Set(["studio", "firmware", "controller", "timing"]);
const PAGE_UI_COPY = {
  studio: {
    title: "脚本生成",
    status: "导入图片，检查预览，然后开始绘制。",
  },
  firmware: {
    title: "刷入固件",
    status: "选择型号、环境和串口后刷入 ESP32 固件。",
  },
  controller: {
    title: "手柄测试",
    status: "连接手柄并验证方向、按键和蓝牙状态。",
  },
  timing: {
    title: "调试测速",
    status: "先调稳定等待，再用短测和长测确认参数。",
  },
};
const TEMPLATE_CATEGORY_LABELS = {
  all: "全部模板",
  tops: "上衣 / 长衣",
  dresses: "裙装 / 衣摆",
  bottoms: "下装",
  hats: "帽子",
  other: "几何 / 特殊",
  base: "默认",
};

function normalizeBrushShapeValue(value) {
  return value === "round" ? "round" : "square";
}

function isRoundLargeBrushSelection(brushShape, brushSize) {
  return normalizeBrushShapeValue(brushShape) === "round" && Number(brushSize) > 1;
}

function normalizeRecenterStrategy(value) {
  return value === "time-saving" ? "time-saving" : "off";
}

function normalizeContourFillMode(value) {
  return value === "off" || value === "hybrid" ? value : "background";
}

function setStudioBrushSelection(brushShape, brushSize) {
  state.studio.brushShape = normalizeBrushShapeValue(brushShape);
  state.studio.brushSize = Number(brushSize);
  syncStudioUi();
  scheduleStudioPreviewRefresh();
}

function buildCurrentStudioProfileSummary() {
  return {
    brushSize: state.studio.brushSize,
    brushShape: normalizeBrushShapeValue(state.studio.brushShape),
    colorMode: state.studio.colorMode,
    templateId: state.studio.templateId,
    templateLabel: state.studio.templateLabel,
    imageScalePercent: state.studio.imageScalePercent,
    imageOffsetXPercent: state.studio.imageOffsetXPercent,
    imageOffsetYPercent: state.studio.imageOffsetYPercent,
    recenterStrategy: normalizeRecenterStrategy(state.studio.recenterStrategy),
  };
}

function getGeneratedStudioProfileSummary() {
  return {
    brushSize: Number(state.studio.profile.brushSize ?? state.studio.brushSize),
    brushShape: normalizeBrushShapeValue(state.studio.profile.brushShape),
    colorMode:
      state.studio.profile.colorMode === "official" || state.studio.profile.colorMode === "palette"
        ? state.studio.profile.colorMode
        : "mono",
    templateId: state.studio.profile.templateId ?? state.studio.templateId,
    templateLabel: state.studio.profile.templateLabel ?? state.studio.templateLabel,
    imageScalePercent: state.studio.profile.imageScalePercent ?? state.studio.imageScalePercent,
    imageOffsetXPercent:
      state.studio.profile.imageOffsetXPercent ?? state.studio.imageOffsetXPercent,
    imageOffsetYPercent:
      state.studio.profile.imageOffsetYPercent ?? state.studio.imageOffsetYPercent,
    recenterStrategy: normalizeRecenterStrategy(state.studio.profile.recenterStrategy),
  };
}

function getStudioExecutionProfileSummary() {
  return state.commands.length > 0 ? getGeneratedStudioProfileSummary() : buildCurrentStudioProfileSummary();
}

function normalizeLayoutRatios(values, fallbackValues) {
  const fallback = Array.isArray(fallbackValues) && fallbackValues.length > 0 ? fallbackValues : [1];
  const source = Array.isArray(values) && values.length === fallback.length ? values : fallback;
  const safeValues = source.map((value, index) => {
    const numericValue = Number(value);
    const fallbackValue = Number(fallback[index] ?? 1);
    return Number.isFinite(numericValue) && numericValue > 0
      ? numericValue
      : Math.max(PANEL_LAYOUT_RATIO_MIN, fallbackValue);
  });
  const total = safeValues.reduce((sum, value) => sum + value, 0);

  if (!Number.isFinite(total) || total <= 0) {
    return fallback.map((value) => Math.max(PANEL_LAYOUT_RATIO_MIN, Number(value) || 1));
  }

  return safeValues.map((value) => Math.max(PANEL_LAYOUT_RATIO_MIN, value / total));
}

function readPanelLayoutStore() {
  try {
    const rawValue = window.localStorage?.getItem(PANEL_LAYOUT_STORAGE_KEY);
    const parsedValue = rawValue ? JSON.parse(rawValue) : {};
    return parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue)
      ? parsedValue
      : {};
  } catch {
    return {};
  }
}

function writePanelLayoutStore(store) {
  try {
    window.localStorage?.setItem(PANEL_LAYOUT_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Layout persistence is best-effort and should not block the tool UI.
  }
}

function getPanelLayoutElement(layoutId) {
  return els.resizableLayouts.find((layout) => layout.dataset.layoutId === layoutId) ?? null;
}

function getPanelLayoutConfig(layoutId) {
  return PANEL_LAYOUTS[layoutId] ?? null;
}

function getLayoutAxisConfig(layoutConfig, axis) {
  return axis === "x" ? layoutConfig?.columns : layoutConfig?.rows;
}

function syncPanelLayoutSplitterValue(layoutId, axis, splitterIndex) {
  const layoutElement = getPanelLayoutElement(layoutId);
  const layoutConfig = getPanelLayoutConfig(layoutId);
  const axisConfig = getLayoutAxisConfig(layoutConfig, axis);
  const trackPixels = layoutElement && axisConfig
    ? readPanelLayoutAxisTrackPixels(layoutElement, axisConfig, axis)
    : null;

  if (!trackPixels || splitterIndex < 0 || splitterIndex >= trackPixels.length - 1) {
    return;
  }

  const totalPixels = trackPixels.reduce((sum, value) => sum + value, 0);
  const leadingPixels = trackPixels
    .slice(0, splitterIndex + 1)
    .reduce((sum, value) => sum + value, 0);
  const valueNow = totalPixels > 0 ? Math.round((leadingPixels / totalPixels) * 100) : 50;

  els.layoutSplitters
    .filter((splitter) => (
      (splitter.dataset.layoutId ?? "") === layoutId
      && (splitter.dataset.layoutAxis === "y" ? "y" : "x") === axis
      && Number(splitter.dataset.layoutIndex ?? 0) === splitterIndex
    ))
    .forEach((splitter) => {
      splitter.setAttribute("aria-valuemin", "8");
      splitter.setAttribute("aria-valuemax", "92");
      splitter.setAttribute("aria-valuenow", String(valueNow));
    });
}

function syncPanelLayoutSplitterValues(layoutId) {
  const layoutConfig = getPanelLayoutConfig(layoutId);

  if (!layoutConfig) {
    return;
  }

  for (let index = 0; index < layoutConfig.columns.count - 1; index += 1) {
    syncPanelLayoutSplitterValue(layoutId, "x", index);
  }

  for (let index = 0; index < layoutConfig.rows.count - 1; index += 1) {
    syncPanelLayoutSplitterValue(layoutId, "y", index);
  }
}

function applyPanelLayoutAxis(layoutElement, axisConfig, values) {
  if (!layoutElement || !axisConfig) {
    return;
  }

  const ratios = normalizeLayoutRatios(values, axisConfig.defaults);
  axisConfig.vars.forEach((cssVar, index) => {
    layoutElement.style.setProperty(cssVar, `${ratios[index]}fr`);
  });
}

function readPanelLayoutAxisPixels(layoutElement, axisConfig, axis) {
  const computedStyle = window.getComputedStyle(layoutElement);
  const templateValue = axis === "x"
    ? computedStyle.gridTemplateColumns
    : computedStyle.gridTemplateRows;
  const trackValues = templateValue
    .split(" ")
    .map((track) => Number.parseFloat(track))
    .filter((value) => Number.isFinite(value) && value > 0);
  const panelTrackValues = [];

  for (let index = 0; index < trackValues.length && panelTrackValues.length < axisConfig.count; index += 2) {
    panelTrackValues.push(trackValues[index]);
  }

  if (panelTrackValues.length !== axisConfig.count) {
    return null;
  }

  return normalizeLayoutRatios(panelTrackValues, axisConfig.defaults);
}

function getPanelLayoutTrackMinimum(axisConfig, trackIndex, totalPixels) {
  const configuredMinimum = axisConfig?.minPixels?.[trackIndex];

  if (Number.isFinite(configuredMinimum) && configuredMinimum > 0) {
    return configuredMinimum;
  }

  return Math.max(48, totalPixels * PANEL_LAYOUT_RATIO_MIN);
}

function readPanelLayoutAxisTrackPixels(layoutElement, axisConfig, axis) {
  const computedStyle = window.getComputedStyle(layoutElement);
  const templateValue = axis === "x"
    ? computedStyle.gridTemplateColumns
    : computedStyle.gridTemplateRows;
  const trackValues = templateValue
    .split(" ")
    .map((track) => Number.parseFloat(track))
    .filter((value) => Number.isFinite(value) && value > 0);
  const panelTrackValues = [];

  for (let index = 0; index < trackValues.length && panelTrackValues.length < axisConfig.count; index += 2) {
    panelTrackValues.push(trackValues[index]);
  }

  return panelTrackValues.length === axisConfig.count ? panelTrackValues : null;
}

function applyStoredPanelLayouts() {
  const store = readPanelLayoutStore();

  els.resizableLayouts.forEach((layoutElement) => {
    const layoutId = layoutElement.dataset.layoutId ?? "";
    const layoutConfig = getPanelLayoutConfig(layoutId);
    const storedLayout = store[layoutId];

    if (!layoutConfig || !storedLayout || typeof storedLayout !== "object") {
      return;
    }

    applyPanelLayoutAxis(layoutElement, layoutConfig.columns, storedLayout.columns);
    applyPanelLayoutAxis(layoutElement, layoutConfig.rows, storedLayout.rows);
    syncPanelLayoutSplitterValues(layoutId);
  });
}

function persistPanelLayout(layoutId) {
  const layoutElement = getPanelLayoutElement(layoutId);
  const layoutConfig = getPanelLayoutConfig(layoutId);

  if (!layoutElement || !layoutConfig) {
    return;
  }

  const store = readPanelLayoutStore();
  const previousLayout = store[layoutId] && typeof store[layoutId] === "object"
    ? store[layoutId]
    : {};
  const columns = readPanelLayoutAxisPixels(layoutElement, layoutConfig.columns, "x");
  const rows = readPanelLayoutAxisPixels(layoutElement, layoutConfig.rows, "y");

  if (!columns && !rows) {
    return;
  }

  store[layoutId] = {
    columns: columns ?? previousLayout.columns ?? normalizeLayoutRatios(layoutConfig.columns.defaults, layoutConfig.columns.defaults),
    rows: rows ?? previousLayout.rows ?? normalizeLayoutRatios(layoutConfig.rows.defaults, layoutConfig.rows.defaults),
  };
  writePanelLayoutStore(store);
  syncPanelLayoutSplitterValues(layoutId);
}

function updatePanelLayoutAxis(layoutId, axis, splitterIndex, pixelDelta, basePixels = null) {
  const layoutElement = getPanelLayoutElement(layoutId);
  const layoutConfig = getPanelLayoutConfig(layoutId);
  const axisConfig = getLayoutAxisConfig(layoutConfig, axis);

  if (!layoutElement || !axisConfig || splitterIndex < 0 || splitterIndex >= axisConfig.count - 1) {
    return;
  }

  const currentPixels = Array.isArray(basePixels) && basePixels.length === axisConfig.count
    ? basePixels
    : readPanelLayoutAxisTrackPixels(layoutElement, axisConfig, axis);

  if (!currentPixels) {
    return;
  }

  const nextPixels = [...currentPixels];
  const leftIndex = splitterIndex;
  const rightIndex = splitterIndex + 1;
  let leftValue = nextPixels[leftIndex] + pixelDelta;
  let rightValue = nextPixels[rightIndex] - pixelDelta;
  const pairTotalPixels = nextPixels[leftIndex] + nextPixels[rightIndex];
  const totalPixels = currentPixels.reduce((sum, value) => sum + value, 0);
  const leftMinimumPixels = getPanelLayoutTrackMinimum(axisConfig, leftIndex, totalPixels);
  const rightMinimumPixels = getPanelLayoutTrackMinimum(axisConfig, rightIndex, totalPixels);
  const minimumPairPixels = leftMinimumPixels + rightMinimumPixels;

  if (pairTotalPixels <= minimumPairPixels) {
    return;
  }

  if (leftValue < leftMinimumPixels) {
    leftValue = leftMinimumPixels;
    rightValue = pairTotalPixels - leftMinimumPixels;
  } else if (rightValue < rightMinimumPixels) {
    rightValue = rightMinimumPixels;
    leftValue = pairTotalPixels - rightMinimumPixels;
  }

  nextPixels[leftIndex] = leftValue;
  nextPixels[rightIndex] = rightValue;
  applyPanelLayoutAxis(layoutElement, axisConfig, nextPixels);
  syncPanelLayoutSplitterValue(layoutId, axis, splitterIndex);
}

function initializePanelLayoutSplitters() {
  applyStoredPanelLayouts();

  els.layoutSplitters.forEach((splitter) => {
    const layoutId = splitter.dataset.layoutId ?? "";
    const axis = splitter.dataset.layoutAxis === "y" ? "y" : "x";
    const splitterIndex = Number(splitter.dataset.layoutIndex ?? 0);

    syncPanelLayoutSplitterValue(layoutId, axis, splitterIndex);

    splitter.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) {
        return;
      }

      const startClientPosition = axis === "x" ? event.clientX : event.clientY;
      const layoutElement = getPanelLayoutElement(layoutId);
      const layoutConfig = getPanelLayoutConfig(layoutId);
      const axisConfig = getLayoutAxisConfig(layoutConfig, axis);
      const startPixels = layoutElement && axisConfig
        ? readPanelLayoutAxisTrackPixels(layoutElement, axisConfig, axis)
        : null;

      if (!startPixels) {
        return;
      }

      splitter.classList.add("dragging");
      splitter.setPointerCapture?.(event.pointerId);
      document.body.classList.add("layout-resizing");
      document.body.classList.toggle("layout-resizing-y", axis === "y");
      event.preventDefault();

      const handlePointerMove = (moveEvent) => {
        const nextClientPosition = axis === "x" ? moveEvent.clientX : moveEvent.clientY;
        const pixelDelta = nextClientPosition - startClientPosition;

        if (pixelDelta !== 0) {
          updatePanelLayoutAxis(layoutId, axis, splitterIndex, pixelDelta, startPixels);
        }
      };

      const finishDrag = () => {
        splitter.classList.remove("dragging");
        document.body.classList.remove("layout-resizing", "layout-resizing-y");
        persistPanelLayout(layoutId);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", finishDrag);
        window.removeEventListener("pointercancel", finishDrag);
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", finishDrag, { once: true });
      window.addEventListener("pointercancel", finishDrag, { once: true });
    });

    splitter.addEventListener("keydown", (event) => {
      const layoutId = splitter.dataset.layoutId ?? "";
      const axis = splitter.dataset.layoutAxis === "y" ? "y" : "x";
      const splitterIndex = Number(splitter.dataset.layoutIndex ?? 0);
      const step = event.shiftKey ? 0.06 : 0.025;
      let delta = 0;

      if (axis === "x" && event.key === "ArrowLeft") {
        delta = -step;
      } else if (axis === "x" && event.key === "ArrowRight") {
        delta = step;
      } else if (axis === "y" && event.key === "ArrowUp") {
        delta = -step;
      } else if (axis === "y" && event.key === "ArrowDown") {
        delta = step;
      } else {
        return;
      }

      const layoutElement = getPanelLayoutElement(layoutId);
      const layoutRect = layoutElement?.getBoundingClientRect();
      const basisPixels = axis === "x" ? layoutRect?.width : layoutRect?.height;

      if (basisPixels) {
        updatePanelLayoutAxis(layoutId, axis, splitterIndex, delta * basisPixels);
        persistPanelLayout(layoutId);
      }

      event.preventDefault();
    });
  });
}

els.pageTabs.forEach((button) => {
  button.addEventListener("click", () => {
    switchPage(button.dataset.pageTarget ?? "studio");
  });
});

els.sizeSelect.addEventListener("change", () => {
  state.studio.canvasSize = Number(els.sizeSelect.value);
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.brushSizeSelect.addEventListener("change", () => {
  state.studio.brushSize = Number(els.brushSizeSelect.value);
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.brushShapeSelect.addEventListener("change", () => {
  state.studio.brushShape = normalizeBrushShapeValue(els.brushShapeSelect.value);
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.brushOptionButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const brushShape = button.dataset.brushShapeOption ?? "square";
    const brushSize = Number(button.dataset.brushSizeOption ?? state.studio.brushSize);
    setStudioBrushSelection(brushShape, brushSize);
  });
});

els.templateCategorySelect.addEventListener("change", () => {
  state.studio.templateCategory = els.templateCategorySelect.value || "all";
  syncStudioTemplateOptions();
  syncStudioUi();
});

els.templateSelect.addEventListener("change", () => {
  const nextTemplateId = els.templateSelect.value || "none";
  const changed = nextTemplateId !== state.studio.templateId;
  applySelectedStudioTemplate(nextTemplateId);
  syncStudioUi();

  if (changed) {
    scheduleStudioPreviewRefresh();
  }
});

els.scaleRange.addEventListener("input", () => {
  setStudioImageScalePercent(els.scaleRange.value);
});

els.offsetXRange.addEventListener("input", () => {
  setStudioImageOffsetXPercent(els.offsetXRange.value);
});

els.offsetYRange.addEventListener("input", () => {
  setStudioImageOffsetYPercent(els.offsetYRange.value);
});

els.recenterStrategyCheckbox.addEventListener("change", () => {
  state.studio.recenterStrategy = els.recenterStrategyCheckbox.checked ? "time-saving" : "off";
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.contourFillSelect?.addEventListener("change", () => {
  state.studio.contourFill = normalizeContourFillMode(els.contourFillSelect.value);
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.brushPickerMemoryCheckbox?.addEventListener("change", () => {
  state.studio.brushPickerRemembersSelection = els.brushPickerMemoryCheckbox.checked === true;
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.scaleInput.addEventListener("change", () => {
  setStudioImageScalePercent(els.scaleInput.value);
});

els.scaleInput.addEventListener("blur", () => {
  syncStudioUi();
});

els.offsetXInput.addEventListener("change", () => {
  setStudioImageOffsetXPercent(els.offsetXInput.value);
});

els.offsetXInput.addEventListener("blur", () => {
  syncStudioUi();
});

els.offsetYInput.addEventListener("change", () => {
  setStudioImageOffsetYPercent(els.offsetYInput.value);
});

els.offsetYInput.addEventListener("blur", () => {
  syncStudioUi();
});

els.colorModeSelect.addEventListener("change", () => {
  const nextMode = els.colorModeSelect.value;
  state.studio.colorMode =
    nextMode === "official" || nextMode === "palette" ? nextMode : "mono";
  syncStudioColorCountOptions();
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.colorCountSelect.addEventListener("change", () => {
  state.studio.colorCount = Number(els.colorCountSelect.value || state.studio.colorCount);
  state.studio.colorCountByMode = rememberStudioColorCount(
    state.studio.colorCountByMode,
    state.studio.colorMode,
    state.studio.colorCount,
  );
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.autoRemoveBackgroundCheckbox.addEventListener("change", () => {
  state.studio.removeBackground = els.autoRemoveBackgroundCheckbox.checked;
  syncStudioUi();
  scheduleStudioPreviewRefresh();
});

els.previewGuideSelect.addEventListener("change", () => {
  const nextMode = els.previewGuideSelect.value;
  state.studio.previewGuideMode =
    nextMode === "quad" || nextMode === "quarter" || nextMode === "eighth" ? nextMode : "none";
  syncStudioUi();
});

els.thresholdRange.addEventListener("input", () => {
  els.thresholdValue.textContent = els.thresholdRange.value;
  scheduleStudioPreviewRefresh();
});

[els.studioPortSelect, els.firmwarePortSelect, els.controllerPortSelect, els.timingPortSelect].forEach((select) => {
  select.addEventListener("change", () => {
    state.selectedPortPath = select.value;
    state.missingSelectedPortPath = null;
    renderPortSelects();
    syncStudioUi();
    syncFirmwareUi();
    syncControllerUi();
    syncTimingLabUi();
    syncTimingLabUi();
  });
});

els.timingStepSelect.addEventListener("change", () => {
  state.timingLab.quickStep = Number(els.timingStepSelect.value || state.timingLab.quickStep);
  syncTimingLabUi();
});

els.timingInputDelayRange.addEventListener("input", () => {
  setSharedInputDelay(els.timingInputDelayRange.value);
});

els.timingInputDelayInput.addEventListener("change", () => {
  setSharedInputDelay(els.timingInputDelayInput.value);
});

els.timingInputDelayInput.addEventListener("blur", () => {
  syncTimingLabUi();
});

els.timingButtonPressRange.addEventListener("input", () => {
  setSharedButtonPressDuration(els.timingButtonPressRange.value);
});

els.timingButtonPressInput.addEventListener("change", () => {
  setSharedButtonPressDuration(els.timingButtonPressInput.value);
});

els.timingButtonPressInput.addEventListener("blur", () => {
  syncTimingLabUi();
});

els.timingResetButton.addEventListener("click", () => {
  resetSharedTiming();
});

els.firmwareEnvSelect.addEventListener("change", () => {
  state.firmware.environmentId = els.firmwareEnvSelect.value;
  syncFirmwareUi();
});

els.firmwareModelSelect.addEventListener("change", () => {
  state.firmware.switchModelId = els.firmwareModelSelect.value;
  syncFirmwareUi();
});

els.refreshPortsButton.addEventListener("click", async () => {
  await refreshPorts({
    log: (message) => appendLog(els.studioLogOutput, message),
  });
});

els.studioOpenControllerButton.addEventListener("click", () => {
  switchPage("controller");
});

els.firmwareOpenControllerButton.addEventListener("click", () => {
  switchPage("controller");
});

els.firmwareRefreshButton.addEventListener("click", async () => {
  await refreshPorts({
    log: (message) => appendLog(els.firmwareLogOutput, message),
  });
});

els.firmwareInstallToolingButton.addEventListener("click", async () => {
  await startFirmwareToolingInstall();
});

els.firmwareStopButton.addEventListener("click", async () => {
  await stopFirmwareFlash();
});

els.installCp210xDriverButton.addEventListener("click", async () => {
  await startWindowsSerialDriverInstall("cp210x");
});

els.installCh341DriverButton.addEventListener("click", async () => {
  await startWindowsSerialDriverInstall("ch341");
});

els.controllerRefreshButton.addEventListener("click", async () => {
  await refreshPorts({
    log: (message) => appendLog(els.controllerLogOutput, message),
  });
});

els.imageInput.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];

  if (!file) {
    return;
  }

  state.imageDataUrl = await readFileAsDataUrl(file);
  state.imageSourceLabel = file.name;
  els.fileLabel.textContent = `${file.name} · ${(file.size / 1024).toFixed(1)} KB`;
  appendLog(els.studioLogOutput, `已载入图片：${file.name}`);
  syncStudioUi();
  scheduleStudioPreviewRefresh({ immediate: true });
});

els.quickStartButton.addEventListener("click", async () => {
  const generated = await generateStudioCommands({
    logPrefix: "开始一键生成并绘制...",
  });

  if (!generated) {
    return;
  }

  await executeStudioCommands({
    logPrefix: `开始发送到设备：${state.selectedPortPath}`,
  });
});

els.generateButton.addEventListener("click", async () => {
  await generateStudioCommands({
    logPrefix: "开始生成预览和命令...",
  });
});

els.executeButton.addEventListener("click", async () => {
  await executeStudioCommands({
    logPrefix: `开始发送到设备：${state.selectedPortPath}`,
  });
});

els.pauseExecutionButton.addEventListener("click", async () => {
  await sendStudioExecutionControl("pause", "暂停绘制");
});

els.resumeExecutionButton.addEventListener("click", async () => {
  await sendStudioExecutionControl("resume", "继续绘制");
});

els.stopExecutionButton.addEventListener("click", async () => {
  await sendStudioExecutionControl("stop", "中断并保存恢复点");
});

els.resetExecutionButton.addEventListener("click", async () => {
  const shouldReset = confirmUi(
    "将请求设备清空队列并重置绘制状态。若设备断开，请先检查是否已停笔。继续吗？",
  );

  if (!shouldReset) {
    return;
  }

  await sendStudioExecutionControl("reset", "重试停笔并重置");
});

els.recoverySessionList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-session-action]");

  if (!button) {
    return;
  }

  const sessionId = button.dataset.sessionId ?? "";

  if (!sessionId) {
    return;
  }

  if (button.dataset.sessionAction === "resume") {
    await resumeRecoverySession(sessionId);
    return;
  }

  if (button.dataset.sessionAction === "discard") {
    await discardRecoverySession(sessionId);
  }
});

function findStudioTemplateById(templateId) {
  return (
    state.studio.templates.find((template) => template.id === templateId) ?? {
      id: "none",
      label: "无模板（正方形）",
      category: "base",
      maskUrl: "",
      previewUrl: "",
    }
  );
}

function getFilteredStudioTemplates() {
  if (state.studio.templateCategory === "all") {
    return state.studio.templates;
  }

  return state.studio.templates.filter(
    (template) => template.id === "none" || template.category === state.studio.templateCategory,
  );
}

function applySelectedStudioTemplate(templateId) {
  const nextTemplate = findStudioTemplateById(templateId) ?? findStudioTemplateById("none");

  if (!nextTemplate) {
    return;
  }

  state.studio.templateId = nextTemplate.id;
  state.studio.templateLabel = nextTemplate.label;

  if (
    state.studio.templateCategory !== "all" &&
    nextTemplate.id !== "none" &&
    nextTemplate.category !== state.studio.templateCategory
  ) {
    state.studio.templateCategory = nextTemplate.category;
  }
}

function syncStudioTemplateOptions() {
  const categoryOptions = ["all", ...new Set(
    state.studio.templates
      .map((template) => template.category)
      .filter((category) => category !== "base"),
  )];
  const nextCategory = categoryOptions.includes(state.studio.templateCategory)
    ? state.studio.templateCategory
    : "all";
  state.studio.templateCategory = nextCategory;
  els.templateCategorySelect.innerHTML = "";

  categoryOptions.forEach((category) => {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = TEMPLATE_CATEGORY_LABELS[category] ?? category;
    option.selected = category === nextCategory;
    els.templateCategorySelect.appendChild(option);
  });

  const filteredTemplates = getFilteredStudioTemplates();

  if (!filteredTemplates.some((template) => template.id === state.studio.templateId)) {
    const fallbackTemplate = filteredTemplates[0] ?? findStudioTemplateById("none");
    applySelectedStudioTemplate(fallbackTemplate?.id ?? "none");
  }

  els.templateSelect.innerHTML = "";

  filteredTemplates.forEach((template) => {
    const option = document.createElement("option");
    option.value = template.id;
    option.textContent = template.label;
    option.selected = template.id === state.studio.templateId;
    els.templateSelect.appendChild(option);
  });
}

function renderStudioTemplatePreview() {
  const template = findStudioTemplateById(state.studio.templateId) ?? findStudioTemplateById("none");
  const previewUrl = template?.previewUrl ?? "";

  if (previewUrl) {
    els.templatePreviewImage.src = previewUrl;
    els.templatePreviewImage.classList.add("visible");
  } else {
    els.templatePreviewImage.removeAttribute("src");
    els.templatePreviewImage.classList.remove("visible");
  }

  els.templatePreviewLabel.textContent = template?.label ?? "无模板（正方形）";
}

function clearPreviewTemplateOverlay() {
  els.previewTemplateOverlay.removeAttribute("src");
  els.previewTemplateOverlay.classList.remove("visible");
}

async function updatePreviewTemplateOverlay() {
  const template = findStudioTemplateById(state.studio.templateId);
  const maskUrl = template?.maskUrl ?? "";

  if (!template || template.id === "none" || !maskUrl) {
    clearPreviewTemplateOverlay();
    return;
  }

  try {
    const overlayUrl = await buildTemplateOverlayDataUrl(maskUrl);

    if (template.id !== state.studio.templateId) {
      return;
    }

    els.previewTemplateOverlay.src = overlayUrl;
    els.previewTemplateOverlay.classList.add("visible");
  } catch (error) {
    if (template.id === state.studio.templateId) {
      clearPreviewTemplateOverlay();
    }

    console.warn(`Failed to build template overlay for ${template.id}.`, error);
  }
}

async function buildTemplateOverlayDataUrl(previewUrl) {
  if (studioTemplateOverlayCache.has(previewUrl)) {
    return studioTemplateOverlayCache.get(previewUrl);
  }

  const image = await loadImageElement(previewUrl);
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth || 256;
  canvas.height = image.naturalHeight || 256;
  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context) {
    return previewUrl;
  }

  context.drawImage(image, 0, 0);
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;

  for (let index = 0; index < data.length; index += 4) {
    const alpha = data[index + 3] ?? 0;
    data[index] = 19;
    data[index + 1] = 34;
    data[index + 2] = 56;
    data[index + 3] = alpha > 0 ? 0 : 176;
  }

  context.putImageData(imageData, 0, 0);
  const overlayUrl = canvas.toDataURL("image/png");
  studioTemplateOverlayCache.set(previewUrl, overlayUrl);
  return overlayUrl;
}

async function loadDrawingTemplates() {
  const response = await fetch("/api/drawing-templates");
  const payload = await response.json();

  if (!response.ok) {
    throw new Error(payload.error ?? "加载图纸模板失败");
  }

  state.studio.templates = Array.isArray(payload.templates) ? payload.templates : [];

  if (state.studio.templates.length === 0) {
    state.studio.templates = [
      {
        id: "none",
        label: "无模板（正方形）",
        category: "base",
        maskUrl: "",
        previewUrl: "",
      },
    ];
  }

  applySelectedStudioTemplate(state.studio.templateId);
  syncStudioTemplateOptions();
  renderStudioTemplatePreview();
  await updatePreviewTemplateOverlay();
}

async function generateStudioCommands({ logPrefix }) {
  if (!state.imageDataUrl) {
    appendLog(els.studioLogOutput, "请先选择图片。");
    return false;
  }

  cancelStudioPreviewRefresh();
  setStudioBusy(true);
  appendLog(els.studioLogOutput, logPrefix);

  try {
    const payload = await requestStudioGeneration();

    if (!payload) {
      return false;
    }

    applyGeneratedStudioPayload(payload);
    appendLog(
      els.studioLogOutput,
      `生成完成：${payload.stats.commandCount} 条命令，预计耗时 ${payload.stats.estimatedRuntimeLabel}`,
    );
    if (normalizeRecenterStrategy(payload.profile?.recenterStrategy) === "time-saving") {
      appendLog(els.studioLogOutput, `回中优化：${formatRecenterStats(payload.stats.pathStats)}`);
    }
    return true;
  } catch (error) {
    appendLog(els.studioLogOutput, `生成失败：${getErrorMessage(error)}`);
    return false;
  } finally {
    setStudioBusy(false);
  }
}

function buildStudioGeneratePayload() {
  return {
    imageDataUrl: state.imageDataUrl,
    size: state.studio.canvasSize,
    brushSize: state.studio.brushSize,
    brushShape: normalizeBrushShapeValue(state.studio.brushShape),
    templateId: state.studio.templateId,
    imageScalePercent: state.studio.imageScalePercent,
    imageOffsetXPercent: state.studio.imageOffsetXPercent,
    imageOffsetYPercent: state.studio.imageOffsetYPercent,
    mode: state.studio.colorMode,
    colors: state.studio.colorCount,
    resizeMode: "contain",
    threshold: Number(els.thresholdRange.value),
    previewScale: 12,
    removeBackground: state.studio.removeBackground,
    inputDelay: state.sharedTiming.inputDelay,
    buttonPressDuration: state.sharedTiming.buttonPressDuration,
    recenterStrategy: normalizeRecenterStrategy(state.studio.recenterStrategy),
    contourFill: normalizeContourFillMode(state.studio.contourFill),
    brushPickerRemembersSelection: state.studio.brushPickerRemembersSelection !== false,
    compact: true,
  };
}

async function requestStudioGeneration() {
  const requestSerial = ++studioGenerateRequestSerial;
  const response = await fetch("/api/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(buildStudioGeneratePayload()),
  });
  const payload = await response.json();

  if (!response.ok) {
    throw new Error(payload.error ?? "生成失败");
  }

  if (requestSerial !== studioGenerateRequestSerial) {
    return null;
  }

  return payload;
}

function applyGeneratedStudioPayload(payload) {
  const previewCommands = Array.isArray(payload.commands)
    ? payload.commands
    : Array.isArray(payload.commandsPreview)
      ? payload.commandsPreview
      : [];
  state.planId = typeof payload.planId === "string" ? payload.planId : null;
  state.commandCount =
    typeof payload.stats?.commandCount === "number"
      ? payload.stats.commandCount
      : previewCommands.length;
  state.commandsTruncated = payload.commandsTruncated === true;
  state.commands = previewCommands;
  state.studio.resumePlan = payload.resumePlan ?? null;
  state.studio.usedColorIndexes = Array.isArray(payload.stats.usedColorIndexes)
    ? payload.stats.usedColorIndexes
    : [];
  state.studio.generatedPalette = Array.isArray(payload.profile.palette)
    ? payload.profile.palette
    : [];
  state.studio.profile = {
    baudRate: payload.profile.baudRate ?? 115200,
    ackTimeoutMs: payload.profile.ackTimeoutMs ?? 5000,
    commandRetryCount: payload.profile.commandRetryCount ?? 1,
    inputDelay: payload.profile.inputDelay ?? state.sharedTiming.inputDelay,
    buttonPressDuration:
      payload.profile.buttonPressDuration ?? state.sharedTiming.buttonPressDuration,
    homeDuration: payload.profile.homeDuration ?? state.sharedTiming.homeDuration,
    brushSize: payload.profile.brushSize ?? state.studio.brushSize,
    brushShape: normalizeBrushShapeValue(payload.profile.brushShape),
    colorMode:
      payload.profile.colorMode === "official" || payload.profile.colorMode === "palette"
        ? payload.profile.colorMode
        : "mono",
    templateId: payload.profile.templateId ?? state.studio.templateId,
    templateLabel: payload.profile.templateLabel ?? state.studio.templateLabel,
    imageScalePercent: payload.profile.imageScalePercent ?? state.studio.imageScalePercent,
    imageOffsetXPercent:
      payload.profile.imageOffsetXPercent ?? state.studio.imageOffsetXPercent,
    imageOffsetYPercent:
      payload.profile.imageOffsetYPercent ?? state.studio.imageOffsetYPercent,
    recenterStrategy: normalizeRecenterStrategy(payload.profile.recenterStrategy),
    contourFill: normalizeContourFillMode(
      payload.profile.contourFill ?? payload.profile.turbo?.contourFill ?? state.studio.contourFill,
    ),
    brushPickerRemembersSelection:
      typeof payload.profile.brushPickerRemembersSelection === "boolean"
        ? payload.profile.brushPickerRemembersSelection
        : typeof payload.profile.turbo?.brushPickerRemembersSelection === "boolean"
          ? payload.profile.turbo.brushPickerRemembersSelection
          : state.studio.brushPickerRemembersSelection,
  };
  state.studio.brushSize = payload.profile.brushSize ?? state.studio.brushSize;
  state.studio.brushShape = normalizeBrushShapeValue(payload.profile.brushShape);
  applySelectedStudioTemplate(payload.profile.templateId ?? state.studio.templateId);
  state.studio.imageScalePercent =
    payload.profile.imageScalePercent ?? state.studio.imageScalePercent;
  state.studio.imageOffsetXPercent =
    payload.profile.imageOffsetXPercent ?? state.studio.imageOffsetXPercent;
  state.studio.imageOffsetYPercent =
    payload.profile.imageOffsetYPercent ?? state.studio.imageOffsetYPercent;
  state.studio.colorMode =
    payload.profile.colorMode === "official" || payload.profile.colorMode === "palette"
      ? payload.profile.colorMode
      : "mono";
  state.studio.colorCount = payload.profile.colorCount ?? state.studio.colorCount;
  state.studio.colorCountByMode = rememberStudioColorCount(
    state.studio.colorCountByMode,
    state.studio.colorMode,
    state.studio.colorCount,
  );
  state.studio.removeBackground = payload.profile.removeBackground === true;

  els.commandsOutput.value = state.commandsTruncated
    ? `${state.commands.join("\n")}\n# ... 共 ${state.commandCount} 条命令（仅预览前 ${state.commands.length} 条；复制或下载会获取完整脚本）`
    : state.commands.join("\n");
  els.previewImage.src = payload.previewDataUrl;
  els.previewImage.classList.add("visible");
  els.previewEmpty.classList.add("hidden");
  void updatePreviewTemplateOverlay();
  if (payload.profile.colorMode === "mono") {
    els.statColors.textContent = "黑 / 白";
  } else if (payload.profile.colorMode === "official") {
    els.statColors.textContent = `${payload.stats.usedColorIndexes.length} / ${state.studio.colorCount} 官方色`;
  } else {
    els.statColors.textContent = `${payload.stats.usedColorIndexes.length} / ${state.studio.colorCount} 自动量化色`;
  }
  els.statPixels.textContent = String(payload.stats.totalPixels);
  const recenterStrategy = normalizeRecenterStrategy(payload.profile?.recenterStrategy);
  const recenterStatsLabel =
    recenterStrategy === "time-saving" && payload.stats.pathStats
      ? ` · ${formatRecenterStats(payload.stats.pathStats)}`
      : "";
  const fillCount = Number(payload.stats?.fillCount ?? payload.stats?.plannerStats?.fillCount ?? 0);
  state.studio.fillCount = fillCount;
  const backgroundPreFilled = Boolean(
    payload.stats?.backgroundPreFilled ?? payload.stats?.plannerStats?.backgroundPreFilled,
  );
  const fillStatsLabel =
    fillCount > 0
      ? backgroundPreFilled
        ? ` · 油漆桶 ${fillCount} 次（含背景预填充）`
        : ` · 油漆桶 ${fillCount} 次`
      : state.studio.profile.contourFill !== "off" ? " · 油漆桶 0 次" : "";
  els.statCommands.textContent = payload.stats.pathStats
    ? `${payload.stats.commandCount} · L ${payload.stats.pathStats.lineRunCount}${fillStatsLabel}${recenterStatsLabel}`
    : `${payload.stats.commandCount}${fillStatsLabel}`;
  els.statRuntime.textContent = payload.stats.estimatedRuntimeLabel;
  void updatePreviewBounds(payload);
  renderOfficialPalettePreview();
}

function renderPreviewBounds(profile, imageBounds) {
  const canvasWidth = profile?.canvasWidth ?? state.studio.canvasSize;
  const canvasHeight = profile?.canvasHeight ?? state.studio.canvasSize;

  els.statCanvasSize.textContent = `${canvasWidth}x${canvasHeight}`;
  els.statCanvasRange.textContent = `x: 0-${canvasWidth - 1} · y: 0-${canvasHeight - 1}`;

  if (!imageBounds) {
    els.statImageSize.textContent = "空白";
    els.statImageScale.textContent = `缩放 ${state.studio.imageScalePercent}%`;
    els.statImageOrigin.textContent = "-";
    els.statImageRange.textContent = "当前没有落在画布内的有效像素";
    return;
  }

  els.statImageSize.textContent = `${imageBounds.width}x${imageBounds.height}`;
  els.statImageScale.textContent = `缩放 ${profile?.imageScalePercent ?? state.studio.imageScalePercent}%`;
  els.statImageOrigin.textContent = `(${imageBounds.x}, ${imageBounds.y})`;
  els.statImageRange.textContent =
    `x: ${imageBounds.x}-${imageBounds.maxX} · y: ${imageBounds.y}-${imageBounds.maxY}`;
}

async function updatePreviewBounds(payload) {
  const requestSerial = ++studioPreviewBoundsRequestSerial;
  const canvasWidth = payload?.profile?.canvasWidth ?? state.studio.canvasSize;
  const canvasHeight = payload?.profile?.canvasHeight ?? state.studio.canvasSize;
  const bounds =
    payload?.stats?.imageBounds ??
    (await computeImageBoundsFromPreview(payload?.previewDataUrl, canvasWidth, canvasHeight));

  if (requestSerial !== studioPreviewBoundsRequestSerial) {
    return;
  }

  renderPreviewBounds(payload?.profile, bounds);
}

async function computeImageBoundsFromPreview(previewDataUrl, canvasWidth, canvasHeight) {
  if (!previewDataUrl) {
    return null;
  }

  const image = await loadImageElement(previewDataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context) {
    return null;
  }

  context.drawImage(image, 0, 0);
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      const alpha = data[(y * canvas.width + x) * 4 + 3];

      if (alpha <= 0) {
        continue;
      }

      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }

  const scaleX = canvas.width / canvasWidth;
  const scaleY = canvas.height / canvasHeight;
  const normalizedMinX = Math.max(0, Math.floor(minX / scaleX));
  const normalizedMinY = Math.max(0, Math.floor(minY / scaleY));
  const normalizedMaxX = Math.min(canvasWidth - 1, Math.floor(maxX / scaleX));
  const normalizedMaxY = Math.min(canvasHeight - 1, Math.floor(maxY / scaleY));

  return {
    x: normalizedMinX,
    y: normalizedMinY,
    width: normalizedMaxX - normalizedMinX + 1,
    height: normalizedMaxY - normalizedMinY + 1,
    maxX: normalizedMaxX,
    maxY: normalizedMaxY,
  };
}

function cancelStudioPreviewRefresh() {
  if (studioPreviewRefreshTimer !== null) {
    window.clearTimeout(studioPreviewRefreshTimer);
    studioPreviewRefreshTimer = null;
  }
}

function scheduleStudioPreviewRefresh(options = {}) {
  if (
    !state.imageDataUrl ||
    state.studio.busy ||
    isStudioExecutionActive() ||
    isRoundLargeBrushSelection(state.studio.brushShape, state.studio.brushSize)
  ) {
    return;
  }

  cancelStudioPreviewRefresh();

  const delayMs = options.immediate === true ? 0 : 180;
  studioPreviewRefreshTimer = window.setTimeout(() => {
    studioPreviewRefreshTimer = null;
    void refreshStudioPreview();
  }, delayMs);
}

async function refreshStudioPreview() {
  if (
    !state.imageDataUrl ||
    state.studio.busy ||
    isStudioExecutionActive() ||
    isRoundLargeBrushSelection(state.studio.brushShape, state.studio.brushSize)
  ) {
    return false;
  }

  try {
    const payload = await requestStudioGeneration();

    if (!payload) {
      return false;
    }

    applyGeneratedStudioPayload(payload);
    syncStudioUi();
    return true;
  } catch {
    return false;
  }
}

async function resolveFullPlanCommandsText() {
  if (state.planId && state.commandsTruncated) {
    const response = await fetch(`/api/plans/${encodeURIComponent(state.planId)}/commands`);
    if (response.ok) {
      return await response.text();
    }
  }

  return `${state.commands.join("\n")}\n`;
}

async function executeStudioCommands({ logPrefix }) {
  if (state.commandCount === 0 && !state.commands.length) {
    appendLog(els.studioLogOutput, "没有可执行的命令。");
    return false;
  }

  if (!state.selectedPortPath) {
    appendLog(els.studioLogOutput, "请先选择一个串口设备。");
    return false;
  }

  if (!isControllerReadyForStudio()) {
    appendLog(els.studioLogOutput, "开始绘制前，请先到“手柄测试”页把手柄连接状态跑到“已就绪”。");
    switchPage("controller");
    return false;
  }

  if (state.studio.fillCount > 0 && !confirmUi(
    "本次会使用油漆桶。请确认是空白白色画布，画笔已选中且光标居中。旧内容或轮廓缺口会导致填色错误。不确定时请取消，关闭油漆桶后重新生成。现在开始绘制吗？",
  )) {
    return false;
  }

  appendLog(els.studioLogOutput, logPrefix);

  setStudioBusy(true);

  try {
    const startBody = {
      target: "serial",
      ...(state.planId
        ? { planId: state.planId }
        : { commands: state.commands, resumePlan: state.studio.resumePlan }),
      sourceLabel: state.imageSourceLabel ?? "untitled-drawing",
      profileSummary: {
        ...getStudioExecutionProfileSummary(),
      },
      portPath: state.selectedPortPath,
      baudRate: state.studio.profile.baudRate,
      ackTimeoutMs: state.studio.profile.ackTimeoutMs,
      retries: state.studio.profile.commandRetryCount,
    };

    const response = await fetch("/api/execution/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(startBody),
    });
    const payload = await response.json();

    if (!response.ok) {
      applySerialSessionSnapshot(payload.session);
      throw new Error(payload.error ?? "执行失败");
    }

    applySerialSessionSnapshot(payload.session);
    applyStudioExecutionSnapshot(payload.execution);
    await refreshRecoverySessions();
    if (payload.recoverySession?.commandsFilePath) {
      appendLog(els.studioLogOutput, `恢复脚本已保存：${payload.recoverySession.commandsFilePath}`);
    }
    startStudioExecutionPolling();
    return true;
  } catch (error) {
    appendLog(els.studioLogOutput, `执行失败：${getErrorMessage(error)}`);
    return false;
  } finally {
    setStudioBusy(false);
  }
}

els.copyButton.addEventListener("click", async () => {
  if (state.commandCount === 0 && !state.commands.length) {
    return;
  }

  const text = await resolveFullPlanCommandsText();
  await writeClipboardText(text.trimEnd());
  appendLog(els.studioLogOutput, "脚本已复制到剪贴板。");
});

els.downloadButton.addEventListener("click", async () => {
  if (state.commandCount === 0 && !state.commands.length) {
    return;
  }

  const text = await resolveFullPlanCommandsText();
  const blob = new Blob([text], {
    type: "text/plain;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "switch-auto-draw-commands.txt";
  link.click();
  URL.revokeObjectURL(url);
  appendLog(els.studioLogOutput, "脚本文件已下载。");
});

els.studioCopyLogButton.addEventListener("click", async () => {
  await copyLog(els.studioLogOutput);
});

els.studioClearLogButton.addEventListener("click", () => {
  clearLog(els.studioLogOutput);
});

els.firmwareFlashButton.addEventListener("click", async () => {
  await startFirmwareFlash();
});

els.firmwareCopyLogButton.addEventListener("click", async () => {
  await copyLog(els.firmwareLogOutput);
});

els.firmwareClearLogButton.addEventListener("click", () => {
  clearLog(els.firmwareLogOutput);
});

async function startFirmwareFlash() {
  if (!state.selectedPortPath) {
    appendLog(
      els.firmwareLogOutput,
      state.missingSelectedPortPath
        ? `之前选择的串口 ${state.missingSelectedPortPath} 已断开，请重新选择目标设备后再刷入。`
        : "请先选择要刷入的串口设备。",
    );
    return;
  }

  try {
    state.firmware.flashLineCount = 0;
    const response = await fetch("/api/firmware/flash", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        switchModelId: state.firmware.switchModelId,
        environmentId: state.firmware.environmentId,
        portPath: state.selectedPortPath,
      }),
    });
    const payload = await response.json();

    applySerialSessionSnapshot(payload.session);

    if (!response.ok) {
      throw new Error(payload.error ?? "刷入固件失败");
    }

    applyFirmwareFlashSnapshot(payload.flash);
    pollFirmwareFlash();
  } catch (error) {
    setFirmwareBusy(false);
    setFirmwareResult({
      status: "error",
      title: "固件刷入失败",
      detail: summarizeFirmwareError(getErrorMessage(error)),
      environmentLabel:
        state.firmwareEnvironments.find((item) => item.id === state.firmware.environmentId)?.label ??
        state.firmware.environmentId,
      portPath: state.selectedPortPath || "-",
    });
    appendLog(els.firmwareLogOutput, `刷入失败：${getErrorMessage(error)}`);
    syncFirmwareUi();
  }
}

async function stopFirmwareFlash() {
  if (!state.firmware.busy) {
    return;
  }

  try {
    const response = await fetch("/api/firmware/flash/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const payload = await response.json();

    applySerialSessionSnapshot(payload.session);

    if (!response.ok) {
      throw new Error(payload.error ?? "停止刷入失败");
    }

    applyFirmwareFlashSnapshot(payload.flash);
  } catch (error) {
    appendLog(els.firmwareLogOutput, `停止刷入失败：${getErrorMessage(error)}`);
  } finally {
    syncFirmwareUi();
  }
}

function formatFirmwarePortLabel(flash) {
  if (flash?.uploadPortPath) {
    return flash.uploadPortPath;
  }

  if (flash?.fallbackToAutoDetect && flash?.selectedPortPath) {
    return `自动检测（初始选择 ${flash.selectedPortPath}）`;
  }

  if (flash?.selectedPortPath) {
    return flash.selectedPortPath;
  }

  return "-";
}

function updateFirmwareResultFromFlashSnapshot(flash) {
  const environmentLabel =
    flash?.environmentLabel ??
    state.firmwareEnvironments.find((item) => item.id === state.firmware.environmentId)?.label ??
    state.firmware.environmentId;
  const portPath = formatFirmwarePortLabel(flash);

  if (flash?.status === "running") {
    const detail = flash.fallbackToAutoDetect
      ? "固定端口刷入失败，正在改用 PlatformIO 自动探测可用端口重试。"
      : flash.uploadPortPath
        ? "PlatformIO 正在按当前选中的串口编译并上传固件，请稍等片刻。"
        : "PlatformIO 正在准备按当前选中的串口上传固件，请稍等片刻。";
    setFirmwareResult({
      status: "running",
      title: "正在刷入固件",
      detail,
      environmentLabel,
      portPath,
    });
    return;
  }

  if (flash?.status === "completed") {
    const detail = flash.fallbackToAutoDetect
      ? "固定端口失败后已自动改用 PlatformIO 串口探测并刷入成功。下一步请去“手柄测试”页读取设备信息并确认连接状态。"
      : "设备已经写入完成。下一步请去“手柄测试”页读取设备信息并确认连接状态。";
    setFirmwareResult({
      status: "success",
      title: "固件刷入成功",
      detail,
      environmentLabel,
      portPath,
    });
    return;
  }

  if (flash?.status === "cancelled") {
    setFirmwareResult({
      status: "error",
      title: "已停止刷入",
      detail: "当前刷入任务已经取消，可以检查端口或让开发板重新进入下载模式后再重试。",
      environmentLabel,
      portPath,
    });
    return;
  }

  if (flash?.status === "failed") {
    setFirmwareResult({
      status: "error",
      title: "固件刷入失败",
      detail: summarizeFirmwareError(flash.error ?? "刷入失败，请查看下方日志。"),
      environmentLabel,
      portPath,
    });
  }
}

function applyFirmwareFlashSnapshot(flash) {
  const nextFlash = flash ?? {
    status: "idle",
    lines: [],
    error: null,
    startedAt: null,
    finishedAt: null,
    environmentId: null,
    environmentLabel: null,
    selectedPortPath: null,
    uploadPortPath: null,
    fallbackToAutoDetect: false,
    platformIoPath: null,
    timeoutMs: 15 * 60 * 1000,
    lineOffset: 0,
    totalLineCount: 0,
  };
  const lines = Array.isArray(nextFlash.lines) ? nextFlash.lines : [];
  const fallbackTotalLineCount = lines.length;
  const totalLineCount = Number.isFinite(nextFlash.totalLineCount)
    ? nextFlash.totalLineCount
    : fallbackTotalLineCount;
  const lineOffset = Number.isFinite(nextFlash.lineOffset)
    ? nextFlash.lineOffset
    : Math.max(0, totalLineCount - lines.length);
  const previousLineCount = state.firmware.flashLineCount ?? 0;
  const firstUnreadLine = previousLineCount > totalLineCount
    ? lineOffset
    : Math.max(previousLineCount, lineOffset);
  const newLines = lines.slice(firstUnreadLine - lineOffset);

  newLines.forEach((line) => appendLog(els.firmwareLogOutput, `[flash] ${line}`));
  state.firmware.flash = {
    ...nextFlash,
    lineOffset,
    totalLineCount,
    lines,
  };
  state.firmware.flashLineCount = totalLineCount;
  setFirmwareBusy(nextFlash.status === "running");
  updateFirmwareResultFromFlashSnapshot(state.firmware.flash);
}

function pollFirmwareFlash() {
  if (firmwareFlashPollTimer) {
    return;
  }

  firmwareFlashPollTimer = window.setInterval(async () => {
    if (appEventSourceConnected || firmwareFlashPollInFlight) {
      return;
    }

    firmwareFlashPollInFlight = true;
    try {
      const response = await fetch("/api/firmware/flash/status");
      const payload = await response.json();

      applySerialSessionSnapshot(payload.session);

      if (!response.ok) {
        throw new Error(payload.error ?? "读取刷入状态失败");
      }

      applyFirmwareFlashSnapshot(payload.flash);

      if (payload.flash?.status === "completed" || payload.flash?.status === "failed" || payload.flash?.status === "cancelled") {
        stopFirmwareFlashPolling();
        await refreshPorts({
          log: (message) => appendLog(els.firmwareLogOutput, message),
        });
      }
    } catch (error) {
      stopFirmwareFlashPolling();
      setFirmwareBusy(false);
      appendLog(els.firmwareLogOutput, `读取刷入状态失败：${getErrorMessage(error)}`);
    } finally {
      firmwareFlashPollInFlight = false;
      syncFirmwareUi();
    }
  }, 1_000);
}

function stopFirmwareFlashPolling() {
  if (!firmwareFlashPollTimer) {
    return;
  }

  window.clearInterval(firmwareFlashPollTimer);
  firmwareFlashPollTimer = null;
}

async function startFirmwareToolingInstall() {
  if (state.firmwareTooling.available) {
    appendLog(els.firmwareLogOutput, "PlatformIO 已经可用。");
    return;
  }

  const shouldInstall = confirmUi("刷入固件需要 PlatformIO，未检测到。是否现在安装？");
  if (!shouldInstall) {
    appendLog(els.firmwareLogOutput, "已取消准备 PlatformIO。");
    return;
  }

  let allowPythonDownload = false;
  if (!state.firmwareTooling.python?.available) {
    if (!state.firmwareTooling.python?.runtimeSupported) {
      appendLog(els.firmwareLogOutput, "当前系统暂不支持自动下载 app-local Python。");
      return;
    }

    allowPythonDownload = confirmUi(
      "安装 PlatformIO 需要 Python。未检测到可用 Python，是否下载一个仅供 Friend Maker 使用的 Python 运行环境？",
    );

    if (!allowPythonDownload) {
      appendLog(els.firmwareLogOutput, "已取消下载 app-local Python。");
      return;
    }
  }

  try {
    state.firmwareTooling.installLineCount = 0;
    const response = await fetch("/api/firmware/tooling/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowPythonDownload }),
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "准备 PlatformIO 失败");
    }

    applyFirmwareToolingInstallSnapshot(payload.install);
    pollFirmwareToolingInstall();
  } catch (error) {
    appendLog(els.firmwareLogOutput, `准备 PlatformIO 失败：${getErrorMessage(error)}`);
  } finally {
    syncFirmwareUi();
  }
}

function applyFirmwareToolingInstallSnapshot(install) {
  const nextInstall = install ?? {
    status: "idle",
    lines: [],
    error: null,
    platformIoExe: null,
    lineOffset: 0,
    totalLineCount: 0,
  };
  const lines = Array.isArray(nextInstall.lines) ? nextInstall.lines : [];
  const fallbackTotalLineCount = lines.length;
  const totalLineCount = Number.isFinite(nextInstall.totalLineCount)
    ? nextInstall.totalLineCount
    : fallbackTotalLineCount;
  const lineOffset = Number.isFinite(nextInstall.lineOffset)
    ? nextInstall.lineOffset
    : Math.max(0, totalLineCount - lines.length);
  const previousLineCount = state.firmwareTooling.installLineCount ?? 0;
  const firstUnreadLine = previousLineCount > totalLineCount
    ? lineOffset
    : Math.max(previousLineCount, lineOffset);
  const newLines = lines.slice(firstUnreadLine - lineOffset);

  newLines.forEach((line) => appendLog(els.firmwareLogOutput, `[tooling] ${line}`));
  state.firmwareTooling.install = {
    ...nextInstall,
    lineOffset,
    totalLineCount,
    lines,
  };
  state.firmwareTooling.installLineCount = totalLineCount;
}

function pollFirmwareToolingInstall() {
  if (firmwareToolingPollTimer) {
    return;
  }

  firmwareToolingPollTimer = window.setInterval(async () => {
    try {
      const response = await fetch("/api/firmware/tooling/install/status");
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.error ?? "读取 PlatformIO 准备状态失败");
      }

      applyFirmwareToolingInstallSnapshot(payload.install);

      if (payload.install?.status === "completed" || payload.install?.status === "failed") {
        stopFirmwareToolingPolling();
        await loadFirmwareInfo();
      }
    } catch (error) {
      stopFirmwareToolingPolling();
      appendLog(els.firmwareLogOutput, `读取 PlatformIO 准备状态失败：${getErrorMessage(error)}`);
    } finally {
      syncFirmwareUi();
    }
  }, 1_000);
}

function stopFirmwareToolingPolling() {
  if (!firmwareToolingPollTimer) {
    return;
  }

  window.clearInterval(firmwareToolingPollTimer);
  firmwareToolingPollTimer = null;
}

async function startWindowsSerialDriverInstall(driverId) {
  const driver = getWindowsSerialDriver(driverId);
  const driverLabel = driver?.label ?? driverId;

  if (!state.windowsSerialDrivers.supported) {
    appendLog(
      els.firmwareLogOutput,
      `当前环境不支持一键安装 Windows 串口驱动：${state.windowsSerialDrivers.reason ?? "仅支持 Windows x64"}`,
    );
    return;
  }

  if (!driver?.available) {
    appendLog(els.firmwareLogOutput, `${driverLabel} 驱动资源缺失，无法安装。`);
    return;
  }

  const installerNote = driverId === "ch341"
    ? "打开 WCH 安装器后请点击 INSTALL。"
    : "应用会调用 pnputil 安装 CP210x 驱动。";
  const shouldInstall = confirmUi(
    `即将安装 ${driverLabel} 串口驱动。Windows 会弹出管理员权限确认。${installerNote} 安装完成后请重新插拔 ESP32，再点击“刷新串口”。是否继续？`,
  );
  if (!shouldInstall) {
    appendLog(els.firmwareLogOutput, `已取消安装 ${driverLabel} 驱动。`);
    return;
  }

  try {
    state.windowsSerialDrivers.installLineCount = 0;
    const response = await fetch("/api/windows-serial-drivers/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ driverId }),
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "驱动安装启动失败");
    }

    applyWindowsSerialDriverInstallSnapshot(payload.install);
    pollWindowsSerialDriverInstall();
  } catch (error) {
    appendLog(els.firmwareLogOutput, `驱动安装启动失败：${getErrorMessage(error)}`);
  } finally {
    syncFirmwareUi();
  }
}

function applyWindowsSerialDriverInstallSnapshot(install) {
  const nextInstall = install ?? {
    status: "idle",
    driverId: null,
    lines: [],
    error: null,
    lineOffset: 0,
    totalLineCount: 0,
  };
  const lines = Array.isArray(nextInstall.lines) ? nextInstall.lines : [];
  const fallbackTotalLineCount = lines.length;
  const totalLineCount = Number.isFinite(nextInstall.totalLineCount)
    ? nextInstall.totalLineCount
    : fallbackTotalLineCount;
  const lineOffset = Number.isFinite(nextInstall.lineOffset)
    ? nextInstall.lineOffset
    : Math.max(0, totalLineCount - lines.length);
  const previousLineCount = state.windowsSerialDrivers.installLineCount ?? 0;
  const firstUnreadLine = previousLineCount > totalLineCount
    ? lineOffset
    : Math.max(previousLineCount, lineOffset);
  const newLines = lines.slice(firstUnreadLine - lineOffset);

  newLines.forEach((line) => appendLog(els.firmwareLogOutput, `[driver] ${line}`));
  state.windowsSerialDrivers.install = {
    ...nextInstall,
    lineOffset,
    totalLineCount,
    lines,
  };
  state.windowsSerialDrivers.installLineCount = totalLineCount;
}

function pollWindowsSerialDriverInstall() {
  if (windowsSerialDriverPollTimer) {
    return;
  }

  windowsSerialDriverPollTimer = window.setInterval(async () => {
    try {
      const response = await fetch("/api/windows-serial-drivers/install/status");
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.error ?? "读取驱动安装状态失败");
      }

      applyWindowsSerialDriverInstallSnapshot(payload.install);

      if (payload.install?.status === "completed" || payload.install?.status === "failed") {
        stopWindowsSerialDriverPolling();
        await loadWindowsSerialDriversInfo();
        await refreshPorts({
          log: (message) => appendLog(els.firmwareLogOutput, message),
        });
      }
    } catch (error) {
      stopWindowsSerialDriverPolling();
      appendLog(els.firmwareLogOutput, `读取驱动安装状态失败：${getErrorMessage(error)}`);
    } finally {
      syncFirmwareUi();
    }
  }, 1_000);
}

function stopWindowsSerialDriverPolling() {
  if (!windowsSerialDriverPollTimer) {
    return;
  }

  window.clearInterval(windowsSerialDriverPollTimer);
  windowsSerialDriverPollTimer = null;
}

els.controllerInfoButton.addEventListener("click", async () => {
  state.controller.autoReconnectAttempted = false;
  controllerStatusTimeoutRecoveryAttempted = false;
  setControllerPendingStatus({
    title: "正在检查当前手柄状态",
    detail: "正在读取开发板当前蓝牙状态；如果已经连上 Switch，会直接复用当前连接。",
  });

  const statusOk = await requestControllerStatus();

  if (statusOk && shouldReuseExistingControllerConnection(state.controller.status)) {
    appendLog(
      els.controllerLogOutput,
      state.controller.status.readyValue === true
        ? "检测到手柄已经连接，跳过蓝牙重置。"
        : "检测到开发板已经在握手中，跳过蓝牙重置并继续等待连接完成。",
    );
    startControllerStatusPolling();
    return;
  }

  if (!statusOk) {
    appendLog(els.controllerLogOutput, "当前状态读取失败，改为重置蓝牙后重新连接。");
  }

  setControllerPendingStatus({
    title: "正在准备连接手柄",
    detail: "正在重置蓝牙并重新进入可发现状态，请保持 Switch 停在“更改握法/顺序”页面。",
  });

  const payload = await runControllerCommands(["BT RESET", "I"], "连接手柄");

  if (payload) {
    startControllerStatusPolling();
  }
});

els.controllerResetButton.addEventListener("click", async () => {
  state.controller.autoReconnectAttempted = false;
  controllerStatusTimeoutRecoveryAttempted = false;
  setControllerPendingStatus({
    title: "正在重置手柄蓝牙",
    detail: "正在重启蓝牙协议栈并读取最新状态，请稍等片刻。",
  });

  const payload = await runControllerCommands(["BT RESET", "I"], "重置手柄蓝牙");

  if (payload) {
    startControllerStatusPolling();
  }
});

els.controllerClearPeerButton.addEventListener("click", async () => {
  state.controller.autoReconnectAttempted = false;
  controllerStatusTimeoutRecoveryAttempted = false;
  setControllerPendingStatus({
    title: "正在清除已保存主机",
    detail: "正在清除开发板里记录的上一次蓝牙主机，并重新进入可发现状态。",
  });

  const payload = await runControllerCommands(["BT CLEAR-PEER", "BT RESET", "I"], "清除已保存主机");

  if (payload) {
    startControllerStatusPolling();
  }
});

els.controllerDisconnectButton.addEventListener("click", async () => {
  setControllerBusy(true);
  stopControllerStatusPolling();
  state.controller.autoReconnectAttempted = false;

  try {
    const response = await fetch("/api/serial-session/disconnect", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    const payload = await response.json();

    if (!response.ok) {
      applySerialSessionSnapshot(payload.session);
      throw new Error(payload.error ?? "断开串口失败");
    }

    applySerialSessionSnapshot(payload.session);
    appendLog(els.controllerLogOutput, "串口连接已断开。");
  } catch (error) {
    appendLog(els.controllerLogOutput, `断开串口失败：${getErrorMessage(error)}`);
  } finally {
    setControllerBusy(false);
  }
});

els.controllerActionButtons.forEach((button) => {
  button.addEventListener("click", async () => {
    const action = button.dataset.controllerAction ?? "";
    const commands = mapControllerActionToCommands(action, Number(els.controllerStepSelect.value));

    if (commands.length === 0) {
      appendLog(els.controllerLogOutput, `未知测试动作：${action}`);
      return;
    }

    await runControllerCommands(commands, `测试动作 ${action}`);
  });
});

els.timingActionButtons.forEach((button) => {
  button.addEventListener("click", async () => {
    const action = button.dataset.timingAction ?? "";
    const commands = mapControllerActionToCommands(action, Number(els.timingStepSelect.value));

    if (commands.length === 0) {
      appendLog(els.timingLogOutput, `未知调试动作：${action}`);
      return;
    }

    await runTimingLabCommands(commands, `调试动作 ${action}`);
  });
});

els.controllerSendCustomButton.addEventListener("click", async () => {
  const commands = els.controllerCustomCommands.value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

  if (commands.length === 0) {
    appendLog(els.controllerLogOutput, "请输入至少一条测试命令。");
    return;
  }

  await runControllerCommands(commands, "自定义命令");
});

els.controllerCopyLogButton.addEventListener("click", async () => {
  await copyLog(els.controllerLogOutput);
});

els.controllerClearLogButton.addEventListener("click", () => {
  clearLog(els.controllerLogOutput);
});

els.timingBenchmarkButton.addEventListener("click", async () => {
  const shouldRun = confirmUi(TIMING_BENCHMARK_MODES.standard.confirmMessage);

  if (!shouldRun) {
    return;
  }

  await runTimingBenchmark("standard");
});

els.timingLongBenchmarkButton.addEventListener("click", async () => {
  const shouldRun = confirmUi(TIMING_BENCHMARK_MODES.long.confirmMessage);

  if (!shouldRun) {
    return;
  }

  await runTimingBenchmark("long");
});

els.timingReproBenchmarkButton.addEventListener("click", async () => {
  const shouldRun = confirmUi(TIMING_BENCHMARK_MODES.repro.confirmMessage);

  if (!shouldRun) {
    return;
  }

  await runTimingBenchmark("repro");
});

els.timingCopyLogButton.addEventListener("click", async () => {
  await copyLog(els.timingLogOutput);
});

els.timingClearLogButton.addEventListener("click", () => {
  clearLog(els.timingLogOutput);
});

els.windowMinimizeButton?.addEventListener("click", () => {
  void window.friendMakerWindow?.minimize?.();
});

els.windowMaximizeButton?.addEventListener("click", () => {
  void window.friendMakerWindow?.toggleMaximize?.();
});

els.windowCloseButton?.addEventListener("click", () => {
  void window.friendMakerWindow?.close?.();
});

function switchPage(pageName, options = {}) {
  const { updateHash = true, scrollToPage = true } = options;
  const nextPageName = normalizePageName(pageName);
  state.activePage = nextPageName;

  els.pageTabs.forEach((button) => {
    const isActive = button.dataset.pageTarget === nextPageName;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  });

  els.pages.forEach((page) => {
    const isActive = page.dataset.page === nextPageName;
    page.classList.toggle("page-active", isActive);
    page.hidden = !isActive;
  });

  if (updateHash) {
    const nextHash = `#${nextPageName}`;
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, "", nextHash);
    }
  }

  syncDesktopShellUi();

  if (scrollToPage) {
    const activePage = findPageElement(nextPageName);
    els.workspaceContent?.scrollTo?.({ left: 0, top: 0, behavior: "smooth" });
    els.workspaceContent && (els.workspaceContent.scrollLeft = 0);
    activePage?.scrollTo?.({ top: 0, behavior: "smooth" });
    activePage?.querySelectorAll(".panel, .preview-column").forEach((panel) => {
      panel.scrollTop = 0;
      panel.scrollLeft = 0;
    });
  }
}

function findPageElement(pageName) {
  return els.pages.find((page) => page.dataset.page === pageName) ?? null;
}

function normalizePageName(pageName) {
  const normalizedPageName = typeof pageName === "string" ? pageName.trim() : "";
  return VALID_PAGE_NAMES.has(normalizedPageName) ? normalizedPageName : "studio";
}

function formatTransportTelemetryBadge(session) {
  const metrics = session?.transportMetrics;
  if (!session?.connected || !metrics) {
    return "";
  }

  const protoLabel = metrics.protocolVersion === 2 ? "v2" : "v1";
  const baudLabel =
    metrics.baudRate >= 1000
      ? `${(metrics.baudRate / 1000).toFixed(metrics.baudRate % 1000 === 0 ? 0 : 1)}k`
      : String(metrics.baudRate);
  const parts = [`${protoLabel} ${baudLabel}`];
  if (metrics.protocolVersion === 2) {
    parts.push(`W${metrics.inFlightCount}/${metrics.windowSize}`);
  }
  if (typeof metrics.rttMs === "number") {
    parts.push(`RTT ${metrics.rttMs}ms`);
  }
  if (metrics.retries > 0) {
    parts.push(`重试 ${metrics.retries}`);
  }
  if (metrics.reconnects > 0) {
    parts.push(`重连 ${metrics.reconnects}`);
  }
  if (metrics.btState && metrics.btState !== "UNKNOWN") {
    parts.push(`BT ${metrics.btState}`);
  }
  if (session.supervisorState === "RECONNECTING") {
    parts.push("重连中");
  } else if (session.supervisorState === "RESYNCING") {
    parts.push("同步恢复中");
  }
  return parts.join(" · ");
}

function syncDesktopShellUi() {
  const copy = PAGE_UI_COPY[state.activePage] ?? PAGE_UI_COPY.studio;
  const selectedPortLabel = state.selectedPortPath || "未选择";
  const telemetryBadge = formatTransportTelemetryBadge(state.serialSession);
  const portStatus = state.serialSession.connected
    ? `串口已连接：${selectedPortLabel}${telemetryBadge ? ` (${telemetryBadge})` : ""}`
    : `串口：${selectedPortLabel}`;
  const hasSelectedPort = Boolean(state.selectedPortPath);
  const controllerReady = isControllerReadyForStudio();
  const controllerStatus = controllerReady
    ? "手柄：已就绪"
    : `手柄：${state.controller.status.title || "待连接"}`;
  const executionStatus =
    state.studio.execution.status === "idle"
      ? "绘制：未开始"
      : `绘制：${formatStudioExecutionStatusLabel(state.studio.execution.status)}`;

  if (els.titlePageLabel) {
    els.titlePageLabel.textContent = copy.title;
  }
  if (els.workspaceTitle) {
    els.workspaceTitle.textContent = copy.title;
  }
  if (els.workspaceStatus) {
    els.workspaceStatus.textContent = copy.status;
  }
  if (els.statusbarPage) {
    els.statusbarPage.textContent = copy.title;
  }
  if (els.titlePortStatus) {
    els.titlePortStatus.textContent = portStatus;
  }
  if (els.sidebarPortStatus) {
    els.sidebarPortStatus.textContent = portStatus;
  }
  if (els.sidebarPortDot) {
    els.sidebarPortDot.className = `status-dot ${
      state.serialSession.connected
        ? "status-dot-success"
        : hasSelectedPort
          ? "status-dot-warning"
          : "status-dot-danger"
    }`;
  }
  if (els.statusbarPort) {
    els.statusbarPort.textContent = portStatus;
  }
  if (els.sidebarControllerStatus) {
    els.sidebarControllerStatus.textContent = controllerStatus;
  }
  if (els.sidebarControllerDot) {
    els.sidebarControllerDot.className = `status-dot ${
      controllerReady
        ? "status-dot-success"
        : isControllerConnectionStillInProgress()
          ? "status-dot-warning"
          : "status-dot-danger"
    }`;
  }
  if (els.statusbarController) {
    els.statusbarController.textContent = controllerStatus;
  }
  if (els.statusbarExecution) {
    els.statusbarExecution.textContent = executionStatus;
  }
}

function formatStudioExecutionStatusLabel(status) {
  switch (status) {
    case "running":
      return "进行中";
    case "paused":
      return "已暂停";
    case "stopping":
      return "正在中断";
    case "completed":
      return "已完成";
    case "stopped":
      return "已保存恢复点";
    case "failed":
    case "error":
      return "异常中断";
    default:
      return "未开始";
  }
}

window.addEventListener("hashchange", () => {
  const nextPageName = normalizePageName(window.location.hash.slice(1));

  if (nextPageName !== state.activePage) {
    switchPage(nextPageName, {
      updateHash: false,
      scrollToPage: false,
    });
  }
});

function setStudioBusy(isBusy) {
  state.studio.busy = isBusy;
  els.quickStartButton.disabled = isBusy;
  els.generateButton.disabled = isBusy;
  els.refreshPortsButton.disabled = isBusy;
  els.thresholdRange.disabled = isBusy;
  els.scaleRange.disabled = isBusy;
  els.offsetXRange.disabled = isBusy;
  els.offsetYRange.disabled = isBusy;
  els.recenterStrategyCheckbox.disabled = isBusy;
  if (els.contourFillSelect) {
    els.contourFillSelect.disabled = isBusy;
  }
  if (els.brushPickerMemoryCheckbox) {
    els.brushPickerMemoryCheckbox.disabled = isBusy;
  }
  els.sizeSelect.disabled = isBusy;
  els.brushSizeSelect.disabled = isBusy;
  els.copyButton.disabled = isBusy || state.commands.length === 0;
  els.downloadButton.disabled = isBusy || state.commands.length === 0;
  syncStudioUi();
}

function isStudioExecutionActive() {
  return ["running", "paused", "stopping"].includes(state.studio.execution.status);
}

function syncStudioExecutionProgressUi() {
  const executionRunning = state.studio.execution.status === "running";
  const executionPaused = state.studio.execution.status === "paused";
  const showExecutionEmergencyReset = shouldShowExecutionEmergencyReset();

  els.pauseExecutionButton.disabled = !executionRunning;
  els.resumeExecutionButton.disabled = !executionPaused;
  els.stopExecutionButton.disabled = !(executionRunning || executionPaused);
  els.executionEmergencyPanel.classList.toggle("hidden", !showExecutionEmergencyReset);
  els.resetExecutionButton.disabled = !showExecutionEmergencyReset;
  renderStudioExecutionStatus();
}

function applyStudioExecutionSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") {
    return;
  }

  const previousStatus = state.studio.execution.status;
  const previousRecoverySessionId = state.studio.execution.recoverySessionId;
  const previousId = state.studio.execution.id;
  const nextId = snapshot.id ?? null;
  const isNewExecution = previousId !== nextId;
  const nextStatus =
    typeof snapshot.status === "string" ? snapshot.status : state.studio.execution.status;
  const existingLineCount = isNewExecution ? 0 : state.studio.execution.lineCount;
  const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
  const totalLineCount = Number.isFinite(snapshot.totalLineCount)
    ? snapshot.totalLineCount
    : lines.length;
  const lineOffset = Number.isFinite(snapshot.lineOffset)
    ? snapshot.lineOffset
    : Math.max(0, totalLineCount - lines.length);
  const firstUnreadLine =
    existingLineCount > totalLineCount ? lineOffset : Math.max(existingLineCount, lineOffset);
  const newLines = lines.slice(Math.max(0, firstUnreadLine - lineOffset));
  const nextStatusSince =
    isNewExecution || previousStatus !== nextStatus ? Date.now() : state.studio.execution.statusSince;

  state.studio.execution = {
    ...state.studio.execution,
    id: nextId,
    status: nextStatus,
    statusSince: nextStatusSince,
    totalCommands:
      typeof snapshot.totalCommands === "number" ? snapshot.totalCommands : state.studio.execution.totalCommands,
    completedCommands:
      typeof snapshot.completedCommands === "number"
        ? snapshot.completedCommands
        : state.studio.execution.completedCommands,
    currentCommand:
      typeof snapshot.currentCommand === "string" || snapshot.currentCommand === null
        ? snapshot.currentCommand
        : state.studio.execution.currentCommand,
    startedAt:
      typeof snapshot.startedAt === "number" || snapshot.startedAt === null
        ? snapshot.startedAt
        : state.studio.execution.startedAt,
    finishedAt:
      typeof snapshot.finishedAt === "number" || snapshot.finishedAt === null
        ? snapshot.finishedAt
        : state.studio.execution.finishedAt,
    error:
      typeof snapshot.error === "string" || snapshot.error === null
        ? snapshot.error
        : state.studio.execution.error,
    lineCount: Math.max(existingLineCount, totalLineCount),
    recoverySessionId:
      typeof snapshot.recoverySessionId === "string" || snapshot.recoverySessionId === null
        ? snapshot.recoverySessionId
        : state.studio.execution.recoverySessionId,
  };

  newLines.forEach((line) => appendLog(els.studioLogOutput, `[device] ${line}`));

  if (newLines.length > 0) {
    updateControllerStatusFromLines(newLines);
  }

  if (isStudioExecutionActive()) {
    startStudioExecutionPolling();
  } else {
    stopStudioExecutionPolling();
  }

  const stateTransitioned =
    isNewExecution ||
    previousStatus !== state.studio.execution.status ||
    previousRecoverySessionId !== state.studio.execution.recoverySessionId;

  if (stateTransitioned) {
    void refreshRecoverySessions();
    syncStudioUi();
  } else {
    syncStudioExecutionProgressUi();
  }
}

async function pollStudioExecutionStatus() {
  if (studioExecutionPollInFlight) {
    return;
  }

  studioExecutionPollInFlight = true;
  try {
    const response = await fetch("/api/execution/status");
    const payload = await response.json();

    if (!response.ok) {
      applySerialSessionSnapshot(payload.session);
      throw new Error(payload.error ?? "读取绘制状态失败");
    }

    applyStudioExecutionSnapshot(payload.execution);
    applySerialSessionSnapshot(payload.session);
  } catch (error) {
    stopStudioExecutionPolling();
    appendLog(els.studioLogOutput, `读取绘制状态失败：${getErrorMessage(error)}`);
  } finally {
    studioExecutionPollInFlight = false;
  }
}

function startStudioExecutionPolling() {
  if (studioExecutionPollTimer) {
    return;
  }

  studioExecutionPollTimer = window.setInterval(() => {
    if (appEventSourceConnected) {
      return;
    }
    void pollStudioExecutionStatus();
  }, 800);
}

function connectAppEventStream() {
  if (typeof window.EventSource !== "function") {
    return;
  }

  if (appEventSource) {
    try {
      appEventSource.close();
    } catch {
      // Ignore close failures.
    }
    appEventSource = null;
  }

  const stream = new window.EventSource("/api/events");
  appEventSource = stream;

  stream.addEventListener("open", () => {
    appEventSourceConnected = true;
  });

  stream.addEventListener("init", (event) => {
    appEventSourceConnected = true;
    try {
      const payload = JSON.parse(event.data);
      applySerialSessionSnapshot(payload.session);
      applyStudioExecutionSnapshot(payload.execution);
      if (payload.flash) {
        applyFirmwareFlashSnapshot(payload.flash);
      }
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("execution.status", (event) => {
    try {
      const payload = JSON.parse(event.data);
      applyStudioExecutionSnapshot(payload.execution);
      applySerialSessionSnapshot(payload.session);
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("execution.log", (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (
        payload &&
        payload.id === state.studio.execution.id &&
        typeof payload.seq === "number" &&
        payload.seq > state.studio.execution.lineCount &&
        typeof payload.line === "string"
      ) {
        state.studio.execution.lineCount = payload.seq;
        appendLog(els.studioLogOutput, `[device] ${payload.line}`);
        updateControllerStatusFromLines([payload.line]);
      }
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("session.status", (event) => {
    try {
      const payload = JSON.parse(event.data);
      applySerialSessionSnapshot(payload.session);
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("supervisor.status", (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.session) {
        applySerialSessionSnapshot(payload.session);
      }
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("controller.line", (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (typeof payload?.line === "string") {
        updateControllerStatusFromLines([payload.line]);
        appendControllerStatusDiagnosticLines([payload.line]);
      }
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("flash.status", (event) => {
    try {
      const payload = JSON.parse(event.data);
      applySerialSessionSnapshot(payload.session);
      applyFirmwareFlashSnapshot(payload.flash);
      if (
        payload.flash?.status === "completed" ||
        payload.flash?.status === "failed" ||
        payload.flash?.status === "cancelled"
      ) {
        stopFirmwareFlashPolling();
        void refreshPorts({
          log: (message) => appendLog(els.firmwareLogOutput, message),
        });
      }
      syncFirmwareUi();
    } catch {
      // Ignore malformed SSE payloads.
    }
  });

  stream.addEventListener("system.suspend", () => {
    appendLog(els.studioLogOutput, "检测到系统休眠，已自动暂停并保存当前绘制恢复点。");
  });

  stream.addEventListener("system.resume", (event) => {
    try {
      const payload = JSON.parse(event.data);
      applySerialSessionSnapshot(payload.session);
    } catch {
      // Ignore malformed SSE payloads.
    }
    appendLog(els.studioLogOutput, "系统已从休眠唤醒，正在检测串口连接状态。");
  });

  stream.addEventListener("error", () => {
    appEventSourceConnected = false;
    if (stream.readyState === window.EventSource.CLOSED) {
      if (appEventSourceReconnectTimer) {
        window.clearTimeout(appEventSourceReconnectTimer);
      }
      appEventSourceReconnectTimer = window.setTimeout(() => {
        appEventSourceReconnectTimer = null;
        connectAppEventStream();
      }, 2_000);
    }
  });
}

function stopStudioExecutionPolling() {
  if (!studioExecutionPollTimer) {
    return;
  }

  window.clearInterval(studioExecutionPollTimer);
  studioExecutionPollTimer = null;
}

async function sendStudioExecutionControl(action, label) {
  try {
    const endpoint = `/api/execution/${action}`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    const payload = await response.json();

    if (!response.ok) {
      applySerialSessionSnapshot(payload.session);
      throw new Error(payload.error ?? `${label}失败`);
    }

    appendLog(els.studioLogOutput, `${label}请求已发送。`);
    if (action === "pause") {
      appendLog(
        els.studioLogOutput,
        "已请求暂停，请等设备停笔后再操作。",
      );
    }
    if (action === "stop") {
      appendLog(
        els.studioLogOutput,
        "已请求停笔。继续前请检查画布和当前工具，保存并重新进入绘画页。",
      );
    }
    applyStudioExecutionSnapshot(payload.execution);
    applySerialSessionSnapshot(payload.session);
    await refreshRecoverySessions();
  } catch (error) {
    appendLog(els.studioLogOutput, `${label}失败：${getErrorMessage(error)}`);
  }
}

function shouldShowExecutionEmergencyReset() {
  if (state.studio.execution.status !== "stopping") {
    return false;
  }

  if (typeof state.studio.execution.statusSince !== "number") {
    return false;
  }

  return Date.now() - state.studio.execution.statusSince >= STUDIO_RESET_REVEAL_DELAY_MS;
}

function formatRecoverySessionStatus(status) {
  switch (status) {
    case "running":
      return "绘制中";
    case "paused":
      return "已暂停";
    case "recoverable":
      return "可恢复";
    case "completed":
      return "已完成";
    case "discarded":
      return "已放弃";
    default:
      return "未知";
  }
}

function renderRecoverySessions() {
  const sessions = Array.isArray(state.studio.recoverySessions)
    ? state.studio.recoverySessions
    : [];
  const currentRecoverySessionId = state.studio.execution.recoverySessionId;
  const executionActive = isStudioExecutionActive();

  els.recoverySessionList.innerHTML = "";
  els.recoveryEmptyState.classList.toggle("hidden", sessions.length > 0);

  sessions.forEach((session) => {
    const card = document.createElement("article");
    card.className = "recovery-session-card";

    const title = document.createElement("strong");
    title.className = "recovery-session-title";
    title.textContent = session.sourceLabel || "未命名绘制";

    const meta = document.createElement("p");
    meta.className = "recovery-session-meta";
    meta.textContent = `${formatRecoverySessionStatus(session.status)} · ${session.completedCommands} / ${session.totalCommands}${
      session.nextResumeLabel ? ` · 下一个恢复颜色：${session.nextResumeLabel}` : ""
    }`;

    const path = document.createElement("p");
    path.className = "recovery-session-path";
    path.textContent = `脚本：${session.commandsFilePath}`;

    const actions = document.createElement("div");
    actions.className = "recovery-session-actions";

    const resumeButton = document.createElement("button");
    resumeButton.type = "button";
    resumeButton.className = "ghost";
    resumeButton.textContent = "从恢复点继续";
    resumeButton.dataset.sessionAction = "resume";
    resumeButton.dataset.sessionId = session.jobId;
    resumeButton.disabled =
      executionActive ||
      !state.selectedPortPath ||
      !isControllerReadyForStudio() ||
      session.status !== "recoverable";

    const discardButton = document.createElement("button");
    discardButton.type = "button";
    discardButton.className = "ghost";
    discardButton.textContent = "放弃恢复记录";
    discardButton.dataset.sessionAction = "discard";
    discardButton.dataset.sessionId = session.jobId;
    discardButton.disabled = executionActive || currentRecoverySessionId === session.jobId;

    actions.append(resumeButton, discardButton);
    card.append(title, meta, path, actions);
    els.recoverySessionList.appendChild(card);
  });
}

async function refreshRecoverySessions() {
  try {
    const response = await fetch("/api/recovery/sessions");
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "读取恢复任务失败");
    }

    state.studio.recoverySessions = Array.isArray(payload.sessions) ? payload.sessions : [];
    renderRecoverySessions();
  } catch (error) {
    appendLog(els.studioLogOutput, `读取恢复任务失败：${getErrorMessage(error)}`);
  }
}

async function resumeRecoverySession(sessionId) {
  if (!state.selectedPortPath) {
    appendLog(els.studioLogOutput, "请先选择一个串口设备。");
    return;
  }

  if (!isControllerReadyForStudio()) {
    appendLog(els.studioLogOutput, "恢复绘制前，请先到“手柄测试”页把手柄连接状态跑到“已就绪”。");
    switchPage("controller");
    return;
  }

  const shouldResume = confirmUi(
    "请先确认设备已停笔，检查填色和轮廓，保存画作并重新进入绘画页。确认光标居中、工具是画笔、笔刷菜单和色盘均已复位后再继续。现在从恢复点继续吗？",
  );

  if (!shouldResume) {
    return;
  }

  try {
    const response = await fetch("/api/recovery/resume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        portPath: state.selectedPortPath,
      }),
    });
    const payload = await response.json();

    if (!response.ok) {
      applySerialSessionSnapshot(payload.session);
      throw new Error(payload.error ?? "恢复绘制失败");
    }

    applySerialSessionSnapshot(payload.session);
    applyStudioExecutionSnapshot(payload.execution);
    await refreshRecoverySessions();
    appendLog(els.studioLogOutput, `已从恢复点继续：${payload.recoverySession?.sourceLabel ?? sessionId}`);
    startStudioExecutionPolling();
  } catch (error) {
    appendLog(els.studioLogOutput, `恢复绘制失败：${getErrorMessage(error)}`);
  }
}

async function discardRecoverySession(sessionId) {
  const shouldDiscard = confirmUi("放弃后会删除本地脚本和恢复记录。确定继续吗？");

  if (!shouldDiscard) {
    return;
  }

  try {
    const response = await fetch("/api/recovery/discard", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "放弃恢复记录失败");
    }

    state.studio.recoverySessions = Array.isArray(payload.sessions) ? payload.sessions : [];
    renderRecoverySessions();
    appendLog(els.studioLogOutput, `已放弃恢复记录：${sessionId}`);
  } catch (error) {
    appendLog(els.studioLogOutput, `放弃恢复记录失败：${getErrorMessage(error)}`);
  }
}

function setFirmwareBusy(isBusy) {
  state.firmware.busy = isBusy;
  els.firmwareRefreshButton.disabled = isBusy;
  els.firmwareInstallToolingButton.disabled = isBusy;
  els.firmwareEnvSelect.disabled = isBusy || state.firmwareEnvironments.length === 0;
  syncFirmwareUi();
}

function setControllerBusy(isBusy) {
  state.controller.busy = isBusy;
  els.controllerRefreshButton.disabled = isBusy;
  els.controllerInfoButton.disabled = isBusy;
  els.controllerResetButton.disabled = isBusy;
  els.controllerClearPeerButton.disabled = isBusy;
  els.controllerStepSelect.disabled = isBusy;
  els.controllerActionButtons.forEach((button) => {
    button.disabled = isBusy;
  });
  els.controllerSendCustomButton.disabled = isBusy;
  syncControllerUi();
  syncTimingLabUi();
}

function applySerialSessionSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") {
    return;
  }

  state.serialSession = {
    connected: snapshot.connected === true,
    portPath: typeof snapshot.portPath === "string" ? snapshot.portPath : null,
    baudRate: typeof snapshot.baudRate === "number" ? snapshot.baudRate : null,
    busy: snapshot.busy === true,
    idleTimeoutMs:
      typeof snapshot.idleTimeoutMs === "number"
        ? snapshot.idleTimeoutMs
        : state.serialSession.idleTimeoutMs,
    lastUsedAt: typeof snapshot.lastUsedAt === "number" ? snapshot.lastUsedAt : null,
    protocolVersion: snapshot.protocolVersion === 2 ? 2 : 1,
    transportMetrics:
      snapshot.transportMetrics && typeof snapshot.transportMetrics === "object"
        ? snapshot.transportMetrics
        : null,
    supervisorState:
      typeof snapshot.supervisorState === "string" ? snapshot.supervisorState : null,
  };
  syncControllerUi();
  syncTimingLabUi();
  syncDesktopShellUi();
}

async function loadSerialSessionStatus() {
  try {
    const response = await fetch("/api/serial-session/status");
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "读取串口连接状态失败");
    }

    applySerialSessionSnapshot(payload);
  } catch {
    applySerialSessionSnapshot({
      connected: false,
      portPath: null,
      baudRate: null,
      busy: false,
      idleTimeoutMs: state.serialSession.idleTimeoutMs,
      lastUsedAt: null,
    });
  }
}

function renderSerialSessionStatus() {
  const session = state.serialSession;
  const telemetryBadge = formatTransportTelemetryBadge(session);

  if (session.busy) {
    els.controllerSerialSessionStatus.textContent =
      session.portPath && session.baudRate
        ? `串口正在使用中：${session.portPath} @ ${session.baudRate}${telemetryBadge ? ` · ${telemetryBadge}` : ""}。`
        : "串口命令正在执行中。";
    return;
  }

  if (session.connected) {
    const idleNote =
      session.idleTimeoutMs > 0
        ? `，空闲 ${Math.max(1, Math.round(session.idleTimeoutMs / 60_000))} 分钟后自动断开`
        : "，长连接保活已启用";
    els.controllerSerialSessionStatus.textContent =
      `串口保持连接：${session.portPath ?? "-"} @ ${session.baudRate ?? "-"}${telemetryBadge ? ` · ${telemetryBadge}` : ""}${idleNote}。`;
    return;
  }

  els.controllerSerialSessionStatus.textContent = "串口会在首次发送测试命令时自动连接。";
}

function setControllerStatus(partialStatus) {
  state.controller.status = {
    ...state.controller.status,
    ...partialStatus,
    updatedAt: new Date(),
  };
  renderControllerStatus();
  syncControllerUi();
  syncStudioUi();
}

function setControllerPendingStatus({ title, detail }) {
  setControllerStatus({
    tone: "running",
    pill: "处理中",
    title,
    detail,
    discoverable: "未知",
    auth: "未知",
    connected: "未知",
    paired: "未知",
    ready: "未就绪",
    discoverableValue: null,
    authValue: null,
    connectedValue: null,
    pairedValue: null,
    readyValue: false,
    rawReadyValue: null,
    readyInferredValue: false,
    unstableValue: false,
    reconnectRecommendedValue: false,
    sendReportFailureCount: 0,
    lastSendReportStatus: null,
    lastSendReportReason: null,
    lastAclDisconnectReason: null,
    lastDropReason: "-",
    peerReconnectableValue: null,
    initStep: "-",
    initError: "-",
  });
}

function updateControllerStatusFromLines(lines) {
  const status = deriveControllerStatus(lines);

  if (!status) {
    return;
  }
  setControllerStatus(status);
}

function shouldLogControllerStatusDiagnosticLine(line) {
  const normalizedLine = typeof line === "string" ? line.trim() : "";

  if (normalizedLine.length === 0) {
    return false;
  }

  return CONTROLLER_STATUS_DIAGNOSTIC_LINE_PATTERNS.some((pattern) => pattern.test(normalizedLine));
}

function appendControllerStatusDiagnosticLines(lines) {
  const diagnosticLines = normalizeControllerDeviceLines(lines ?? []).filter(
    shouldLogControllerStatusDiagnosticLine,
  );

  diagnosticLines.forEach((line) => appendLog(els.controllerLogOutput, `[device] ${line}`));
}

function isControllerReadyForStudio() {
  return state.controller.status.readyValue === true;
}

function setControllerRecoveryFailedStatus(detail) {
  setControllerStatus({
    tone: "warning",
    pill: "需重试",
    title: "连接恢复失败",
    detail,
  });
}

function isControllerConnectionStillInProgress(status = state.controller.status) {
  return (
    status?.readyValue !== true &&
    status?.tone !== "error" &&
    (status?.connectedValue === true ||
      status?.authValue === true ||
      status?.discoverableValue === true)
  );
}

function shouldPreferLastPeerResetOnAutoRecovery(status = state.controller.status) {
  return Boolean(
    status &&
      status.peer !== "-" &&
      status.peerReconnectableValue === true,
  );
}

async function handleControllerStatusPollTimeout() {
  stopControllerStatusPolling();

  if (
    isControllerConnectionStillInProgress() &&
    !controllerStatusTimeoutRecoveryAttempted
  ) {
    controllerStatusTimeoutRecoveryAttempted = true;
    const shouldReconnectLastPeer = shouldPreferLastPeerResetOnAutoRecovery();
    const recoveryCommands = shouldReconnectLastPeer
      ? ["BT RESET LAST-PEER", "I"]
      : ["BT RESET", "I"];
    appendLog(
      els.controllerLogOutput,
      shouldReconnectLastPeer
        ? "等待连接超过 45 秒，自动重置蓝牙并优先尝试恢复上次主机连接。"
        : "等待连接超过 45 秒，自动重置蓝牙并重试一次。",
    );
    setControllerPendingStatus({
      title: "正在自动恢复手柄连接",
      detail: shouldReconnectLastPeer
        ? "开发板长时间停留在握手状态，正在重置蓝牙并优先恢复上次保存的主机连接。"
        : "开发板长时间停留在广播或握手状态，正在重置蓝牙并重新进入可发现状态。",
    });

    const payload = await runControllerCommands(recoveryCommands, "自动恢复手柄连接");

    if (payload) {
      startControllerStatusPolling();
    } else {
      setControllerRecoveryFailedStatus(
        "自动恢复没有完成。请重新点击“连接手柄”；如果还是卡住，再按一下开发板上的 EN 键后重试。",
      );
    }
    return;
  }

  appendLog(
    els.controllerLogOutput,
    "连接等待超时。请确认 Switch 停在“更改握法/顺序”页面，然后重新点击“连接手柄”；如果还是卡住，再按一下开发板上的 EN 键后重试。",
  );
  setControllerRecoveryFailedStatus(
    "开发板长时间停留在广播或握手状态。请确认 Switch 停在“更改握法/顺序”页面，然后重新点击“连接手柄”；如果还是卡住，再按一下开发板上的 EN 键后重试。",
  );
}

async function requestControllerStatus({ logErrors = false } = {}) {
  if (!state.selectedPortPath) {
    return false;
  }

  if (controllerStatusPollInFlight) {
    return null;
  }

  controllerStatusPollInFlight = true;

  try {
    const response = await fetch("/api/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: "serial",
        commands: ["I"],
        portPath: state.selectedPortPath,
        baudRate: state.studio.profile.baudRate,
        ackTimeoutMs: state.studio.profile.ackTimeoutMs,
        retries: state.studio.profile.commandRetryCount,
        ackDelayMs: 0,
      }),
    });
    const payload = await response.json();
    applySerialSessionSnapshot(payload.session);

    if (!response.ok) {
      if (logErrors) {
        appendExecutionLines(els.controllerLogOutput, payload.lines);
      }
      throw new Error(payload.error ?? "读取手柄状态失败");
    }

    updateControllerStatusFromLines(payload.lines ?? []);
    appendControllerStatusDiagnosticLines(payload.lines);
    return true;
  } catch (error) {
    if (logErrors) {
      appendLog(els.controllerLogOutput, `读取手柄状态失败：${getErrorMessage(error)}`);
    }
    return false;
  } finally {
    controllerStatusPollInFlight = false;
  }
}

async function pollControllerStatus() {
  if (state.controller.busy) {
    return;
  }

  if (controllerStatusPollInFlight) {
    return;
  }

  if (!state.selectedPortPath) {
    stopControllerStatusPolling();
    return;
  }

  if (controllerStatusPollDeadlineMs > 0 && Date.now() > controllerStatusPollDeadlineMs) {
    await handleControllerStatusPollTimeout();
    return;
  }

  const ok = await requestControllerStatus();

  if (ok === null) {
    return;
  }

  if (!ok) {
    stopControllerStatusPolling();
    appendLog(els.controllerLogOutput, "读取手柄状态失败，请重新点击“连接手柄”后再试。");
    return;
  }

  if (state.controller.status.reconnectRecommendedValue === true) {
    stopControllerStatusPolling();

    if (!state.controller.autoReconnectAttempted) {
      state.controller.autoReconnectAttempted = true;
      const shouldReconnectLastPeer = shouldPreferLastPeerResetOnAutoRecovery();
      const recoveryCommands = shouldReconnectLastPeer
        ? ["BT RESET LAST-PEER", "I"]
        : ["BT RESET", "I"];
      appendLog(
        els.controllerLogOutput,
        shouldReconnectLastPeer
          ? "检测到手柄已经连上但报告通道持续拥塞，自动重置蓝牙并优先尝试恢复上次主机连接。"
          : "检测到手柄已经连上但报告通道持续拥塞，自动重置蓝牙并重试一次。",
      );
      setControllerPendingStatus({
        title: "正在自动恢复手柄连接",
        detail: shouldReconnectLastPeer
          ? "检测到当前连接容易立刻断联，正在重置蓝牙并优先恢复上次保存的主机连接。"
          : "检测到当前连接容易立刻断联，正在重置蓝牙并重新进入可发现状态。",
      });

      const payload = await runControllerCommands(recoveryCommands, "自动恢复手柄连接");

      if (payload) {
        startControllerStatusPolling();
      } else {
        setControllerRecoveryFailedStatus(
          "自动恢复没有完成。请重新点击“连接手柄”；如果还是容易断联，再按一下开发板上的 EN 键后重试。",
        );
      }

      return;
    }

    appendLog(
      els.controllerLogOutput,
      "自动重试后连接仍然不稳定。请重新点击“连接手柄”；如果还是容易断联，再按一下开发板上的 EN 键后重试。",
    );
    return;
  }

  if (
    state.controller.status.readyValue === true ||
    state.controller.status.tone === "error"
  ) {
    stopControllerStatusPolling();
  }
}

function startControllerStatusPolling(durationMs = CONTROLLER_STATUS_POLL_WINDOW_MS) {
  if (!state.selectedPortPath) {
    return;
  }

  controllerStatusPollDeadlineMs = Math.max(
    controllerStatusPollDeadlineMs,
    Date.now() + durationMs,
  );

  if (!controllerStatusPollTimer) {
    controllerStatusPollTimer = window.setInterval(() => {
      void pollControllerStatus();
    }, CONTROLLER_STATUS_POLL_INTERVAL_MS);
  }

  void pollControllerStatus();
}

function stopControllerStatusPolling() {
  controllerStatusPollDeadlineMs = 0;

  if (!controllerStatusPollTimer) {
    return;
  }

  window.clearInterval(controllerStatusPollTimer);
  controllerStatusPollTimer = null;
}

function renderStudioConnectionStatus() {
  const ready = state.controller.status.readyValue === true;
  const connected = state.controller.status.connectedValue === true;
  const auth = state.controller.status.authValue === true;
  const discoverable = state.controller.status.discoverableValue === true;

  let tone = "idle";
  let pill = "可先生成";
  let title = "可以先生成黑白脚本";
  let detail = "生成预览和脚本不依赖手柄连接。真正发送到开发板前，再去完成一次手柄测试即可。";

  if (ready) {
    tone = "success";
    pill = "已连接";
    title = "手柄已连接，可以开始绘制";
    detail = `当前开发板已经处于可发送状态，可以把绘制脚本发到 ${state.selectedPortPath || "串口设备"}。`;
  } else {
    tone = "warning";
    pill = "需要测试";
    title = "需要先进行手柄测试";
    detail =
      connected || auth || discoverable
        ? "开发板已经开始和 Switch 握手，但还没有到“已就绪”。请先到“手柄测试”页把连接跑通。"
        : "当前还没有确认开发板已经连上 Switch。开始绘制前，请先到“手柄测试”页完成连接。";
  }

  els.studioConnectionCard.className = `studio-connection-card studio-connection-${tone}`;
  els.studioConnectionPill.textContent = pill;
  els.studioConnectionTitle.textContent = title;
  els.studioConnectionDetail.textContent = detail;
  syncDesktopShellUi();
}

function renderStudioExecutionStatus() {
  const execution = state.studio.execution;

  switch (execution.status) {
    case "running":
      els.studioExecutionStatus.textContent = `绘制进行中：${execution.completedCommands} / ${execution.totalCommands}${
        execution.currentCommand ? ` · 当前命令 ${execution.currentCommand}` : ""
      }`;
      break;
    case "paused":
      els.studioExecutionStatus.textContent = `绘制已暂停：${execution.completedCommands} / ${execution.totalCommands}。如果你刚点了暂停，看到 Switch 还会把最后一条已发出的命令跑完，这是正常现象。`;
      break;
    case "stopping":
      els.studioExecutionStatus.textContent = `正在中断绘制：${execution.completedCommands} / ${execution.totalCommands}。正在等待停笔确认并保存进度。`;
      break;
    case "completed":
      els.studioExecutionStatus.textContent = `绘制已完成：${execution.completedCommands} / ${execution.totalCommands}`;
      break;
    case "stopped":
      els.studioExecutionStatus.textContent = `绘制已中断并保存恢复点：${execution.completedCommands} / ${execution.totalCommands}。请先在 Switch 里保存，再手动重新进入绘画页后继续。`;
      break;
    case "failed":
      els.studioExecutionStatus.textContent = `绘制异常中断：${execution.error ?? "请查看执行日志。"} 请先确认设备已停笔，检查画布和工具后再继续。`;
      break;
    default:
      els.studioExecutionStatus.textContent = "当前未开始绘制。";
      break;
  }
  syncDesktopShellUi();
}

function renderOfficialPalettePreview() {
  const isOfficialMode = state.studio.colorMode === "official";
  const isPaletteMode = state.studio.colorMode === "palette";
  const palette = state.studio.officialPalette;
  const generatedPalette = Array.isArray(state.studio.generatedPalette)
    ? state.studio.generatedPalette
    : [];

  els.officialPalettePanel.classList.toggle(
    "hidden",
    isOfficialMode
      ? !Array.isArray(palette.grid) || palette.grid.length === 0
      : !isPaletteMode || generatedPalette.length === 0,
  );

  if (isOfficialMode && Array.isArray(palette.grid) && palette.grid.length > 0) {
    const usedIndexes = new Set(
      Array.isArray(state.studio.usedColorIndexes) ? state.studio.usedColorIndexes : [],
    );
    const usedCount = usedIndexes.size;
    els.officialPaletteSummary.textContent =
      usedCount > 0
        ? `这里显示程序当前使用的 7x12 官方色盘。当前这张图实际量化到了 ${usedCount} 个官方色，已高亮对应格子。`
        : "这里显示程序当前使用的 7x12 官方色盘，并会高亮这张图实际量化到的颜色格。";

    els.officialPaletteGrid.innerHTML = "";

    palette.grid.forEach((rowColors, rowIndex) => {
      rowColors.forEach((colorHex, colIndex) => {
        const cell = document.createElement("div");
        const flatIndex = rowIndex * palette.cols + colIndex;
        cell.className = `official-palette-cell${usedIndexes.has(flatIndex) ? " used" : ""}`;

        const swatch = document.createElement("div");
        swatch.className = "official-palette-swatch";
        swatch.style.background = colorHex;

        const meta = document.createElement("div");
        meta.className = "official-palette-meta";

        const coord = document.createElement("span");
        coord.className = "official-palette-coord";
        coord.textContent = `R${rowIndex} · C${colIndex}`;

        const hex = document.createElement("span");
        hex.className = "official-palette-hex";
        hex.textContent = colorHex;

        meta.append(coord, hex);
        cell.append(swatch, meta);
        els.officialPaletteGrid.appendChild(cell);
      });
    });
    return;
  }

  if (isPaletteMode && generatedPalette.length > 0) {
    els.officialPaletteSummary.textContent =
      `这里完整列出这张图当前预览实际用到的全部颜色。当前共使用 ${generatedPalette.length} 个自动量化颜色，绘制时会按 9 槽一批写入自定义色槽。`;
    els.officialPaletteGrid.innerHTML = "";

    generatedPalette.forEach((colorHex, index) => {
      const cell = document.createElement("div");
      cell.className = "official-palette-cell used";

      const swatch = document.createElement("div");
      swatch.className = "official-palette-swatch";
      swatch.style.background = colorHex;

      const meta = document.createElement("div");
      meta.className = "official-palette-meta";

      const coord = document.createElement("span");
      coord.className = "official-palette-coord";
      coord.textContent = `P${index}`;

      const hex = document.createElement("span");
      hex.className = "official-palette-hex";
      hex.textContent = colorHex;

      meta.append(coord, hex);
      cell.append(swatch, meta);
      els.officialPaletteGrid.appendChild(cell);
    });
    return;
  }

  els.officialPaletteGrid.innerHTML = "";
}

function syncStudioColorCountOptions() {
  const nextOptions = COLOR_COUNT_OPTIONS_BY_MODE[state.studio.colorMode] ?? [32];
  const syncedState = syncStudioColorCountState({
    colorMode: state.studio.colorMode,
    colorCount: state.studio.colorCount,
    colorCountByMode: state.studio.colorCountByMode,
  });

  state.studio.colorCount = syncedState.colorCount;
  state.studio.colorCountByMode = syncedState.colorCountByMode;
  els.colorCountSelect.innerHTML = "";

  nextOptions.forEach((value) => {
    const option = document.createElement("option");
    option.value = String(value);
    option.textContent = state.studio.colorMode === "mono" ? "黑 / 白" : `${value} 色`;
    option.selected = value === state.studio.colorCount;
    els.colorCountSelect.appendChild(option);
  });
}

function syncStudioUi() {
  const hasPort = Boolean(state.selectedPortPath);
  const controllerReady = isControllerReadyForStudio();
  const hasImage = Boolean(state.imageDataUrl);
  const executionActive = isStudioExecutionActive();
  const executionPaused = state.studio.execution.status === "paused";
  const executionRunning = state.studio.execution.status === "running";
  const executionStopping = state.studio.execution.status === "stopping";
  const showExecutionEmergencyReset = shouldShowExecutionEmergencyReset();
  const unsupportedSelectedBrush = isRoundLargeBrushSelection(
    state.studio.brushShape,
    state.studio.brushSize,
  );
  const generatedProfile = getGeneratedStudioProfileSummary();
  const unsupportedGeneratedBrush = isRoundLargeBrushSelection(
    generatedProfile.brushShape,
    generatedProfile.brushSize,
  );
  const selectedBrushShapeLabel =
    normalizeBrushShapeValue(state.studio.brushShape) === "round" ? "圆形像素笔刷" : "方块像素笔刷";
  const selectedBrushPresetLabel = `${state.studio.brushSize} 像素${selectedBrushShapeLabel}`;

  els.sizeSelect.value = String(state.studio.canvasSize);
  els.brushSizeSelect.value = String(state.studio.brushSize);
  els.brushShapeSelect.value = normalizeBrushShapeValue(state.studio.brushShape);
  els.brushOptionButtons.forEach((button) => {
    const buttonBrushShape = normalizeBrushShapeValue(button.dataset.brushShapeOption);
    const buttonBrushSize = Number(button.dataset.brushSizeOption ?? 0);
    const isSelected =
      buttonBrushShape === normalizeBrushShapeValue(state.studio.brushShape) &&
      buttonBrushSize === Number(state.studio.brushSize);
    button.classList.toggle("active", isSelected);
    button.disabled = state.studio.busy || executionActive;
    button.setAttribute("aria-pressed", isSelected ? "true" : "false");
  });
  syncStudioTemplateOptions();
  els.templateCategorySelect.value = state.studio.templateCategory;
  els.templateSelect.value = state.studio.templateId;
  renderStudioTemplatePreview();
  void updatePreviewTemplateOverlay();
  els.scaleRange.value = String(state.studio.imageScalePercent);
  els.scaleInput.value = String(state.studio.imageScalePercent);
  els.offsetXRange.value = String(state.studio.imageOffsetXPercent);
  els.offsetXInput.value = String(state.studio.imageOffsetXPercent);
  els.offsetYRange.value = String(state.studio.imageOffsetYPercent);
  els.offsetYInput.value = String(state.studio.imageOffsetYPercent);
  els.recenterStrategyCheckbox.checked =
    normalizeRecenterStrategy(state.studio.recenterStrategy) === "time-saving";
  if (els.contourFillSelect) {
    els.contourFillSelect.value = normalizeContourFillMode(state.studio.contourFill);
  }
  if (els.contourFillHint) {
    const { contourFill, brushSize, brushShape } = state.studio;
    els.contourFillHint.hidden = contourFill === "off";
    els.contourFillHint.textContent = brushSize !== 1 || brushShape !== "square"
      ? "当前笔刷使用纯笔刷绘制。要尝试油漆桶，请选 1 号方笔。"
      : contourFill === "background"
        ? "预填充适用于铺满 256 × 256 画布的彩色图，不支持模板。"
        : "只填充安全且能节省时间的区域。请使用空白白色画布。";
  }
  if (els.brushPickerMemoryCheckbox) {
    els.brushPickerMemoryCheckbox.checked = state.studio.brushPickerRemembersSelection !== false;
  }
  els.previewGuideSelect.value = state.studio.previewGuideMode;
  els.previewCanvas.dataset.guide = state.studio.previewGuideMode;
  els.colorModeSelect.value = state.studio.colorMode;
  els.autoRemoveBackgroundCheckbox.checked = state.studio.removeBackground;
  syncStudioColorCountOptions();
  const backgroundHint = state.studio.removeBackground
    ? "自动扣背景已开启。"
    : "自动扣背景关闭。";
  const recenterHint =
    normalizeRecenterStrategy(state.studio.recenterStrategy) === "time-saving"
      ? "回中优化已开启，只在预计更快时插入回中动作。"
      : "回中优化关闭。";
  const brushShapeHint =
    normalizeBrushShapeValue(state.studio.brushShape) === "square"
      ? `${selectedBrushPresetLabel}。开始绘制会自动切笔刷，期间不要手动操作。`
      : state.studio.brushSize === 1
        ? "1 像素圆形像素笔刷。开始绘制会自动切笔刷。"
        : `${state.studio.brushSize} 号圆形像素笔刷暂不支持生成或执行。`;
  const templateHint =
    state.studio.templateId === "none"
      ? "正方形画布。"
      : `模板：${state.studio.templateLabel}。`;
  const scaleHint = `缩放 ${state.studio.imageScalePercent}%。`;
  const positionHint = describeImagePosition(
    state.studio.imageOffsetXPercent,
    state.studio.imageOffsetYPercent,
  );
  if (state.studio.colorMode === "mono") {
    els.studioModeHint.textContent =
      unsupportedSelectedBrush
        ? `${brushShapeHint} ${templateHint} ${scaleHint} ${positionHint} ${backgroundHint}`
        : `单色模式：深色绘制，浅色留白。${templateHint} ${scaleHint} ${positionHint} ${brushShapeHint} ${backgroundHint} ${recenterHint}`;
  } else if (state.studio.colorMode === "official") {
    els.studioModeHint.textContent =
      unsupportedSelectedBrush
        ? `${brushShapeHint} ${templateHint} ${scaleHint} ${positionHint} ${backgroundHint}`
        : `官方色模式：最多 ${state.studio.colorCount} 色，映射到 7x12 官方色盘。${templateHint} ${scaleHint} ${positionHint} ${brushShapeHint} ${backgroundHint} ${recenterHint}`;
  } else {
    els.studioModeHint.textContent =
      unsupportedSelectedBrush
        ? `${brushShapeHint} ${templateHint} ${scaleHint} ${positionHint} ${backgroundHint}`
        : `自定义多色：最多 ${state.studio.colorCount} 色，按 9 个自定义色槽分批绘制。${templateHint} ${scaleHint} ${positionHint} ${brushShapeHint} ${backgroundHint} ${recenterHint}`;
  }
  els.studioPortSelect.disabled = state.studio.busy || executionActive;
  els.refreshPortsButton.disabled = state.studio.busy || executionActive;
  els.sizeSelect.disabled = state.studio.busy || executionActive;
  els.brushSizeSelect.disabled = state.studio.busy || executionActive;
  els.brushShapeSelect.disabled = state.studio.busy || executionActive;
  els.templateCategorySelect.disabled = state.studio.busy || executionActive;
  els.templateSelect.disabled = state.studio.busy || executionActive;
  els.scaleRange.disabled = state.studio.busy || executionActive;
  els.scaleInput.disabled = state.studio.busy || executionActive;
  els.offsetXRange.disabled = state.studio.busy || executionActive;
  els.offsetXInput.disabled = state.studio.busy || executionActive;
  els.offsetYRange.disabled = state.studio.busy || executionActive;
  els.offsetYInput.disabled = state.studio.busy || executionActive;
  els.colorModeSelect.disabled = state.studio.busy || executionActive;
  els.recenterStrategyCheckbox.disabled = state.studio.busy || executionActive;
  if (els.contourFillSelect) {
    els.contourFillSelect.disabled = state.studio.busy || executionActive;
  }
  if (els.brushPickerMemoryCheckbox) {
    els.brushPickerMemoryCheckbox.disabled = state.studio.busy || executionActive;
  }
  els.autoRemoveBackgroundCheckbox.disabled = state.studio.busy || executionActive;
  els.previewGuideSelect.disabled = false;
  els.colorCountSelect.disabled =
    state.studio.busy || executionActive || state.studio.colorMode === "mono";
  els.thresholdLabel.textContent =
    state.studio.colorMode === "mono" ? "单色阈值" : "当前模式下不使用阈值";
  els.thresholdRange.disabled = state.studio.busy || executionActive;
  els.quickStartButton.textContent = "一键开始绘制";
  els.executeButton.textContent = "执行现有脚本";
  els.quickStartButton.disabled =
    state.studio.busy ||
    executionActive ||
    !hasImage ||
    !hasPort ||
    !controllerReady ||
    unsupportedSelectedBrush;
  els.executeButton.disabled =
    state.studio.busy ||
    executionActive ||
    state.commands.length === 0 ||
    !hasPort ||
    !controllerReady ||
    unsupportedGeneratedBrush;
  els.generateButton.disabled =
    state.studio.busy || executionActive || unsupportedSelectedBrush;
  els.pauseExecutionButton.disabled = !executionRunning;
  els.resumeExecutionButton.disabled = !executionPaused;
  els.stopExecutionButton.disabled = !(executionRunning || executionPaused);
  els.executionEmergencyPanel.classList.toggle("hidden", !showExecutionEmergencyReset);
  els.resetExecutionButton.disabled = !showExecutionEmergencyReset;
  renderStudioExecutionStatus();
  renderOfficialPalettePreview();
  renderRecoverySessions();

  if (state.studio.colorMode !== "mono") {
    els.thresholdRange.disabled = true;
    els.thresholdValue.textContent = "-";
  } else {
    els.thresholdRange.disabled = state.studio.busy || executionActive;
    els.thresholdValue.textContent = els.thresholdRange.value;
  }

  if (!hasImage) {
    els.executionHint.textContent = "请先导入一张图片，然后可以直接点“一键开始绘制”。";
    renderStudioConnectionStatus();
    return;
  }

  if (unsupportedSelectedBrush) {
    els.executionHint.textContent =
      state.commands.length > 0 && !unsupportedGeneratedBrush
        ? `当前控件已切到 ${state.studio.brushSize} 号${selectedBrushShapeLabel}，这一档暂不支持重新生成；你仍可以执行上一次按 ${generatedProfile.brushSize} 号${generatedProfile.brushShape === "round" ? "圆形像素笔刷" : "方块像素笔刷"}生成的脚本。`
        : `当前选的是 ${state.studio.brushSize} 号${selectedBrushShapeLabel}，这一档暂不支持生成或执行。请切回方块像素笔刷，或改用 1 号圆形像素笔刷。`;
    renderStudioConnectionStatus();
    return;
  }

  if (!state.ports.length) {
    els.executionHint.textContent =
      "还没有检测到串口设备。请确认使用可传输数据的 USB 线、重新插拔 ESP32；在刷入固件页确认 PlatformIO 就绪后可安装 CP210x 或 CH340/CH341 驱动。";
    renderStudioConnectionStatus();
    return;
  }

  if (!hasPort) {
    els.executionHint.textContent = "请先选择一个串口设备。";
    renderStudioConnectionStatus();
    return;
  }

  if (!controllerReady) {
    els.executionHint.textContent =
      "串口设备已经选好，但手柄还没到“已就绪”。请先去“手柄测试”页完成连接。";
    renderStudioConnectionStatus();
    return;
  }

  if (state.studio.fillCount > 0) {
    els.executionHint.textContent =
      "当前脚本含油漆桶指令。请从空白白色画布开始，保持默认色盘、画笔工具和居中光标。绘制时请勿操作手柄或屏幕。";
    renderStudioConnectionStatus();
    syncDesktopShellUi();
    return;
  }

  els.executionHint.textContent =
    generatedProfile.colorMode === "mono"
      ? `当前会把按 ${generatedProfile.imageScalePercent}% 缩放、${describeImagePosition(generatedProfile.imageOffsetXPercent, generatedProfile.imageOffsetYPercent, false)}后的 256x256 黑白脚本通过串口发送到 ${state.selectedPortPath}，模板为“${generatedProfile.templateLabel}”。开始后 ESP32 会先按 X、X 打开笔刷页，从默认的 7 像素圆点笔刷自动切到 ${generatedProfile.brushSize} 像素${generatedProfile.brushShape === "round" ? "圆形像素笔刷" : "方块像素笔刷"}，并连按三次 A 完成选中和返回画布；随后会额外等待约 3 秒，再从画布中心继续翻译成方向键移动与 A 绘制。`
      : generatedProfile.colorMode === "official"
        ? `当前会把按 ${generatedProfile.imageScalePercent}% 缩放、${describeImagePosition(generatedProfile.imageOffsetXPercent, generatedProfile.imageOffsetYPercent, false)}后的 256x256 官方色脚本通过串口发送到 ${state.selectedPortPath}，模板为“${generatedProfile.templateLabel}”。请先保持右侧 9 个槽位默认颜色不变；开始后 ESP32 会先按 X、X 打开笔刷页，从默认的 7 像素圆点笔刷自动切到 ${generatedProfile.brushSize} 像素${generatedProfile.brushShape === "round" ? "圆形像素笔刷" : "方块像素笔刷"}，并连按三次 A 完成选中和返回画布；随后会额外等待约 3 秒，再按这组默认槽位状态去配置内置 7x12 色盘并继续绘制。`
        : `当前会把按 ${generatedProfile.imageScalePercent}% 缩放、${describeImagePosition(generatedProfile.imageOffsetXPercent, generatedProfile.imageOffsetYPercent, false)}后的 256x256 自动量化多色脚本通过串口发送到 ${state.selectedPortPath}，模板为“${generatedProfile.templateLabel}”。开始后 ESP32 也会先按 X、X 打开笔刷页，从默认的 7 像素圆点笔刷自动切到 ${generatedProfile.brushSize} 像素${generatedProfile.brushShape === "round" ? "圆形像素笔刷" : "方块像素笔刷"}，并连按三次 A 完成选中和返回画布；随后会额外等待约 3 秒，再分批把当前预览实际用到的颜色写入 9 个自定义槽位后再绘制，这条路线仍处于实验阶段，建议先从颜色较少、结构简单的图片开始。`;
  renderStudioConnectionStatus();
  syncDesktopShellUi();
}

function syncFirmwareUi() {
  const switchModel = state.firmwareSwitchModels.find(
    (item) => item.id === state.firmware.switchModelId,
  );
  const environment = state.firmwareEnvironments.find(
    (item) => item.id === state.firmware.environmentId,
  );
  const selectedPortAvailable = state.ports.some((port) => port.path === state.selectedPortPath);

  if (switchModel && environment) {
    els.firmwareEnvHint.textContent = `${switchModel.description} 当前硬件环境：${environment.label}`;
    els.firmwareWebFlasherHint.textContent =
      `GitHub Pages 上也有在线刷固件的网站。若改用网页端，请刷入与当前选择的 ${switchModel.label} 对应的版本；刷完后再到“手柄测试”页继续连接。`;
    els.firmwareModelSelect.value = switchModel.id;
    els.firmwareEnvSelect.value = environment.id;
  } else if (environment) {
    els.firmwareEnvHint.textContent = environment.description;
    els.firmwareWebFlasherHint.textContent =
      "GitHub Pages 上也有在线刷固件的网站。请在网页端刷入与当前固件版本对应的版本，刷完后再到“手柄测试”页继续连接。";
    els.firmwareEnvSelect.value = environment.id;
  } else {
    els.firmwareWebFlasherHint.textContent =
      "GitHub Pages 上也有在线刷固件的网站。请在网页端刷入与当前固件版本对应的版本，刷完后再到“手柄测试”页继续连接。";
  }

  const installStatus = state.firmwareTooling.install?.status ?? "idle";
  const installing = installStatus === "running";

  els.firmwareInstallToolingButton.classList.toggle("hidden", state.firmwareTooling.available);
  els.firmwareInstallToolingButton.disabled = state.firmware.busy || installing;
  els.firmwareInstallToolingButton.textContent = installing ? "正在准备 PlatformIO..." : "准备 PlatformIO";

  if (!state.firmwareTooling.available) {
    els.firmwarePlatformIoHint.textContent =
      installing
        ? "正在准备 PlatformIO，请等待下方日志完成。"
        : "当前没有检测到 PlatformIO。刷入固件需要先准备 PlatformIO。";
  } else {
    els.firmwarePlatformIoHint.textContent = `PlatformIO 已就绪：${state.firmwareTooling.path}`;
  }

  if (state.missingSelectedPortPath) {
    els.firmwareEnvHint.textContent = `之前选择的串口 ${state.missingSelectedPortPath} 已断开，请重新选择目标设备。`;
  }

  syncWindowsSerialDriverUi();

  els.firmwarePortSelect.disabled = state.firmware.busy;
  els.firmwareModelSelect.disabled = state.firmware.busy || state.firmwareSwitchModels.length === 0;
  els.firmwareStopButton.disabled = !state.firmware.busy;
  els.firmwareFlashButton.disabled =
    state.firmware.busy || installing || !state.firmwareTooling.available || !selectedPortAvailable;
  renderFirmwareStatus();
}

function syncWindowsSerialDriverUi() {
  const driverInstallStatus = state.windowsSerialDrivers.install?.status ?? "idle";
  const driverInstalling = driverInstallStatus === "running";
  const isWindows = state.windowsSerialDrivers.platform === "win32";
  const shouldShowDriverPanel = isWindows;
  const cp210xDriver = getWindowsSerialDriver("cp210x");
  const ch341Driver = getWindowsSerialDriver("ch341");

  els.windowsDriverPanel.classList.toggle("hidden", !shouldShowDriverPanel);

  if (!shouldShowDriverPanel) {
    return;
  }

  if (!state.windowsSerialDrivers.supported) {
    els.windowsDriverHint.textContent =
      state.windowsSerialDrivers.reason ?? "当前仅支持 Windows x64 的一键串口驱动安装。";
  } else if (state.ports.length > 0) {
    els.windowsDriverHint.textContent =
      "如果当前开发板仍未识别，或更换板子后仍没有新的串口出现，可以重装 CP210x 驱动；如果仍无效果，再安装 CH340/CH341 驱动。";
  } else {
    els.windowsDriverHint.textContent =
      "如果还没有检测到串口，请先确认使用可传输数据的 USB 线并重新插拔 ESP32；仍无串口时优先安装 CP210x 驱动，如果仍检测不到再安装 CH340/CH341 驱动。";
  }

  els.installCp210xDriverButton.disabled =
    state.firmware.busy || driverInstalling || !state.windowsSerialDrivers.supported || !cp210xDriver?.available;
  els.installCh341DriverButton.disabled =
    state.firmware.busy || driverInstalling || !state.windowsSerialDrivers.supported || !ch341Driver?.available;
  els.installCp210xDriverButton.textContent =
    driverInstalling && state.windowsSerialDrivers.install?.driverId === "cp210x"
      ? "正在安装 CP210x..."
      : "安装 CP210x 驱动（优先）";
  els.installCh341DriverButton.textContent =
    driverInstalling && state.windowsSerialDrivers.install?.driverId === "ch341"
      ? "正在安装 CH340/CH341..."
      : "安装 CH340/CH341 驱动（备选）";
}

function renderTimingBenchmarkResult() {
  const benchmark = state.timingLab.benchmark;
  const benchmarkLabel = benchmark.label || "测试";
  const tone =
    benchmark.status === "running"
      ? "running"
      : benchmark.status === "success"
        ? "success"
        : benchmark.status === "error"
          ? "error"
          : "idle";
  const pill =
    benchmark.status === "running"
      ? "测试中"
      : benchmark.status === "success"
        ? "成功"
        : benchmark.status === "error"
          ? "失败"
          : "未开始";
  const title =
    benchmark.status === "running"
      ? `正在运行${benchmarkLabel}`
      : benchmark.status === "success"
        ? `${benchmarkLabel}完成`
        : benchmark.status === "error"
          ? `${benchmarkLabel}失败`
          : "等待开始测试";

  els.timingBenchmarkCard.className = `firmware-status-card timing-benchmark-card firmware-status-${tone}`;
  els.timingBenchmarkPill.textContent = pill;
  els.timingBenchmarkTitle.textContent = title;
  els.timingBenchmarkDetail.textContent = benchmark.detail;
  els.timingBenchmarkTiming.textContent = formatTimingSummary({
    buttonPressDuration: benchmark.buttonPressDuration,
    inputDelay: benchmark.inputDelay,
    homeDuration: benchmark.homeDuration,
  });
  els.timingBenchmarkMeasured.textContent =
    typeof benchmark.measuredMs === "number" ? `${benchmark.measuredMs} ms` : "-";
  els.timingBenchmarkTheoretical.textContent =
    typeof benchmark.theoreticalMs === "number"
      ? `${benchmark.theoreticalMs} ms（${benchmark.commandCount} 动作）`
      : "-";
  els.timingBenchmarkAverage.textContent =
    typeof benchmark.averageMs === "number" ? `${benchmark.averageMs} ms / 动作` : "-";
  els.timingBenchmarkDeviceSummary.textContent = benchmark.deviceSummary || "-";
  els.timingBenchmarkTime.textContent =
    benchmark.updatedAt instanceof Date ? benchmark.updatedAt.toLocaleTimeString() : "-";
}

function syncTimingLabUi() {
  const hasPort = Boolean(state.selectedPortPath);
  const controllerReady = isControllerReadyForStudio();
  const executionActive = isStudioExecutionActive();
  const inputTiming = state.sharedTiming;
  const disabled = state.timingLab.busy || executionActive || state.serialSession.busy;

  state.timingLab.quickStep =
    state.timingLab.quickStep === 3 || state.timingLab.quickStep === 5 ? state.timingLab.quickStep : 1;

  els.timingPortSelect.disabled = disabled;
  els.timingStepSelect.disabled = disabled;
  els.timingStepSelect.value = String(state.timingLab.quickStep);
  els.timingInputDelayRange.disabled = disabled;
  els.timingInputDelayInput.disabled = disabled;
  els.timingButtonPressRange.disabled = disabled;
  els.timingButtonPressInput.disabled = disabled;
  els.timingResetButton.disabled = disabled;
  els.timingInputDelayRange.value = String(inputTiming.inputDelay);
  els.timingInputDelayInput.value = String(inputTiming.inputDelay);
  els.timingButtonPressRange.value = String(inputTiming.buttonPressDuration);
  els.timingButtonPressInput.value = String(inputTiming.buttonPressDuration);
  els.timingCurrentSummary.textContent =
    `当前会同时用于手柄测试、测速和正式绘制：稳定等待 ${inputTiming.inputDelay}ms · 按键保持 ${inputTiming.buttonPressDuration}ms。`;

  const inputDelayGuide = describeInputDelaySetting(inputTiming.inputDelay);
  const buttonPressGuide = describeButtonPressSetting(inputTiming.buttonPressDuration);
  els.timingInputDelayBadge.textContent = inputDelayGuide.badge;
  els.timingInputDelayTip.textContent = inputDelayGuide.tip;
  els.timingButtonPressBadge.textContent = buttonPressGuide.badge;
  els.timingButtonPressTip.textContent = buttonPressGuide.tip;
  els.timingBenchmarkStandardSummary.textContent = formatTimingBenchmarkSummary(
    TIMING_BENCHMARK_MODES.standard,
    inputTiming,
  );
  els.timingBenchmarkLongSummary.textContent = formatTimingBenchmarkSummary(
    TIMING_BENCHMARK_MODES.long,
    inputTiming,
  );
  els.timingBenchmarkReproSummary.textContent = formatTimingBenchmarkSummary(
    TIMING_BENCHMARK_MODES.repro,
    inputTiming,
  );

  const canSendTimingCommands = !disabled && hasPort && controllerReady;

  els.timingActionButtons.forEach((button) => {
    button.disabled = !canSendTimingCommands;
  });
  els.timingBenchmarkButton.disabled = !canSendTimingCommands;
  els.timingLongBenchmarkButton.disabled = !canSendTimingCommands;
  els.timingReproBenchmarkButton.disabled = !canSendTimingCommands;

  if (!hasPort) {
    els.timingStatusHint.textContent = "先在上面选一个串口设备，再开始试动作或跑测试。";
  } else if (!controllerReady) {
    els.timingStatusHint.textContent =
      "串口已经选好。下一步去“手柄测试”页把手柄连到“已就绪”，再回来调参数。";
  } else {
    els.timingStatusHint.textContent =
      "现在发出的每个测试都会先套用当前参数。建议先试 1 格，再跑“快速检查”，最后再决定要不要跑长测。";
  }

  renderTimingBenchmarkResult();
}

function syncControllerUi() {
  const hasPort = Boolean(state.selectedPortPath);
  const ready = state.controller.status.readyValue === true;
  const canSendTestCommands = !state.controller.busy && !state.serialSession.busy && hasPort && ready;

  els.controllerPortSelect.disabled = state.controller.busy || state.serialSession.busy;

  const shouldDisable = state.controller.busy || state.serialSession.busy || !hasPort;
  els.controllerInfoButton.disabled = shouldDisable;
  els.controllerResetButton.disabled = shouldDisable;
  els.controllerClearPeerButton.disabled = shouldDisable;
  els.controllerSendCustomButton.disabled = !canSendTestCommands;
  els.controllerCustomCommands.disabled = !canSendTestCommands;
  els.controllerDisconnectButton.disabled = state.controller.busy || !state.serialSession.connected;
  els.controllerActionButtons.forEach((button) => {
    button.disabled = !canSendTestCommands;
  });
  els.controllerTimingHint.textContent = `当前动作测试会先套用 ${buildSharedTimingConfigCommand()}。`;
  renderSerialSessionStatus();
}

function setTimingLabBusy(isBusy) {
  state.timingLab.busy = isBusy;
  syncTimingLabUi();
  syncControllerUi();
}

function appendExecutionLines(logTarget, lines) {
  (lines ?? []).forEach((line) => appendLog(logTarget, `[device] ${line}`));
}

async function runExecution({
  commands,
  target,
  portPath,
  baudRate,
  ackTimeoutMs,
  retries,
  setBusy,
  logTarget,
  successLabel,
}) {
  setBusy(true);

  try {
    const response = await fetch("/api/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target,
        commands,
        portPath: target === "serial" ? portPath : undefined,
        baudRate,
        ackTimeoutMs,
        retries,
        ackDelayMs: 0,
      }),
    });
    const payload = await response.json();
    applySerialSessionSnapshot(payload.session);

    if (!response.ok) {
      appendExecutionLines(logTarget, payload.lines);
      throw new Error(payload.error ?? "执行失败");
    }

    appendLog(logTarget, `${successLabel}完成：${payload.totalCommands} 条命令，目标 ${payload.target}`);
    appendExecutionLines(logTarget, payload.lines);
    return payload;
  } catch (error) {
    appendLog(logTarget, `执行失败：${getErrorMessage(error)}`);
    return null;
  } finally {
    setBusy(false);
  }
}

function prependSharedTimingCommand(commands) {
  if (commands[0]?.startsWith("CFG INPUT ")) {
    return commands;
  }

  return [buildSharedTimingConfigCommand(), ...commands];
}

async function runTimedSerialCommands({
  commands,
  label,
  logTarget,
  setBusy,
  successLabel,
}) {
  if (!state.selectedPortPath) {
    appendLog(logTarget, "请先选择一个串口设备。");
    return null;
  }

  const timedCommands = prependSharedTimingCommand(commands);
  appendLog(logTarget, `${label}：${state.selectedPortPath} · ${formatTimingSummary(state.sharedTiming)}`);

  const startedAt = Date.now();
  const payload = await runExecution({
    commands: timedCommands,
    target: "serial",
    portPath: state.selectedPortPath,
    baudRate: state.studio.profile.baudRate,
    ackTimeoutMs: state.studio.profile.ackTimeoutMs,
    retries: state.studio.profile.commandRetryCount,
    setBusy,
    logTarget,
    successLabel,
  });

  if (!payload) {
    return null;
  }

  return {
    payload,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    actionCommandCount: commands.length,
  };
}

async function runControllerCommands(commands, label) {
  const result = await runTimedSerialCommands({
    commands,
    label,
    logTarget: els.controllerLogOutput,
    setBusy: setControllerBusy,
    successLabel: label,
  });
  const payload = result?.payload ?? null;

  if (payload?.lines) {
    updateControllerStatusFromLines(payload.lines);
  } else {
    await requestControllerStatus();
  }

  return payload;
}

async function runTimingLabCommands(commands, label) {
  const result = await runTimedSerialCommands({
    commands,
    label,
    logTarget: els.timingLogOutput,
    setBusy: setTimingLabBusy,
    successLabel: label,
  });

  if (result?.payload?.lines) {
    updateControllerStatusFromLines(result.payload.lines);
  } else {
    await requestControllerStatus();
  }

  return result;
}

function buildSquareSpiralBenchmarkCommands(spiralDepth) {
  const commands = ["P"];
  let directionIndex = 0;

  for (let length = 1; length <= spiralDepth; length += 1) {
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const direction = TIMING_BENCHMARK_DIRECTIONS[directionIndex % TIMING_BENCHMARK_DIRECTIONS.length];

      if (!direction) {
        continue;
      }

      for (let step = 0; step < length; step += 1) {
        commands.push(`M ${direction.dx} ${direction.dy}`);
        commands.push("P");
      }

      directionIndex += 1;
    }
  }

  return commands;
}

function buildDotMatrixBenchmarkCommands(rowCount, columnCount, options = {}) {
  if (rowCount <= 0 || columnCount <= 0) {
    return [];
  }

  const commands = [];

  if (options.centerAroundCurrent === true && columnCount > 1) {
    const centeringMoves = Math.floor((columnCount - 1) / 2);

    for (let step = 0; step < centeringMoves; step += 1) {
      commands.push("M -1 0");
    }
  }

  commands.push("P");

  for (let row = 0; row < rowCount; row += 1) {
    const horizontalStep = row % 2 === 0 ? 1 : -1;

    for (let column = 1; column < columnCount; column += 1) {
      commands.push(`M ${horizontalStep} 0`);
      commands.push("P");
    }

    if (row < rowCount - 1) {
      commands.push("M 0 1");
      commands.push("P");
    }
  }

  return commands;
}

function buildTimingBenchmarkCommands(mode) {
  if (mode.pattern === "dot-matrix") {
    return buildDotMatrixBenchmarkCommands(mode.rowCount ?? 0, mode.columnCount ?? 0, {
      centerAroundCurrent: mode.centerAroundCurrent === true,
    });
  }

  return buildSquareSpiralBenchmarkCommands(mode.spiralDepth ?? 0);
}

function summarizeTimingDeviceLines(lines) {
  const summary = (lines ?? [])
    .filter(
      (line) =>
        !line.startsWith("INFO target=") &&
        !line.startsWith("INFO port=") &&
        line !== "INFO completed",
    )
    .slice(-3);

  return summary.length > 0 ? summary.join(" | ") : "本次没有额外设备信息。";
}

async function runTimingBenchmark(modeKey = "standard") {
  const mode = TIMING_BENCHMARK_MODES[modeKey] ?? TIMING_BENCHMARK_MODES.standard;
  const benchmarkCommands = buildTimingBenchmarkCommands(mode);
  const commandCount = benchmarkCommands.length;
  const benchmarkTiming = { ...state.sharedTiming };
  state.timingLab.benchmark = {
    ...state.timingLab.benchmark,
    status: "running",
    label: mode.title,
    detail: mode.runningDetail,
    buttonPressDuration: benchmarkTiming.buttonPressDuration,
    inputDelay: benchmarkTiming.inputDelay,
    homeDuration: benchmarkTiming.homeDuration,
    commandCount,
    measuredMs: null,
    theoreticalMs: null,
    averageMs: null,
    deviceSummary: "等待设备返回...",
    updatedAt: new Date(),
  };
  syncTimingLabUi();

  const result = await runTimingLabCommands(
    benchmarkCommands,
    `${mode.buttonLabel}测速`,
  );

  if (!result) {
    state.timingLab.benchmark = {
      ...state.timingLab.benchmark,
      status: "error",
      detail: `${mode.title}没有完成。请查看下方日志，确认手柄连接是否仍处于“已就绪”，或把 timing 再调慢一点后重试。`,
      deviceSummary: "测速失败，请查看日志。",
      updatedAt: new Date(),
    };
    syncTimingLabUi();
    return;
  }

  const theoreticalMs =
    result.actionCommandCount *
    (benchmarkTiming.buttonPressDuration + benchmarkTiming.inputDelay);
  state.timingLab.benchmark = {
    ...state.timingLab.benchmark,
    status: "success",
    detail: mode.successDetail,
    measuredMs: result.elapsedMs,
    theoreticalMs,
    averageMs:
      result.actionCommandCount > 0 ? Math.round(result.elapsedMs / result.actionCommandCount) : null,
    deviceSummary: summarizeTimingDeviceLines(result.payload.lines),
    updatedAt: new Date(),
  };
  syncTimingLabUi();
}

function mapControllerActionToCommands(action, step) {
  const normalizedStep = Number.isFinite(step) && step > 0 ? step : 1;

  switch (action) {
    case "move-up":
      return [`M 0 ${-normalizedStep}`];
    case "move-down":
      return [`M 0 ${normalizedStep}`];
    case "move-left":
      return [`M ${-normalizedStep} 0`];
    case "move-right":
      return [`M ${normalizedStep} 0`];
    case "dpad-up":
      return ["BTN DUP"];
    case "dpad-down":
      return ["BTN DDOWN"];
    case "dpad-left":
      return ["BTN DLEFT"];
    case "dpad-right":
      return ["BTN DRIGHT"];
    case "button-a":
      return ["BTN A"];
    case "button-b":
      return ["BTN B"];
    case "button-x":
      return ["BTN X"];
    case "button-y":
      return ["BTN Y"];
    case "button-l":
      return ["BTN L"];
    case "button-r":
      return ["BTN R"];
    case "button-zl":
      return ["BTN ZL"];
    case "button-zr":
      return ["BTN ZR"];
    case "button-minus":
      return ["BTN MINUS"];
    case "button-plus":
      return ["BTN PLUS"];
    case "button-home":
      return ["BTN HOME"];
    case "button-capture":
      return ["BTN CAPTURE"];
    case "button-ls":
      return ["BTN LS"];
    case "button-rs":
      return ["BTN RS"];
    case "pair-lr":
      return ["BTN L+R"];
    case "recenter-stick-only":
      return [
        RECENTER_DIAGNOSTIC_INPUT_CONFIG_COMMAND,
        RECENTER_DIAGNOSTIC_STICK_LEFT_COMMAND,
      ];
    case "recenter-stick-wait":
      return [
        RECENTER_DIAGNOSTIC_INPUT_CONFIG_COMMAND,
        RECENTER_DIAGNOSTIC_STICK_LEFT_COMMAND,
        "W 500",
      ];
    case "recenter-full":
      return [
        RECENTER_DIAGNOSTIC_INPUT_CONFIG_COMMAND,
        RECENTER_DIAGNOSTIC_STICK_LEFT_COMMAND,
        "W 1000",
        RECENTER_DIAGNOSTIC_STICK_UP_COMMAND,
        "W 1000",
        "BTN X",
        "W 500",
        "BTN X",
        "W 500",
        "BTN A",
      ];
    default:
      return [];
  }
}

async function refreshPorts({ log } = {}) {
  if (typeof log === "function") {
    log("正在刷新串口列表...");
  }

  try {
    const previousSelectedPortPath = state.selectedPortPath;
    const response = await fetch("/api/ports");
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "串口列表获取失败");
    }

    state.ports = Array.isArray(payload.ports) ? payload.ports : [];

    if (!previousSelectedPortPath) {
      state.selectedPortPath = pickPreferredPortPath();
      state.missingSelectedPortPath = null;
    } else if (state.ports.some((port) => port.path === previousSelectedPortPath)) {
      state.selectedPortPath = previousSelectedPortPath;
      state.missingSelectedPortPath = null;
    } else {
      state.selectedPortPath = "";
      state.missingSelectedPortPath = previousSelectedPortPath;
    }

    renderPortSelects();
    syncStudioUi();
    syncFirmwareUi();
    syncControllerUi();

    if (typeof log === "function") {
      log(
        state.ports.length
          ? `检测到 ${state.ports.length} 个串口设备。`
          : "当前没有检测到串口设备。请换数据线、重新插拔 ESP32；PlatformIO 就绪后仍无设备时优先安装 CP210x 驱动，再尝试 CH340/CH341 驱动。",
      );

      if (state.missingSelectedPortPath) {
        log(`之前选择的串口 ${state.missingSelectedPortPath} 已消失，请重新选择目标设备。`);
      }
    }
  } catch (error) {
    if (typeof log === "function") {
      log(`刷新串口失败：${getErrorMessage(error)}`);
    }
  }
}

function pickPreferredPortPath() {
  const usbPort = state.ports.find((port) => /usb|slab|espressif|cp210|wch|uart/i.test(port.label));
  return usbPort?.path ?? state.ports[0]?.path ?? "";
}

function renderPortSelects() {
  const selects = [
    els.studioPortSelect,
    els.firmwarePortSelect,
    els.controllerPortSelect,
    els.timingPortSelect,
  ];

  selects.forEach((select) => {
    select.innerHTML = "";

    if (state.missingSelectedPortPath) {
      const missingOption = document.createElement("option");
      missingOption.value = "";
      missingOption.textContent = `之前选择的串口已断开：${state.missingSelectedPortPath}`;
      missingOption.selected = true;
      select.appendChild(missingOption);
    } else if (state.ports.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "未检测到串口";
      select.appendChild(option);
      return;
    }

    state.ports.forEach((port, index) => {
      const option = document.createElement("option");
      option.value = port.path;
      option.textContent = port.label;
      option.selected = state.selectedPortPath ? port.path === state.selectedPortPath : index === 0 && !state.missingSelectedPortPath;
      select.appendChild(option);
    });
  });
  syncDesktopShellUi();
}

async function loadFirmwareInfo() {
  try {
    const response = await fetch("/api/firmware/info");
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "固件信息加载失败");
    }

    const previousLineCount = state.firmwareTooling.installLineCount;
    state.firmwareTooling = {
      ...state.firmwareTooling,
      ...(payload.platformIo ?? {}),
      python: payload.python ?? state.firmwareTooling.python,
      install: payload.install ?? state.firmwareTooling.install,
      installLineCount: previousLineCount,
    };
    state.firmwareSwitchModels = Array.isArray(payload.switchModels) ? payload.switchModels : [];
    state.firmwareEnvironments = Array.isArray(payload.environments) ? payload.environments : [];

    if (payload.install?.status === "running") {
      applyFirmwareToolingInstallSnapshot(payload.install);
      pollFirmwareToolingInstall();
    }

    if (payload.flash) {
      applyFirmwareFlashSnapshot(payload.flash);

      if (payload.flash.status === "running") {
        pollFirmwareFlash();
      }
    }

    if (!state.firmwareSwitchModels.some((item) => item.id === state.firmware.switchModelId)) {
      state.firmware.switchModelId = state.firmwareSwitchModels[0]?.id ?? "";
    }

    if (!state.firmwareEnvironments.some((item) => item.id === state.firmware.environmentId)) {
      state.firmware.environmentId = state.firmwareEnvironments[0]?.id ?? "";
    }

    renderFirmwareSwitchModels();
    renderFirmwareEnvironments();
  } catch (error) {
    appendLog(els.firmwareLogOutput, `加载固件信息失败：${getErrorMessage(error)}`);
  } finally {
    syncFirmwareUi();
  }
}

async function loadWindowsSerialDriversInfo() {
  try {
    const response = await fetch("/api/windows-serial-drivers/info");
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "Windows 串口驱动信息加载失败");
    }

    const previousLineCount = state.windowsSerialDrivers.installLineCount;
    state.windowsSerialDrivers = {
      ...state.windowsSerialDrivers,
      supported: payload.supported === true,
      platform: payload.platform ?? null,
      arch: payload.arch ?? null,
      reason: payload.reason ?? null,
      drivers: Array.isArray(payload.drivers) ? payload.drivers : [],
      install: payload.install ?? state.windowsSerialDrivers.install,
      installLineCount: previousLineCount,
    };

    if (payload.install?.status === "running") {
      applyWindowsSerialDriverInstallSnapshot(payload.install);
      pollWindowsSerialDriverInstall();
    }
  } catch (error) {
    appendLog(els.firmwareLogOutput, `加载 Windows 串口驱动信息失败：${getErrorMessage(error)}`);
  } finally {
    syncFirmwareUi();
  }
}

function getWindowsSerialDriver(driverId) {
  return state.windowsSerialDrivers.drivers.find((driver) => driver.id === driverId) ?? null;
}

async function loadOfficialPalette() {
  try {
    const response = await fetch("/api/official-palette");
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error ?? "官方色盘加载失败");
    }

    state.studio.officialPalette = {
      rows: typeof payload.rows === "number" ? payload.rows : 0,
      cols: typeof payload.cols === "number" ? payload.cols : 0,
      grid: Array.isArray(payload.grid) ? payload.grid : [],
    };
    renderOfficialPalettePreview();
  } catch (error) {
    appendLog(els.studioLogOutput, `加载官方色盘失败：${getErrorMessage(error)}`);
  }
}

function renderFirmwareEnvironments() {
  els.firmwareEnvSelect.innerHTML = "";

  if (state.firmwareEnvironments.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "未检测到可用环境";
    els.firmwareEnvSelect.appendChild(option);
    return;
  }

  state.firmwareEnvironments.forEach((environment, index) => {
    const option = document.createElement("option");
    option.value = environment.id;
    option.textContent = environment.recommended
      ? `${environment.label}（推荐）`
      : environment.label;
    option.selected = state.firmware.environmentId
      ? environment.id === state.firmware.environmentId
      : index === 0;
    els.firmwareEnvSelect.appendChild(option);
  });
}

function renderFirmwareSwitchModels() {
  els.firmwareModelSelect.innerHTML = "";

  if (state.firmwareSwitchModels.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "未检测到可用型号";
    els.firmwareModelSelect.appendChild(option);
    return;
  }

  state.firmwareSwitchModels.forEach((model, index) => {
    const option = document.createElement("option");
    option.value = model.id;
    option.textContent = model.recommended ? `${model.label}（推荐）` : model.label;
    option.selected = state.firmware.switchModelId
      ? model.id === state.firmware.switchModelId
      : index === 0;
    els.firmwareModelSelect.appendChild(option);
  });
}

function setFirmwareResult({ status, title, detail, environmentLabel, portPath }) {
  state.firmware.result = {
    status,
    title,
    detail,
    environmentLabel,
    portPath,
    updatedAt: new Date(),
  };
  renderFirmwareStatus();
}

function renderFirmwareStatus() {
  const environment = state.firmwareEnvironments.find(
    (item) => item.id === state.firmware.environmentId,
  );
  const result = state.firmware.result;
  const metaEnvironment =
    result.environmentLabel && result.environmentLabel !== "-"
      ? result.environmentLabel
      : environment?.label ?? "-";
  const metaPort =
    result.portPath && result.portPath !== "-"
      ? result.portPath
      : state.selectedPortPath || "未选择";
  const metaTooling = state.firmwareTooling.available
    ? state.firmwareTooling.path ?? "已检测到"
    : "未检测到";
  const metaTime = result.updatedAt ? result.updatedAt.toLocaleString() : "-";

  els.firmwareStatusCard.className = `firmware-status-card firmware-status-${result.status}`;
  els.firmwareStatusPill.textContent = firmwareStatusLabel(result.status);
  els.firmwareStatusTitle.textContent = result.title;
  els.firmwareStatusDetail.textContent = result.detail;
  els.firmwareStatusEnv.textContent = metaEnvironment;
  els.firmwareStatusPort.textContent = metaPort;
  els.firmwareStatusTooling.textContent = metaTooling;
  els.firmwareStatusTime.textContent = metaTime;
}

function renderControllerStatus() {
  const result = state.controller.status;
  const metaTime = result.updatedAt ? result.updatedAt.toLocaleString() : "-";

  els.controllerStatusCard.className = `firmware-status-card controller-status-card firmware-status-${result.tone}`;
  els.controllerStatusPill.textContent = result.pill;
  els.controllerStatusTitle.textContent = result.title;
  els.controllerStatusDetail.textContent = result.detail;
  els.controllerHealthDiscoverable.textContent = result.discoverable;
  els.controllerHealthAuth.textContent = result.auth;
  els.controllerHealthConnected.textContent = result.connected;
  els.controllerHealthPaired.textContent = result.paired;
  els.controllerHealthReady.textContent = result.ready;
  els.controllerStatusTransport.textContent = result.transport;
  els.controllerStatusProfile.textContent = result.profile;
  els.controllerStatusPeer.textContent = result.peer;
  els.controllerStatusInitStep.textContent = result.initStep;
  els.controllerStatusInitError.textContent = result.initError;
  els.controllerStatusTime.textContent = metaTime;
  syncDesktopShellUi();
}

function firmwareStatusLabel(status) {
  switch (status) {
    case "running":
      return "进行中";
    case "success":
      return "已成功";
    case "error":
      return "失败";
    default:
      return "待执行";
  }
}

function summarizeFirmwareError(message) {
  if (/exclusively lock port|port is busy|Resource temporarily unavailable/i.test(message)) {
    return "串口当前被占用，请先关闭串口监视器或其他串口工具后再重试。";
  }

  if (/Timed out waiting for packet header|Failed to connect|No serial data received|A fatal error occurred/i.test(message)) {
    return "设备没有顺利进入下载模式。请重新插拔开发板，必要时按住 BOOT 键后再重试刷入。";
  }

  if (/could not open port|cannot configure port|No upload port found|No such file or directory|Access is denied|Permission denied|port doesn't exist/i.test(message)) {
    return "当前串口不可用，或端口号已经变化。请刷新串口列表并重新选择目标设备后再重试。";
  }

  if (/timed out after \d+m \d+s/i.test(message)) {
    return "刷入超时了。请检查数据线、下载模式和网络，再重试；如果开发板难以进入下载模式，可以按住 BOOT 键后重新刷入。";
  }

  if (/cancelled by user/i.test(message)) {
    return "刷入任务已停止。请检查端口和开发板状态后再重试。";
  }

  if (/PlatformIO not found/i.test(message)) {
    return "没有找到 PlatformIO，请先确认本机安装是否完成。";
  }

  if (/Unsupported firmware environment/i.test(message)) {
    return "当前目标环境无效，请重新选择开发板环境。";
  }

  const summaryLine = message
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("$ "));

  return summaryLine ?? "刷入失败，请查看下方日志。";
}

const MAX_UI_LOG_LINES = 1_000;
const logLineBuffers = new WeakMap();
const logTranslatedBuffers = new WeakMap();

function ensureLogBuffers(element) {
  let rawLines = logLineBuffers.get(element);
  let translatedLines = logTranslatedBuffers.get(element);
  if (!rawLines || !translatedLines) {
    const emptyLine = getEmptyLogSource(element);
    rawLines = emptyLine ? [emptyLine] : [];
    translatedLines = emptyLine ? [translateUiText(emptyLine)] : [];
    logLineBuffers.set(element, rawLines);
    logTranslatedBuffers.set(element, translatedLines);
    logSources.set(element, rawLines.join("\n"));
  }
  return { rawLines, translatedLines };
}

function appendLog(element, message) {
  const time = new Date().toLocaleTimeString();
  const entry = `[${time}] ${message}`;
  const { rawLines, translatedLines } = ensureLogBuffers(element);

  rawLines.push(entry);
  translatedLines.push(translateUiText(entry));

  if (rawLines.length > MAX_UI_LOG_LINES) {
    const excess = rawLines.length - MAX_UI_LOG_LINES;
    rawLines.splice(0, excess);
    translatedLines.splice(0, excess);
  }

  logSources.set(element, rawLines.join("\n"));
  element.textContent = translatedLines.join("\n");
  element.scrollTop = element.scrollHeight;
}

function clearLog(element) {
  const emptySource = getEmptyLogSource(element);
  const rawLines = emptySource ? [emptySource] : [];
  const translatedLines = emptySource ? [translateUiText(emptySource)] : [];
  logLineBuffers.set(element, rawLines);
  logTranslatedBuffers.set(element, translatedLines);
  setLogSource(element, emptySource);
  element.scrollTop = 0;
}

async function copyLog(element) {
  const source = getLogSource(element);
  await writeClipboardText(getCopyableLogSource(element, source));
  appendLog(element, "日志已复制到剪贴板。");
}

const logSources = new WeakMap();

function getEmptyLogSource(element) {
  if (element === els.studioLogOutput) {
    return "等待生成命令...";
  }

  if (element === els.firmwareLogOutput) {
    return "等待刷入固件...";
  }

  if (element === els.controllerLogOutput) {
    return "等待开始测试...";
  }

  if (element === els.timingLogOutput) {
    return "等待开始调试...";
  }

  return element.dataset.emptyLog ?? "";
}

function getLogSource(element) {
  if (logSources.has(element)) {
    return logSources.get(element) ?? "";
  }

  const source = getEmptyLogSource(element);
  logSources.set(element, source);
  return source;
}

function getCopyableLogSource(element, source = getLogSource(element)) {
  const emptySource = getEmptyLogSource(element);

  if (source === emptySource) {
    return "";
  }

  if (source.startsWith(`${emptySource}\n`)) {
    return source.slice(emptySource.length + 1);
  }

  return source;
}

async function writeClipboardText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (error) {
    const copied = writeClipboardTextWithSelection(text);

    if (!copied) {
      throw error;
    }
  }
}

function writeClipboardTextWithSelection(text) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.width = "1px";
  textarea.style.height = "1px";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();

  try {
    return document.execCommand("copy");
  } finally {
    textarea.remove();
  }
}

function setLogSource(element, source) {
  const rawLines = source ? source.split("\n").slice(-MAX_UI_LOG_LINES) : [];
  const translatedLines = rawLines.map((line) => translateUiText(line));
  logLineBuffers.set(element, rawLines);
  logTranslatedBuffers.set(element, translatedLines);
  logSources.set(element, rawLines.join("\n"));
  element.textContent = translatedLines.join("\n");
}

function refreshLogsForLanguage() {
  [
    els.studioLogOutput,
    els.firmwareLogOutput,
    els.controllerLogOutput,
    els.timingLogOutput,
  ].forEach((element) => {
    const { rawLines } = ensureLogBuffers(element);
    const translatedLines = rawLines.map((line) => translateUiText(line));
    logTranslatedBuffers.set(element, translatedLines);
    element.textContent = translatedLines.join("\n");
  });
}

function getErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);

  if (/Cannot lock port|exclusively lock port|port is busy|Resource temporarily unavailable/i.test(message)) {
    return "串口当前被其他进程占用，常见原因是另一个 Friend Maker 实例或串口工具仍保持连接。请先断开旧连接，或完全退出占用程序后再重试。";
  }

  if (/controller input report failed/i.test(message)) {
    return `${message}。请重新连接手柄，或改用更慢的输入时序后再开始。`;
  }

  return message;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function snapNumberToStep(value, min, step) {
  if (!Number.isFinite(step) || step <= 0) {
    return value;
  }

  return min + Math.round((value - min) / step) * step;
}

function parseIntegerInput(value) {
  const normalized = String(value ?? "").trim();

  if (!normalized || normalized === "+" || normalized === "-") {
    return null;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

function normalizeStudioNumericValue(value, fallback, limits) {
  const parsed = parseIntegerInput(value);

  if (parsed === null) {
    return fallback;
  }

  return clampNumber(parsed, limits.min, limits.max);
}

function normalizeTimingValue(value, fallback, limits) {
  const parsed = parseIntegerInput(value);

  if (parsed === null) {
    return fallback;
  }

  const clamped = clampNumber(parsed, limits.min, limits.max);
  const snapped = snapNumberToStep(clamped, limits.min, limits.step);
  return clampNumber(snapped, limits.min, limits.max);
}

function formatTimingSummary(timing) {
  return `按键保持 ${timing.buttonPressDuration}ms · 稳定等待 ${timing.inputDelay}ms`;
}

function describeInputDelaySetting(value) {
  if (value <= 30) {
    return {
      badge: "偏快，先看稳定",
      tip: "如果拐弯会歪、连续动作吃不稳或越跑越偏，先加 1 到 3ms 再测。",
    };
  }

  if (value <= 55) {
    return {
      badge: "常用区间",
      tip: "这段通常比较平衡，适合先跑“快速检查”，确认稳了再继续提速。",
    };
  }

  return {
    badge: "偏稳，会更慢",
    tip: "如果已经很稳但觉得太慢，可以每次只减 1 到 2ms，然后重新复测。",
  };
}

function describeButtonPressSetting(value) {
  if (value <= 45) {
    return {
      badge: "偏轻，先看漏点",
      tip: "如果 A 偶尔没画出来、少点或漏步，先加 1 到 3ms 再测。",
    };
  }

  if (value <= 75) {
    return {
      badge: "常用区间",
      tip: "这段通常比较省心，适合在方向稳定之后，再用它微调落笔手感。",
    };
  }

  return {
    badge: "偏稳，会更慢",
    tip: "如果已经不漏点，只是想更快，可以慢慢往下减，避免一下子减太多。",
  };
}

function getTimingBenchmarkActionCount(mode) {
  if (mode.pattern === "dot-matrix") {
    const rowCount = Math.max(0, Math.round(mode.rowCount ?? 0));
    const columnCount = Math.max(0, Math.round(mode.columnCount ?? 0));
    const centeringMoves =
      mode.centerAroundCurrent === true && columnCount > 1
        ? Math.floor((columnCount - 1) / 2)
        : 0;

    if (rowCount === 0 || columnCount === 0) {
      return 0;
    }

    return centeringMoves + 2 * rowCount * columnCount - 1;
  }

  const spiralDepth = Math.max(0, Math.round(mode.spiralDepth ?? 0));
  return spiralDepth === 0 ? 0 : 1 + 2 * spiralDepth * (spiralDepth + 1);
}

function formatApproxDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "约 0 秒";
  }

  if (ms < 10_000) {
    return `约 ${(ms / 1000).toFixed(1)} 秒`;
  }

  if (ms < 60_000) {
    return `约 ${Math.round(ms / 1000)} 秒`;
  }

  return `约 ${(ms / 60_000).toFixed(1)} 分钟`;
}

function formatTimingBenchmarkSummary(mode, timing) {
  const actionCount = getTimingBenchmarkActionCount(mode);
  const totalMs = actionCount * (timing.buttonPressDuration + timing.inputDelay);
  return `${formatApproxDuration(totalMs)} · ${actionCount} 动作`;
}

function formatRecenterStats(pathStats) {
  const recenterCount = Number(pathStats?.recenterCount ?? 0);
  const recenterSavedMs = Number(pathStats?.recenterSavedMs ?? 0);
  const recenterThresholdSteps = Number(pathStats?.recenterThresholdSteps ?? 0);

  if (recenterCount <= 0) {
    return recenterThresholdSteps > 0
      ? `回中 0 次 · 阈值 ${recenterThresholdSteps} 格`
      : "回中 0 次";
  }

  return `回中 ${recenterCount} 次 · 省 ${formatApproxDuration(recenterSavedMs)} · 阈值 ${recenterThresholdSteps} 格`;
}

function buildSharedTimingConfigCommand() {
  return `CFG INPUT ${state.sharedTiming.buttonPressDuration} ${state.sharedTiming.inputDelay} ${state.sharedTiming.homeDuration}`;
}

function syncSharedTimingIntoStudioProfile() {
  state.studio.profile = {
    ...state.studio.profile,
    inputDelay: state.sharedTiming.inputDelay,
    buttonPressDuration: state.sharedTiming.buttonPressDuration,
    homeDuration: state.sharedTiming.homeDuration,
  };
}

function persistSharedTiming() {
  try {
    window.localStorage.setItem(SHARED_TIMING_STORAGE_KEY, JSON.stringify(state.sharedTiming));
  } catch {
    // Ignore storage failures and keep the current in-memory timing.
  }
}

function applySharedTiming(nextTiming, { persist = true } = {}) {
  state.sharedTiming = {
    inputDelay: normalizeTimingValue(
      nextTiming?.inputDelay,
      DEFAULT_SHARED_TIMING.inputDelay,
      SHARED_TIMING_LIMITS.inputDelay,
    ),
    buttonPressDuration: normalizeTimingValue(
      nextTiming?.buttonPressDuration,
      DEFAULT_SHARED_TIMING.buttonPressDuration,
      SHARED_TIMING_LIMITS.buttonPressDuration,
    ),
    homeDuration: DEFAULT_SHARED_TIMING.homeDuration,
  };
  syncSharedTimingIntoStudioProfile();

  if (persist) {
    persistSharedTiming();
  }
}

function loadSharedTiming() {
  try {
    const rawValue = window.localStorage.getItem(SHARED_TIMING_STORAGE_KEY);

    if (!rawValue) {
      applySharedTiming(DEFAULT_SHARED_TIMING, { persist: false });
      return;
    }

    const parsed = JSON.parse(rawValue);
    applySharedTiming(parsed, { persist: false });
  } catch {
    applySharedTiming(DEFAULT_SHARED_TIMING, { persist: false });
  }
}

function updateSharedTiming(nextTiming) {
  const previousInputDelay = state.sharedTiming.inputDelay;
  const previousButtonPressDuration = state.sharedTiming.buttonPressDuration;
  applySharedTiming(
    {
      inputDelay: nextTiming.inputDelay ?? state.sharedTiming.inputDelay,
      buttonPressDuration: nextTiming.buttonPressDuration ?? state.sharedTiming.buttonPressDuration,
    },
    { persist: true },
  );
  const changed =
    previousInputDelay !== state.sharedTiming.inputDelay ||
    previousButtonPressDuration !== state.sharedTiming.buttonPressDuration;

  syncStudioUi();
  syncControllerUi();
  syncTimingLabUi();

  if (changed) {
    scheduleStudioPreviewRefresh();
  }
}

function setSharedInputDelay(value) {
  updateSharedTiming({ inputDelay: value });
}

function setSharedButtonPressDuration(value) {
  updateSharedTiming({ buttonPressDuration: value });
}

function resetSharedTiming() {
  updateSharedTiming(DEFAULT_SHARED_TIMING);
}

function setStudioImageScalePercent(value) {
  const nextValue = normalizeStudioNumericValue(
    value,
    state.studio.imageScalePercent,
    STUDIO_IMAGE_SCALE_LIMITS,
  );
  const changed = nextValue !== state.studio.imageScalePercent;
  state.studio.imageScalePercent = nextValue;
  syncStudioUi();

  if (changed) {
    scheduleStudioPreviewRefresh();
  }
}

function setStudioImageOffsetXPercent(value) {
  const nextValue = normalizeStudioNumericValue(
    value,
    state.studio.imageOffsetXPercent,
    STUDIO_IMAGE_OFFSET_LIMITS,
  );
  const changed = nextValue !== state.studio.imageOffsetXPercent;
  state.studio.imageOffsetXPercent = nextValue;
  syncStudioUi();

  if (changed) {
    scheduleStudioPreviewRefresh();
  }
}

function setStudioImageOffsetYPercent(value) {
  const nextValue = normalizeStudioNumericValue(
    value,
    state.studio.imageOffsetYPercent,
    STUDIO_IMAGE_OFFSET_LIMITS,
  );
  const changed = nextValue !== state.studio.imageOffsetYPercent;
  state.studio.imageOffsetYPercent = nextValue;
  syncStudioUi();

  if (changed) {
    scheduleStudioPreviewRefresh();
  }
}

function formatOffsetLabel(value) {
  if (value === 0) {
    return "居中";
  }

  return `${value > 0 ? "+" : ""}${value}%`;
}

function describeImagePosition(offsetXPercent, offsetYPercent, includeTrailingPunctuation = true) {
  if (offsetXPercent === 0 && offsetYPercent === 0) {
    return includeTrailingPunctuation ? "当前位置居中。" : "位置居中";
  }

  const summary = `当前位置为横向 ${formatOffsetLabel(offsetXPercent)}、纵向 ${formatOffsetLabel(offsetYPercent)}`;
  return includeTrailingPunctuation ? `${summary}。` : summary;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("读取预览图失败"));
    image.src = dataUrl;
  });
}

async function init() {
  initializePanelLayoutSplitters();
  const initialPageName = normalizePageName(window.location.hash.slice(1));
  switchPage(initialPageName, {
    updateHash: window.location.hash.length > 0,
    scrollToPage: window.location.hash.length > 0,
  });
  loadSharedTiming();
  state.studio.canvasSize = Number(els.sizeSelect.value || state.studio.canvasSize);
  state.studio.brushSize = Number(els.brushSizeSelect.value || state.studio.brushSize);
  state.timingLab.quickStep = Number(els.timingStepSelect.value || state.timingLab.quickStep);
  state.studio.imageScalePercent = normalizeStudioNumericValue(
    els.scaleInput.value || els.scaleRange.value,
    state.studio.imageScalePercent,
    STUDIO_IMAGE_SCALE_LIMITS,
  );
  state.studio.imageOffsetXPercent = normalizeStudioNumericValue(
    els.offsetXInput.value || els.offsetXRange.value,
    state.studio.imageOffsetXPercent,
    STUDIO_IMAGE_OFFSET_LIMITS,
  );
  state.studio.imageOffsetYPercent = normalizeStudioNumericValue(
    els.offsetYInput.value || els.offsetYRange.value,
    state.studio.imageOffsetYPercent,
    STUDIO_IMAGE_OFFSET_LIMITS,
  );
  syncStudioColorCountOptions();
  await Promise.all([
    refreshPorts(),
    loadDrawingTemplates(),
    loadFirmwareInfo(),
    loadWindowsSerialDriversInfo(),
    loadOfficialPalette(),
    loadSerialSessionStatus(),
    pollStudioExecutionStatus(),
    refreshRecoverySessions(),
  ]);
  renderPortSelects();
  syncStudioUi();
  syncFirmwareUi();
  syncControllerUi();
  syncTimingLabUi();
  renderControllerStatus();
  connectAppEventStream();

  if (state.serialSession.connected && state.selectedPortPath) {
    void requestControllerStatus();
  }
}

window.FriendMakerI18n?.onLanguageChanged?.(() => refreshLogsForLanguage());

async function startApp() {
  try {
    await window.FriendMakerI18n?.ready;
  } catch (error) {
    console.warn("Friend Maker i18n failed to initialize; continuing with source language.", error);
  }

  await init();
}

void startApp();
