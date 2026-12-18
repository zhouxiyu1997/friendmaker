#include "classic_bt_controller_transport.h"

#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "config.h"

#if defined(SWITCH_AUTO_DRAW_USE_CLASSIC_BT)

#include "esp_bt.h"
#include "esp_bt_device.h"
#include "esp_bt_main.h"
#include "esp_err.h"
#include "esp_gap_bt_api.h"
#include "esp_hidd_api.h"
#include "esp_mac.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "nvs.h"
#include "nvs_flash.h"

// ABI-verified Bluedroid Device ID SDP record (ESP-IDF 4.4.7 stack/sdp_api.h, SDP_MAX_ATTR_LEN=400).
// Weak declaration guarantees clean compilation even if an alternate IDF build omits the symbol.
extern "C" {
struct BtaDiRecordLayout {
  uint16_t vendor;
  uint16_t vendor_id_source;
  uint16_t product;
  uint16_t version;
  bool primary_record;
  char client_executable_url[400];
  char service_description[400];
  char documentation_url[400];
};
uint8_t BTA_DmSetLocalDiRecord(BtaDiRecordLayout *p_device_info, uint32_t *p_handle)
    __attribute__((weak));
}

namespace {

constexpr uint8_t kControllerTypeProCon = 0x03;
constexpr uint16_t kNintendoVid = 0x057E;
constexpr uint16_t kSwitchProConPid = 0x2009;
constexpr uint16_t kSwitchProConVersion = 0x0100;
constexpr uint16_t kDiVendorSourceUsbIf = 0x0002;
constexpr uint8_t kHidErrCongested = 8;
constexpr uint32_t kGapQosTPollSlots = 16;  // 16 * 0.625ms = 10.0ms

constexpr uint32_t kNotifySendEvt = 1u << 0;
constexpr uint32_t kNotifySubcmd = 1u << 1;
constexpr uint32_t kNotifyDirty = 1u << 2;
constexpr uint32_t kNotifyStop = 1u << 3;

constexpr uint8_t kMaxAutoReconnectAttempts = 4;
constexpr uint32_t kAutoReconnectBackoffMs[kMaxAutoReconnectAttempts] = {500, 1000, 2000, 4000};
constexpr uint32_t kReportModeFallbackMs = 1200;

constexpr BtProfileMode kDefaultCompileProfile =
#if defined(SWITCH_2)
    BtProfileMode::Switch2;
#elif defined(SWITCH_LITE)
    BtProfileMode::Lite;
#else
    BtProfileMode::Standard;
#endif

// Nintendo Switch Pro Controller HID report descriptor (0x21/0x30/0x31/0x32/0x33/0x3F + 0x01/0x10/0x11/0x12).
uint8_t kHidDescriptor[] = {
    0x05, 0x01, 0x09, 0x05, 0xa1, 0x01, 0x06, 0x01, 0xff, 0x85, 0x21, 0x09,
    0x21, 0x75, 0x08, 0x95, 0x30, 0x81, 0x02, 0x85, 0x30, 0x09, 0x30, 0x75,
    0x08, 0x95, 0x30, 0x81, 0x02, 0x85, 0x31, 0x09, 0x31, 0x75, 0x08, 0x96,
    0x69, 0x01, 0x81, 0x02, 0x85, 0x32, 0x09, 0x32, 0x75, 0x08, 0x96, 0x69,
    0x01, 0x81, 0x02, 0x85, 0x33, 0x09, 0x33, 0x75, 0x08, 0x96, 0x69, 0x01,
    0x81, 0x02, 0x85, 0x3f, 0x05, 0x09, 0x19, 0x01, 0x29, 0x10, 0x15, 0x00,
    0x25, 0x01, 0x75, 0x01, 0x95, 0x10, 0x81, 0x02, 0x05, 0x01, 0x09, 0x39,
    0x15, 0x00, 0x25, 0x07, 0x75, 0x04, 0x95, 0x01, 0x81, 0x42, 0x05, 0x09,
    0x75, 0x04, 0x95, 0x01, 0x81, 0x01, 0x05, 0x01, 0x09, 0x30, 0x09, 0x31,
    0x09, 0x33, 0x09, 0x34, 0x16, 0x00, 0x00, 0x27, 0xff, 0xff, 0x00, 0x00,
    0x75, 0x10, 0x95, 0x04, 0x81, 0x02, 0x06, 0x01, 0xff, 0x85, 0x01, 0x09,
    0x01, 0x75, 0x08, 0x95, 0x30, 0x91, 0x02, 0x85, 0x10, 0x09, 0x10, 0x75,
    0x08, 0x95, 0x30, 0x91, 0x02, 0x85, 0x11, 0x09, 0x11, 0x75, 0x08, 0x95,
    0x30, 0x91, 0x02, 0x85, 0x12, 0x09, 0x12, 0x75, 0x08, 0x95, 0x30, 0x91,
    0x02, 0xc0};

esp_hidd_app_param_t makeHidAppParam() {
  esp_hidd_app_param_t app = {};
  app.name = const_cast<char *>("Wireless Gamepad");
  app.description = const_cast<char *>("Gamepad");
  app.provider = const_cast<char *>("Nintendo");
  app.subclass = 0x08;
  app.desc_list = kHidDescriptor;
  app.desc_list_len = sizeof(kHidDescriptor);
  return app;
}

esp_hidd_app_param_t kHidAppParam = makeHidAppParam();
esp_hidd_qos_param_t kHidQos = {};

esp_bt_cod_t makeDeviceClass() {
  esp_bt_cod_t cod = {};
  cod.minor = 2;    // Gamepad (0x08)
  cod.major = 5;    // Peripheral (0x0500)
  cod.service = 1;  // Limited Discoverable (0x002000) -> 0x002508
  return cod;
}

esp_bt_cod_t kDeviceClass = makeDeviceClass();

// Static DI record avoids allocating 1210 bytes on BTC_TASK stack.
BtaDiRecordLayout kNintendoDiRecord = {};

const char *boolName(bool value) { return value ? "true" : "false"; }

bool isIgnorableBluetoothError(esp_err_t err) {
  return err == ESP_OK || err == ESP_ERR_INVALID_STATE;
}

void formatMacBuf(const uint8_t address[6], char out[18]) {
  std::snprintf(
      out,
      18,
      "%02X:%02X:%02X:%02X:%02X:%02X",
      address[0],
      address[1],
      address[2],
      address[3],
      address[4],
      address[5]);
}

bool deriveDeterministicBaseMac(uint8_t baseMac[6]) {
  uint8_t factoryMac[6] = {};
  const esp_err_t err = esp_efuse_mac_get_default(factoryMac);
  if (err != ESP_OK) {
    return false;
  }

  // Nintendo-like OUI + per-chip eFuse suffix so identity persists across reflashes.
  baseMac[0] = 0xD4;
  baseMac[1] = 0xF0;
  baseMac[2] = 0x57;
  baseMac[3] = factoryMac[3];
  baseMac[4] = factoryMac[4];
  baseMac[5] = factoryMac[5];
  return true;
}

// Virtual Pro Controller SPI Flash tables (exact Nintendo Switch calibration format).
constexpr uint8_t kSpiImuCal6020[24] = {
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00,  // Accel origin
    0x00, 0x40, 0x00, 0x40, 0x00, 0x40,  // Accel sensitivity (1.0x)
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00,  // Gyro origin
    0x3B, 0x34, 0x3B, 0x34, 0x3B, 0x34,  // Gyro sensitivity
};

constexpr uint8_t kSpiStickCal603D[18] = {
    // Left stick (max above center, center, min below center) = 0x700, 0x800, 0x700
    0x00, 0x07, 0x70, 0x00, 0x08, 0x80, 0x00, 0x07, 0x70,
    // Right stick (center, min below center, max above center) = 0x800, 0x700, 0x700
    0x00, 0x08, 0x80, 0x00, 0x07, 0x70, 0x00, 0x07, 0x70,
};

constexpr uint8_t kSpiColors6050[12] = {
    0x32, 0x32, 0x32,  // Body charcoal
    0xFF, 0xFF, 0xFF,  // Buttons white
    0x46, 0x46, 0x46,  // Left grip
    0x46, 0x46, 0x46,  // Right grip
};

// Authentic Pro Controller factory sensor & stick deadzone/range ratio parameters.
constexpr uint8_t kSpiSensorStickParams6080[24] = {
    0x50, 0xFD, 0x00, 0x00, 0xC6, 0x0F,
    0x0F, 0x30, 0x61, 0xAE, 0x90, 0xD9, 0xD4, 0x14, 0x54, 0x41,
    0x15, 0x54, 0xC7, 0x79, 0x9C, 0x33, 0x36, 0x63,
};

constexpr uint8_t kSpiStickParams6098[18] = {
    0x0F, 0x30, 0x61, 0xAE, 0x90, 0xD9, 0xD4, 0x14, 0x54, 0x41,
    0x15, 0x54, 0xC7, 0x79, 0x9C, 0x33, 0x36, 0x63,
};

uint8_t readVirtualSpiByte(uint32_t addr) {
  if (addr == 0x6012u) {
    return kControllerTypeProCon;
  }
  if (addr == 0x601Bu) {
    return 0x01;  // Use SPI body/button colors
  }
  if (addr >= 0x6020u && addr < 0x6020u + sizeof(kSpiImuCal6020)) {
    return kSpiImuCal6020[addr - 0x6020u];
  }
  if (addr >= 0x603Du && addr < 0x603Du + sizeof(kSpiStickCal603D)) {
    return kSpiStickCal603D[addr - 0x603Du];
  }
  if (addr >= 0x6050u && addr < 0x6050u + sizeof(kSpiColors6050)) {
    return kSpiColors6050[addr - 0x6050u];
  }
  if (addr >= 0x6080u && addr < 0x6080u + sizeof(kSpiSensorStickParams6080)) {
    return kSpiSensorStickParams6080[addr - 0x6080u];
  }
  if (addr >= 0x6098u && addr < 0x6098u + sizeof(kSpiStickParams6098)) {
    return kSpiStickParams6098[addr - 0x6098u];
  }
  // 0x6000..0x600F (no serial), 0x8010..0x803F (no user cal -> use factory), and all others: 0xFF.
  return 0xFF;
}

inline void encodeStick12(uint16_t x12, uint16_t y12, uint8_t out[3]) {
  out[0] = static_cast<uint8_t>(x12 & 0xFFu);
  out[1] = static_cast<uint8_t>(((x12 >> 8) & 0x0Fu) | ((y12 & 0x0Fu) << 4));
  out[2] = static_cast<uint8_t>((y12 >> 4) & 0xFFu);
}

inline uint16_t axisToStick12(int8_t v, bool invertY) {
  if (v == 0) {
    return 0x800u;
  }
  const bool positive = invertY ? (v < 0) : (v > 0);
  return positive ? 0xFF0u : 0x000u;
}

}  // namespace

ClassicBtControllerTransport *ClassicBtControllerTransport::instance_ = nullptr;

ClassicBtControllerTransport::ProfileParams ClassicBtControllerTransport::currentProfileParams() const {
  BtProfileMode effective = activeProfile_;
  if (effective == BtProfileMode::Auto) {
    effective = kDefaultCompileProfile;
  }

  switch (effective) {
    case BtProfileMode::Switch2:
      return {"switch2", 20, 600, 20, true, true};
    case BtProfileMode::Lite:
      return {"switch-lite", 16, 400, 16, true, false};
    case BtProfileMode::Standard:
    default:
      return {"switch", 16, 300, 16, true, false};
  }
}

void ClassicBtControllerTransport::enqueueAsyncLog(const char *fmt, ...) const {
  char line[kAsyncLogLineLen];
  va_list args;
  va_start(args, fmt);
  std::vsnprintf(line, sizeof(line), fmt, args);
  va_end(args);

  portENTER_CRITICAL(&logMux_);
  const uint8_t nextHead = static_cast<uint8_t>((asyncLogHead_ + 1u) % kAsyncLogSlots);
  if (nextHead == asyncLogTail_) {
    // Drop oldest entry rather than blocking BTC_TASK.
    asyncLogTail_ = static_cast<uint8_t>((asyncLogTail_ + 1u) % kAsyncLogSlots);
  }
  std::memcpy(asyncLogRing_[asyncLogHead_], line, sizeof(line));
  asyncLogHead_ = nextHead;
  portEXIT_CRITICAL(&logMux_);
}

void ClassicBtControllerTransport::serviceBackground(AsyncLogSink logSink, void *logCtx) {
  // 1. Safely persist newly paired Switch BD_ADDR to NVS from Core 1 (never inside BTC_TASK).
  if (peerDirtyForNvs_) {
    uint8_t peerCopy[6] = {};
    bool valid = false;
    portENTER_CRITICAL(&stateMux_);
    if (peerDirtyForNvs_ && hasPeerAddress_) {
      std::memcpy(peerCopy, lastPeerAddress_, sizeof(peerCopy));
      peerDirtyForNvs_ = false;
      valid = true;
    }
    portEXIT_CRITICAL(&stateMux_);
    if (valid) {
      persistPeerAddressToNvs(peerCopy);
    }
  }

  // 2. Drain non-blocking async BT logs onto Core 1 UART sink.
  if (logSink == nullptr) {
    return;
  }
  char line[kAsyncLogLineLen];
  for (size_t budget = 0; budget < 8; ++budget) {
    bool hasLine = false;
    portENTER_CRITICAL(&logMux_);
    if (asyncLogTail_ != asyncLogHead_) {
      std::memcpy(line, asyncLogRing_[asyncLogTail_], sizeof(line));
      asyncLogTail_ = static_cast<uint8_t>((asyncLogTail_ + 1u) % kAsyncLogSlots);
      hasLine = true;
    }
    portEXIT_CRITICAL(&logMux_);
    if (!hasLine) {
      break;
    }
    logSink(line, logCtx);
  }
}

void ClassicBtControllerTransport::setAbortCheck(AbortCheckFn fn, void *ctx) {
  abortCheck_ = fn;
  abortCtx_ = ctx;
}

bool ClassicBtControllerTransport::isAborted() const {
  return abortCheck_ != nullptr && abortCheck_(abortCtx_);
}

bool ClassicBtControllerTransport::setBtProfile(BtProfileMode mode) {
  activeProfile_ = mode;
  enqueueAsyncLog("INFO bt profile=%s", currentProfileParams().name);
  return true;
}

void ClassicBtControllerTransport::begin() {
  instance_ = this;
  activeProfile_ = kDefaultCompileProfile;

  if (subcmdReplyQueue_ == nullptr) {
    subcmdReplyQueue_ = xQueueCreate(kSubcmdQueueDepth, sizeof(SubcmdReplyItem));
  }
  if (enginePausedSem_ == nullptr) {
    enginePausedSem_ = xSemaphoreCreateBinary();
  }
  if (engineResumeSem_ == nullptr) {
    engineResumeSem_ = xSemaphoreCreateBinary();
  }
  if (resetMutex_ == nullptr) {
    resetMutex_ = xSemaphoreCreateMutex();
  }

  uint32_t unusedGen = 0;
  setTargetState(0, 0, 0, unusedGen);

  if (!initializeClassicBluetooth()) {
    enqueueAsyncLog("WARN bt begin failed step=%s err=%s", initStep_, initError_);
    return;
  }

  ensureHidEngineTask();
}

bool ClassicBtControllerTransport::initializeNvsAndBaseAddress() {
  esp_err_t err = nvs_flash_init();
  if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    nvs_flash_erase();
    err = nvs_flash_init();
  }
  if (err != ESP_OK) {
    enqueueAsyncLog("WARN nvs_init failed err=%s", esp_err_to_name(err));
    return false;
  }

  uint8_t baseMac[6] = {};
  const char *baseMacSource = "efuse-derived";
  bool shouldPersistDerivedMac = false;
  nvs_handle_t handle = 0;
  const esp_err_t openErr = nvs_open("storage", NVS_READWRITE, &handle);
  if (openErr == ESP_OK) {
    size_t size = sizeof(baseMac);
    err = nvs_get_blob(handle, "mac_addr", baseMac, &size);
    if (err == ESP_OK && size == sizeof(baseMac)) {
      baseMacSource = "nvs";
    } else {
      if (!deriveDeterministicBaseMac(baseMac)) {
        nvs_close(handle);
        return false;
      }
      shouldPersistDerivedMac = true;
    }

    if (shouldPersistDerivedMac) {
      if (nvs_set_blob(handle, "mac_addr", baseMac, sizeof(baseMac)) == ESP_OK) {
        nvs_commit(handle);
      }
    }
    nvs_close(handle);
  } else {
    if (!deriveDeterministicBaseMac(baseMac)) {
      return false;
    }
  }

  err = esp_base_mac_addr_set(baseMac);
  if (err != ESP_OK) {
    enqueueAsyncLog("WARN base_mac_set failed err=%s", esp_err_to_name(err));
    return false;
  }

  char macStr[18];
  formatMacBuf(baseMac, macStr);
  enqueueAsyncLog("INFO bt base_mac=%s source=%s", macStr, baseMacSource);

  if (!hasPeerAddress_) {
    loadPersistedPeerAddress();
  }
  return true;
}

bool ClassicBtControllerTransport::loadPersistedPeerAddress() {
  nvs_handle_t handle = 0;
  if (nvs_open("storage", NVS_READONLY, &handle) != ESP_OK) {
    return false;
  }
  uint8_t savedPeer[6] = {};
  size_t len = sizeof(savedPeer);
  const esp_err_t err = nvs_get_blob(handle, "peer_addr", savedPeer, &len);
  nvs_close(handle);
  if (err == ESP_OK && len == sizeof(savedPeer)) {
    portENTER_CRITICAL(&stateMux_);
    std::memcpy(lastPeerAddress_, savedPeer, sizeof(lastPeerAddress_));
    hasPeerAddress_ = true;
    hasReconnectablePeer_ = true;
    portEXIT_CRITICAL(&stateMux_);
    char macStr[18];
    formatMacBuf(savedPeer, macStr);
    enqueueAsyncLog("INFO bt loaded_peer=%s", macStr);
    return true;
  }
  return false;
}

bool ClassicBtControllerTransport::persistPeerAddressToNvs(const uint8_t peerAddress[6]) {
  nvs_handle_t handle = 0;
  esp_err_t err = nvs_open("storage", NVS_READWRITE, &handle);
  if (err != ESP_OK) {
    enqueueAsyncLog("WARN bt save_peer open failed err=%s", esp_err_to_name(err));
    return false;
  }
  err = nvs_set_blob(handle, "peer_addr", peerAddress, 6);
  if (err == ESP_OK) {
    err = nvs_commit(handle);
  }
  nvs_close(handle);
  if (err != ESP_OK) {
    enqueueAsyncLog("WARN bt save_peer commit failed err=%s", esp_err_to_name(err));
    return false;
  }
  char macStr[18];
  formatMacBuf(peerAddress, macStr);
  enqueueAsyncLog("INFO bt persisted_peer=%s", macStr);
  return true;
}

bool ClassicBtControllerTransport::startBtControllerYielding() {
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_ENABLED) {
    return true;
  }
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_IDLE) {
    // Release unused BLE controller memory cleanly before init.
    esp_bt_controller_mem_release(ESP_BT_MODE_BLE);
    esp_bt_controller_config_t cfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    const esp_err_t initErr = esp_bt_controller_init(&cfg);
    if (initErr != ESP_OK && initErr != ESP_ERR_INVALID_STATE) {
      initError_ = esp_err_to_name(initErr);
      return false;
    }
    const uint32_t startMs = millis();
    while (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_IDLE) {
      if (millis() - startMs > 2000) {
        initError_ = "bt_ctrl_init_timeout";
        return false;
      }
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_INITED) {
    const esp_err_t enErr = esp_bt_controller_enable(ESP_BT_MODE_CLASSIC_BT);
    if (enErr != ESP_OK && enErr != ESP_ERR_INVALID_STATE) {
      initError_ = esp_err_to_name(enErr);
      return false;
    }
  }
  return esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_ENABLED;
}

bool ClassicBtControllerTransport::stopBtControllerYielding() {
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_IDLE) {
    return true;
  }
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_ENABLED) {
    if (esp_bt_controller_disable() != ESP_OK) {
      return false;
    }
    const uint32_t startMs = millis();
    while (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_ENABLED) {
      if (millis() - startMs > 2000) {
        return false;
      }
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }
  if (esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_INITED) {
    if (esp_bt_controller_deinit() != ESP_OK) {
      return false;
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }
  return esp_bt_controller_get_status() == ESP_BT_CONTROLLER_STATUS_IDLE;
}

void ClassicBtControllerTransport::registerNintendoSdpDiRecord() {
  if (sdpDiRegistered_ || BTA_DmSetLocalDiRecord == nullptr) {
    return;
  }
  std::memset(&kNintendoDiRecord, 0, sizeof(kNintendoDiRecord));
  kNintendoDiRecord.vendor = kNintendoVid;
  kNintendoDiRecord.vendor_id_source = kDiVendorSourceUsbIf;
  kNintendoDiRecord.product = kSwitchProConPid;
  kNintendoDiRecord.version = kSwitchProConVersion;
  kNintendoDiRecord.primary_record = true;
  uint32_t handle = 0;
  const uint8_t status = BTA_DmSetLocalDiRecord(&kNintendoDiRecord, &handle);
  sdpDiRegistered_ = (status == 0);
  enqueueAsyncLog(
      "INFO bt sdp_di status=%u vid=0x%04X pid=0x%04X",
      static_cast<unsigned>(status),
      static_cast<unsigned>(kNintendoVid),
      static_cast<unsigned>(kSwitchProConPid));
}

bool ClassicBtControllerTransport::initializeClassicBluetooth() {
  shutdownInProgress_ = false;
  initStep_ = "nvs";
  initError_ = "none";
  if (!initializeNvsAndBaseAddress()) {
    return false;
  }

  initStep_ = "bt_ctrl_start";
  if (!startBtControllerYielding()) {
    enqueueAsyncLog("WARN bt controller start failed err=%s", initError_);
    return false;
  }
  stackStarted_ = true;

  initStep_ = "bluedroid_init";
  esp_err_t err = esp_bluedroid_init();
  if (!isIgnorableBluetoothError(err)) {
    initError_ = esp_err_to_name(err);
    enqueueAsyncLog("WARN bluedroid_init failed err=%s", initError_);
    return false;
  }

  initStep_ = "bluedroid_enable";
  err = esp_bluedroid_enable();
  if (!isIgnorableBluetoothError(err)) {
    initError_ = esp_err_to_name(err);
    enqueueAsyncLog("WARN bluedroid_enable failed err=%s", initError_);
    return false;
  }
  bluedroidReady_ = true;

  // Always disable BT controller hardware modem sleep across ALL Switch variants.
  const esp_err_t sleepErr = esp_bt_sleep_disable();
  if (!isIgnorableBluetoothError(sleepErr)) {
    enqueueAsyncLog("WARN bt sleep_disable failed err=%s", esp_err_to_name(sleepErr));
  }

  // Capture live BT MAC (baseMac + 2) for exact Subcommand 0x02 Device Info replies.
  const uint8_t *devAddr = esp_bt_dev_get_address();
  if (devAddr != nullptr) {
    std::memcpy(localBtMac_, devAddr, sizeof(localBtMac_));
    hasLocalBtMac_ = true;
  }

  initStep_ = "gap_register";
  err = esp_bt_gap_register_callback(
      reinterpret_cast<esp_bt_gap_cb_t>(&ClassicBtControllerTransport::onGapEvent));
  if (err != ESP_OK) {
    initError_ = esp_err_to_name(err);
    return false;
  }
  gapReady_ = true;

  initStep_ = "set_device_name";
  err = esp_bt_dev_set_device_name(BT_DEVICE_NAME);
  if (err != ESP_OK) {
    initError_ = esp_err_to_name(err);
    return false;
  }

  initStep_ = "hid_callback";
  err = esp_bt_hid_device_register_callback(
      reinterpret_cast<esp_hd_cb_t>(&ClassicBtControllerTransport::onHidEvent));
  if (err != ESP_OK) {
    initError_ = esp_err_to_name(err);
    return false;
  }

  initStep_ = "hid_init";
  err = esp_bt_hid_device_init();
  if (err != ESP_OK) {
    initError_ = esp_err_to_name(err);
    return false;
  }

  initStep_ = "hid_init_requested";
  initError_ = "ESP_OK";

#if (CONFIG_BT_SSP_ENABLED == true)
  esp_bt_sp_param_t paramType = ESP_BT_SP_IOCAP_MODE;
  esp_bt_io_cap_t ioCap = ESP_BT_IO_CAP_NONE;
  esp_bt_gap_set_security_param(paramType, &ioCap, sizeof(ioCap));
#endif

  esp_bt_pin_type_t pinType = ESP_BT_PIN_TYPE_VARIABLE;
  esp_bt_pin_code_t pinCode = {};
  esp_bt_gap_set_pin(pinType, 0, pinCode);

  enqueueAsyncLog(
      "INFO bt init requested name=\"%s\" profile=%s",
      BT_DEVICE_NAME,
      currentProfileParams().name);
  return true;
}

void ClassicBtControllerTransport::clearConnectionState(bool preservePeer) {
  discoverable_ = false;
  connected_ = false;
  authComplete_ = false;
  handshakeSeen_ = false;
  reportModeReady_ = false;
  pairingComplete_ = false;
  paired_ = false;
  hostRequestedSleep_ = false;
  hidReady_ = false;
  appRegistered_ = false;
  gapReady_ = false;
  bluedroidReady_ = false;
  stackStarted_ = false;
  sdpDiRegistered_ = false;
  inputReportMode_ = 0x3F;
  timer_ = 0;
  inFlightReportId_ = 0;
  reportCongested_ = false;
  consecutiveSendReportFailures_ = 0;
  initStep_ = "idle";
  initError_ = "none";
  cancelAutoReconnect();

  if (subcmdReplyQueue_ != nullptr) {
    xQueueReset(subcmdReplyQueue_);
  }

  if (!preservePeer) {
    portENTER_CRITICAL(&stateMux_);
    hasPeerAddress_ = false;
    hasReconnectablePeer_ = false;
    reconnectLastPeerOnRegister_ = false;
    peerDirtyForNvs_ = false;
    std::memset(lastPeerAddress_, 0, sizeof(lastPeerAddress_));
    portEXIT_CRITICAL(&stateMux_);
  }
}

bool ClassicBtControllerTransport::shutdownClassicBluetooth(bool unplugVirtualCable) {
  shutdownInProgress_ = true;
  initStep_ = "shutdown";
  initError_ = "none";
  cancelAutoReconnect();

  // Park the single-owner Core 0 HID engine BEFORE touching Bluedroid handles (zero UAF!).
  pauseHidEngine();

  esp_bt_gap_set_scan_mode(ESP_BT_NON_CONNECTABLE, ESP_BT_NON_DISCOVERABLE);

  if (unplugVirtualCable) {
    // Only wipe virtual cable & bond when caller explicitly clears stored peer!
    esp_bt_hid_device_virtual_cable_unplug();
    vTaskDelay(pdMS_TO_TICKS(150));
  }

  esp_bt_hid_device_disconnect();
  vTaskDelay(pdMS_TO_TICKS(150));

  esp_bt_hid_device_unregister_app();
  vTaskDelay(pdMS_TO_TICKS(120));

  esp_bt_hid_device_deinit();
  vTaskDelay(pdMS_TO_TICKS(120));

  esp_bluedroid_disable();
  esp_bluedroid_deinit();
  stopBtControllerYielding();

  clearConnectionState(!unplugVirtualCable);
  uint32_t unusedGen = 0;
  setTargetState(0, 0, 0, unusedGen);
  vTaskDelay(pdMS_TO_TICKS(150));
  shutdownInProgress_ = false;
  return true;
}

void ClassicBtControllerTransport::setTargetState(
    uint32_t buttonsMask, int8_t stickX, int8_t stickY, uint32_t &genOut) {
  portENTER_CRITICAL(&stateMux_);
  targetButtonsMask_ = buttonsMask;
  targetStickX_ = stickX;
  targetStickY_ = stickY;
  stateGeneration_ += 1u;
  genOut = stateGeneration_;
  portEXIT_CRITICAL(&stateMux_);

  if (hidEngineTaskHandle_ != nullptr) {
    xTaskNotify(hidEngineTaskHandle_, kNotifyDirty, eSetBits);
  }
}

void ClassicBtControllerTransport::buildReport30(
    uint32_t buttonsMask, int8_t stickX, int8_t stickY, uint8_t out[48]) const {
  std::memset(out, 0, 48);
  out[0] = timer_;
  out[1] = 0x80;  // Pro Controller, full battery, Bluetooth

  uint8_t right = 0;
  uint8_t shared = 0;
  uint8_t left = 0;

  if (buttonsMask & controllerButtonMask(ControllerButton::Y)) right |= 1u << 0;
  if (buttonsMask & controllerButtonMask(ControllerButton::X)) right |= 1u << 1;
  if (buttonsMask & controllerButtonMask(ControllerButton::B)) right |= 1u << 2;
  if (buttonsMask & controllerButtonMask(ControllerButton::A)) right |= 1u << 3;
  if (buttonsMask & controllerButtonMask(ControllerButton::R)) right |= 1u << 6;
  if (buttonsMask & controllerButtonMask(ControllerButton::ZR)) right |= 1u << 7;

  if (buttonsMask & controllerButtonMask(ControllerButton::DpadDown)) left |= 1u << 0;
  if (buttonsMask & controllerButtonMask(ControllerButton::DpadUp)) left |= 1u << 1;
  if (buttonsMask & controllerButtonMask(ControllerButton::DpadRight)) left |= 1u << 2;
  if (buttonsMask & controllerButtonMask(ControllerButton::DpadLeft)) left |= 1u << 3;
  if (buttonsMask & controllerButtonMask(ControllerButton::L)) left |= 1u << 6;
  if (buttonsMask & controllerButtonMask(ControllerButton::ZL)) left |= 1u << 7;

  if (buttonsMask & controllerButtonMask(ControllerButton::Minus)) shared |= 1u << 0;
  if (buttonsMask & controllerButtonMask(ControllerButton::Plus)) shared |= 1u << 1;
  if (buttonsMask & controllerButtonMask(ControllerButton::RStick)) shared |= 1u << 2;
  if (buttonsMask & controllerButtonMask(ControllerButton::LStick)) shared |= 1u << 3;
  if (buttonsMask & controllerButtonMask(ControllerButton::Home)) shared |= 1u << 4;
  if (buttonsMask & controllerButtonMask(ControllerButton::Capture)) shared |= 1u << 5;

  out[2] = right;
  out[3] = shared;
  out[4] = left;

  const uint16_t lx12 = axisToStick12(stickX, false);
  const uint16_t ly12 = axisToStick12(stickY, true);
  encodeStick12(lx12, ly12, out + 5);
  encodeStick12(0x800u, 0x800u, out + 8);
  out[11] = 0x00;  // Vibrator input report
}

void ClassicBtControllerTransport::logInputReportIfEnabled(
    const char *command, const char *phase, uint32_t mask, int8_t sx, int8_t sy) const {
  if (!verboseInputLogging_ || quietLogging_) {
    return;
  }
  uint8_t tmp[48];
  buildReport30(mask, sx, sy, tmp);
  enqueueAsyncLog(
      "INFO input_report command=%s phase=%s buttonsRight=0x%02X buttonsShared=0x%02X "
      "buttonsLeft=0x%02X leftStickX=%d leftStickY=%d",
      command,
      phase,
      tmp[2],
      tmp[3],
      tmp[4],
      static_cast<int>(sx),
      static_cast<int>(sy));
}

void ClassicBtControllerTransport::ensureHidEngineTask() {
  if (hidEngineTaskHandle_ != nullptr) {
    return;
  }
  xTaskCreatePinnedToCore(
      &ClassicBtControllerTransport::hidEngineTrampoline,
      "switch_hid_eng",
      4096,
      this,
      5,
      &hidEngineTaskHandle_,
      0);
}

void ClassicBtControllerTransport::pauseHidEngine() {
  if (hidEngineTaskHandle_ == nullptr || enginePausedSem_ == nullptr) {
    return;
  }
  xSemaphoreTake(enginePausedSem_, 0);
  enginePauseRequested_ = true;
  xTaskNotify(hidEngineTaskHandle_, kNotifyStop, eSetBits);
  xSemaphoreTake(enginePausedSem_, pdMS_TO_TICKS(1000));
}

void ClassicBtControllerTransport::resumeHidEngine() {
  if (hidEngineTaskHandle_ == nullptr || engineResumeSem_ == nullptr) {
    return;
  }
  enginePauseRequested_ = false;
  xSemaphoreGive(engineResumeSem_);
}

void ClassicBtControllerTransport::hidEngineTrampoline(void *param) {
  static_cast<ClassicBtControllerTransport *>(param)->hidEngineLoop();
}

bool ClassicBtControllerTransport::sendReportAndAwaitConfirm(
    uint8_t reportId,
    const uint8_t *payload,
    size_t length,
    uint16_t retryBudgetMs,
    bool logFailure) {
  const uint32_t retryStartMs = millis();
  const ProfileParams prof = currentProfileParams();

  while (true) {
    if (enginePauseRequested_ || !isHidReportChannelOpen()) {
      return false;
    }

    // Clear any stale SEND_EVT bit before starting a new 1-in-flight L2CAP transfer.
    xTaskNotifyWait(0, kNotifySendEvt, nullptr, 0);
    inFlightReportId_ = reportId;
    lastSendEvtStatus_ = -1;
    lastSendEvtReason_ = 0;

    const esp_err_t err = esp_bt_hid_device_send_report(
        ESP_HIDD_REPORT_TYPE_INTRDATA,
        reportId,
        static_cast<uint16_t>(length),
        const_cast<uint8_t *>(payload));
    if (err != ESP_OK) {
      inFlightReportId_ = 0;
      sendReportFailureCount_ += 1;
      if (consecutiveSendReportFailures_ < UINT8_MAX) {
        consecutiveSendReportFailures_ += 1;
      }
      if (logFailure) {
        enqueueAsyncLog("WARN bt send_report api err=%s id=0x%02X", esp_err_to_name(err), reportId);
      }
      return false;
    }

    // Wait via FreeRTOS notification (zero spin-loop!).
    // Clear all bits on exit and re-post deferred non-send bits once finished so
    // pending DIRTY/SUBCMD/STOP bits never cause a hot loop while awaiting SEND_EVT.
    uint32_t deferredBits = 0;
    uint32_t notifyBits = 0;
    const uint32_t waitStartMs = millis();
    bool gotSendEvt = false;
    while (!gotSendEvt) {
      if (enginePauseRequested_ || !isHidReportChannelOpen()) {
        inFlightReportId_ = 0;
        if (deferredBits != 0) {
          xTaskNotify(hidEngineTaskHandle_, deferredBits, eSetBits);
        }
        return false;
      }
      const uint32_t elapsed = millis() - waitStartMs;
      if (elapsed >= HID_SEND_REPORT_TIMEOUT_MS) {
        break;
      }
      const uint32_t slice = HID_SEND_REPORT_TIMEOUT_MS - elapsed;
      const uint32_t waitMs = slice < 25 ? slice : 25;
      if (xTaskNotifyWait(0, 0xFFFFFFFFu, &notifyBits, pdMS_TO_TICKS(waitMs)) == pdTRUE) {
        if ((notifyBits & kNotifySendEvt) != 0) {
          gotSendEvt = true;
        }
        deferredBits |= (notifyBits & ~kNotifySendEvt);
      }
    }
    inFlightReportId_ = 0;
    if (deferredBits != 0) {
      xTaskNotify(hidEngineTaskHandle_, deferredBits, eSetBits);
    }

    if (!gotSendEvt) {
      sendReportFailureCount_ += 1;
      if (logFailure) {
        enqueueAsyncLog("WARN bt send_report timeout id=0x%02X", reportId);
      }
      return false;
    }

    if (lastSendEvtStatus_ == ESP_HIDD_SUCCESS) {
      reportCongested_ = false;
      consecutiveSendReportFailures_ = 0;
      return true;
    }

    // Retry cleanly on transient L2CAP interrupt channel congestion (HID_ERR_CONGESTED = 8).
    const bool congested = (lastSendEvtReason_ == kHidErrCongested);
    reportCongested_ = congested;
    if (congested && isHidReportChannelOpen() &&
        (millis() - retryStartMs) < retryBudgetMs) {
      vTaskDelay(pdMS_TO_TICKS(prof.congestionRetryDelayMs));
      continue;
    }

    if (logFailure && !congested) {
      enqueueAsyncLog(
          "WARN bt send_report rejected status=%d reason=%u id=0x%02X",
          lastSendEvtStatus_,
          lastSendEvtReason_,
          reportId);
    }
    return false;
  }
}

void ClassicBtControllerTransport::hidEngineLoop() {
  hidHzWindowStartMs_ = millis();
  hidHzWindowCount_ = 0;
  uint32_t nextReportDueMs = millis();

  while (true) {
    if (enginePauseRequested_) {
      xSemaphoreGive(enginePausedSem_);
      xSemaphoreTake(engineResumeSem_, portMAX_DELAY);
      nextReportDueMs = millis();
      continue;
    }

    const uint32_t nowMs = millis();
    if (nowMs - hidHzWindowStartMs_ >= 1000u) {
      measuredHidHz_ = hidHzWindowCount_;
      hidHzWindowCount_ = 0;
      hidHzWindowStartMs_ = nowMs;
    }

    if (!isHidReportChannelOpen()) {
      measuredHidHz_ = 0;
      // Wake any Core 1 waiter immediately if link dropped mid-command.
      portENTER_CRITICAL(&stateMux_);
      if (commitWaiterTask_ != nullptr && stateGeneration_ != committedGeneration_) {
        failedGeneration_ = stateGeneration_;
        TaskHandle_t waiter = commitWaiterTask_;
        commitWaiterTask_ = nullptr;
        portEXIT_CRITICAL(&stateMux_);
        xTaskNotifyGive(waiter);
      } else {
        portEXIT_CRITICAL(&stateMux_);
      }

      // Exponential-backoff auto-reconnect when disconnected unexpectedly.
      if (appRegistered_ && hidReady_ && autoReconnectNextMs_ != 0 &&
          static_cast<int32_t>(nowMs - autoReconnectNextMs_) >= 0) {
        uint8_t peerCopy[6] = {};
        bool canReconnect = false;
        portENTER_CRITICAL(&stateMux_);
        if (hasPeerAddress_ && hasReconnectablePeer_ && !hostRequestedSleep_) {
          std::memcpy(peerCopy, lastPeerAddress_, 6);
          canReconnect = true;
        }
        portEXIT_CRITICAL(&stateMux_);

        if (canReconnect && autoReconnectAttempts_ < kMaxAutoReconnectAttempts) {
          const uint8_t attempt = autoReconnectAttempts_++;
          attemptVirtualCablePlug(peerCopy, "auto-reconnect");
          if (autoReconnectAttempts_ < kMaxAutoReconnectAttempts) {
            autoReconnectNextMs_ = millis() + kAutoReconnectBackoffMs[attempt];
          } else {
            autoReconnectNextMs_ = 0;
          }
        } else {
          autoReconnectNextMs_ = 0;
        }
      }

      uint32_t bits = 0;
      xTaskNotifyWait(0, 0xFFFFFFFFu, &bits, pdMS_TO_TICKS(50));
      nextReportDueMs = millis();
      continue;
    }

    const ProfileParams prof = currentProfileParams();

    // 1. Always prioritize 0x21 subcommand replies (live timer + live button/stick state!).
    SubcmdReplyItem replyItem;
    while (subcmdReplyQueue_ != nullptr && xQueueReceive(subcmdReplyQueue_, &replyItem, 0) == pdTRUE) {
      uint32_t mask = 0;
      int8_t sx = 0;
      int8_t sy = 0;
      portENTER_CRITICAL(&stateMux_);
      mask = targetButtonsMask_;
      sx = targetStickX_;
      sy = targetStickY_;
      portEXIT_CRITICAL(&stateMux_);

      uint8_t report21[48];
      buildReport30(mask, sx, sy, report21);
      std::memcpy(report21 + 12, replyItem.body, 36);

      if (sendReportAndAwaitConfirm(0x21, report21, sizeof(report21), prof.congestionRetryBudgetMs, true)) {
        timer_ = static_cast<uint8_t>(timer_ + 1u);
      }
    }

    // 2. Determine whether an 0x30 full input report should be emitted now.
    uint32_t mask = 0;
    int8_t sx = 0;
    int8_t sy = 0;
    uint32_t gen = 0;
    bool stateDirty = false;
    portENTER_CRITICAL(&stateMux_);
    mask = targetButtonsMask_;
    sx = targetStickX_;
    sy = targetStickY_;
    gen = stateGeneration_;
    stateDirty = (stateGeneration_ != committedGeneration_);
    portEXIT_CRITICAL(&stateMux_);

    const bool modeAllows30 =
        reportModeReady_ || paired_ || ((millis() - openAtMs_) >= kReportModeFallbackMs);
    const uint16_t periodMs = reportModeReady_ ? prof.activePeriodMs : 100u;
    const uint32_t tNow = millis();
    const bool tickDue = static_cast<int32_t>(tNow - nextReportDueMs) >= 0;

    if (modeAllows30 && (stateDirty || tickDue)) {
      uint8_t report30[48];
      buildReport30(mask, sx, sy, report30);
      const bool ok = sendReportAndAwaitConfirm(
          0x30, report30, sizeof(report30), prof.congestionRetryBudgetMs, stateDirty);
      if (ok) {
        timer_ = static_cast<uint8_t>(timer_ + 1u);
        hidHzWindowCount_ += 1u;
        portENTER_CRITICAL(&stateMux_);
        committedGeneration_ = gen;
        TaskHandle_t waiter = commitWaiterTask_;
        if (waiter != nullptr && stateGeneration_ == gen) {
          commitWaiterTask_ = nullptr;
        } else {
          waiter = nullptr;
        }
        portEXIT_CRITICAL(&stateMux_);
        if (waiter != nullptr) {
          xTaskNotifyGive(waiter);
        }
      } else if (stateDirty) {
        portENTER_CRITICAL(&stateMux_);
        failedGeneration_ = gen;
        TaskHandle_t waiter = commitWaiterTask_;
        commitWaiterTask_ = nullptr;
        portEXIT_CRITICAL(&stateMux_);
        if (waiter != nullptr) {
          xTaskNotifyGive(waiter);
        }
      }

      // Deterministic phase-locked cadence (prevents drift & keeps ACL out of Sniff4/SSR3).
      const uint32_t afterSendMs = millis();
      nextReportDueMs = tickDue ? (nextReportDueMs + periodMs) : (afterSendMs + periodMs);
      if (static_cast<int32_t>(afterSendMs - nextReportDueMs) > static_cast<int32_t>(periodMs)) {
        nextReportDueMs = afterSendMs + periodMs;
      }
    }

    // 3. Sleep precisely until next report tick, waking immediately on subcmd/dirty/stop.
    const uint32_t beforeWaitMs = millis();
    uint32_t sleepMs = 10u;
    if (modeAllows30) {
      const int32_t delta = static_cast<int32_t>(nextReportDueMs - beforeWaitMs);
      sleepMs = delta > 0 ? static_cast<uint32_t>(delta) : 1u;
    }
    uint32_t bits = 0;
    xTaskNotifyWait(0, kNotifySubcmd | kNotifyDirty | kNotifyStop, &bits, pdMS_TO_TICKS(sleepMs));
  }
}

bool ClassicBtControllerTransport::waitForStateCommit(uint32_t targetGen, uint16_t timeoutMs) {
  const uint32_t startMs = millis();
  while (true) {
    if (isAborted() || !isControllerInputReady()) {
      return false;
    }
    portENTER_CRITICAL(&stateMux_);
    const bool committed = (static_cast<int32_t>(committedGeneration_ - targetGen) >= 0);
    const bool failed = (failedGeneration_ == targetGen);
    if (!committed && !failed) {
      commitWaiterTask_ = xTaskGetCurrentTaskHandle();
    }
    portEXIT_CRITICAL(&stateMux_);

    if (committed) {
      return true;
    }
    if (failed) {
      return false;
    }

    const uint32_t elapsed = millis() - startMs;
    if (elapsed >= timeoutMs) {
      portENTER_CRITICAL(&stateMux_);
      if (commitWaiterTask_ == xTaskGetCurrentTaskHandle()) {
        commitWaiterTask_ = nullptr;
      }
      portEXIT_CRITICAL(&stateMux_);
      return false;
    }

    const uint32_t rem = timeoutMs - elapsed;
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(rem < 10 ? rem : 10));
  }
}

bool ClassicBtControllerTransport::sleepAbortable(uint16_t durationMs) const {
  if (durationMs == 0) {
    return !isAborted() && isControllerInputReady();
  }
  const int64_t endUs = esp_timer_get_time() + static_cast<int64_t>(durationMs) * 1000LL;
  while (true) {
    if (isAborted() || !isControllerInputReady()) {
      return false;
    }
    const int64_t remUs = endUs - esp_timer_get_time();
    if (remUs <= 0) {
      return true;
    }
    const uint32_t remMs = static_cast<uint32_t>(remUs / 1000LL);
    if (remMs == 0) {
      vTaskDelay(1);
    } else {
      vTaskDelay(pdMS_TO_TICKS(remMs > 4 ? 4 : remMs));
    }
  }
}

bool ClassicBtControllerTransport::setHeldState(
    uint32_t buttonsMask,
    int8_t stickX,
    int8_t stickY,
    uint16_t durationMs,
    bool reliable) {
  if (!isControllerInputReady()) {
    enqueueAsyncLog(
        "WARN bt input blocked connected=%s paired=%s",
        boolName(connected_),
        boolName(paired_));
    return false;
  }

  uint32_t gen = 0;
  setTargetState(buttonsMask, stickX, stickY, gen);

  const uint16_t commitBudgetMs = reliable ? 800u : 500u;
  if (!waitForStateCommit(gen, commitBudgetMs)) {
    return false;
  }
  return sleepAbortable(durationMs);
}

bool ClassicBtControllerTransport::releaseAll(uint16_t settleMs) {
  uint32_t gen = 0;
  setTargetState(0, 0, 0, gen);
  if (!isControllerInputReady()) {
    return false;
  }
  if (!waitForStateCommit(gen, 500u)) {
    return false;
  }
  return sleepAbortable(settleMs);
}

bool ClassicBtControllerTransport::pressButtons(
    uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) {
  logInputReportIfEnabled("button", "press", buttonsMask, 0, 0);
  const bool okPress = setHeldState(buttonsMask, 0, 0, holdMs, false);
  logInputReportIfEnabled("button", "release", 0, 0, 0);
  const bool okRelease = releaseAll(settleMs);
  return okPress && okRelease;
}

bool ClassicBtControllerTransport::pressButtonsReliable(
    uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) {
  logInputReportIfEnabled("button-reliable", "press", buttonsMask, 0, 0);
  const bool okPress = setHeldState(buttonsMask, 0, 0, holdMs, true);
  logInputReportIfEnabled("button-reliable", "release", 0, 0, 0);
  const bool okRelease = releaseAll(settleMs);
  return okPress && okRelease;
}

bool ClassicBtControllerTransport::moveDirection(
    int x, int y, uint16_t holdMs, uint16_t settleMs) {
  const int8_t sx = x < 0 ? -1 : (x > 0 ? 1 : 0);
  const int8_t sy = y < 0 ? -1 : (y > 0 ? 1 : 0);
  logInputReportIfEnabled("stick", "press", 0, sx, sy);
  const bool okMove = setHeldState(0, sx, sy, holdMs, false);
  logInputReportIfEnabled("stick", "release", 0, 0, 0);
  const bool okRelease = releaseAll(settleMs);
  return okMove && okRelease;
}

bool ClassicBtControllerTransport::resetConnection(bool reconnectLastPeer) {
  if (resetMutex_ != nullptr) {
    xSemaphoreTake(resetMutex_, portMAX_DELAY);
  }

  const bool shouldReconnectLastPeer =
      reconnectLastPeer && hasPeerAddress_ && hasReconnectablePeer_;
  enqueueAsyncLog(
      "INFO bt reset requested reconnect_last_peer=%s",
      boolName(shouldReconnectLastPeer));

  // Fast bond-preserving reconnect path: disconnect HID WITHOUT vc_unplug and re-page peer!
  if (shouldReconnectLastPeer && bluedroidReady_ && appRegistered_ && hidReady_) {
    hostRequestedSleep_ = false;
    cancelAutoReconnect();
    uint32_t unusedGen = 0;
    setTargetState(0, 0, 0, unusedGen);

    if (connected_) {
      esp_bt_hid_device_disconnect();
      const uint32_t discStart = millis();
      while (connected_ && (millis() - discStart) < 1200u) {
        vTaskDelay(pdMS_TO_TICKS(20));
      }
    }
    cancelAutoReconnect();

    uint8_t peerCopy[6] = {};
    portENTER_CRITICAL(&stateMux_);
    std::memcpy(peerCopy, lastPeerAddress_, 6);
    portEXIT_CRITICAL(&stateMux_);

    const bool ok = attemptVirtualCablePlug(peerCopy, "reset-last-peer");
    if (ok) {
      scheduleAutoReconnect(1500);
      enqueueAsyncLog("INFO bt reset completed mode=fast-reconnect reconnect_last_peer=true");
      if (resetMutex_ != nullptr) {
        xSemaphoreGive(resetMutex_);
      }
      return true;
    }
  }

  // Full stack restart — NEVER calls vc_unplug so stored pairing keys survive!
  shutdownClassicBluetooth(false);
  reconnectLastPeerOnRegister_ = shouldReconnectLastPeer;

  const bool ok = initializeClassicBluetooth();
  resumeHidEngine();

  if (!ok) {
    reconnectLastPeerOnRegister_ = false;
    enqueueAsyncLog("WARN bt reset restart failed step=%s err=%s", initStep_, initError_);
    if (resetMutex_ != nullptr) {
      xSemaphoreGive(resetMutex_);
    }
    return false;
  }

  enqueueAsyncLog(
      "INFO bt reset completed mode=stack-restart reconnect_last_peer=%s",
      boolName(reconnectLastPeerOnRegister_));
  if (resetMutex_ != nullptr) {
    xSemaphoreGive(resetMutex_);
  }
  return true;
}

bool ClassicBtControllerTransport::clearStoredPeer() {
  if (resetMutex_ != nullptr) {
    xSemaphoreTake(resetMutex_, portMAX_DELAY);
  }

  cancelAutoReconnect();
  const bool hadPeerAddress = hasPeerAddress_;
  uint8_t previousPeerAddress[6] = {};
  if (hadPeerAddress) {
    std::memcpy(previousPeerAddress, lastPeerAddress_, 6);
  }

  // Explicitly unplug virtual cable only on BT CLEAR-PEER.
  if (bluedroidReady_ && hidReady_) {
    esp_bt_hid_device_virtual_cable_unplug();
    vTaskDelay(pdMS_TO_TICKS(150));
  }

  const bool bondsCleared = clearBondedPeerDevices();
  const bool nvsCleared = clearPersistedPeerAddress();

  portENTER_CRITICAL(&stateMux_);
  hasPeerAddress_ = false;
  hasReconnectablePeer_ = false;
  reconnectLastPeerOnRegister_ = false;
  peerDirtyForNvs_ = false;
  std::memset(lastPeerAddress_, 0, sizeof(lastPeerAddress_));
  portEXIT_CRITICAL(&stateMux_);

  if (hadPeerAddress) {
    char macStr[18];
    formatMacBuf(previousPeerAddress, macStr);
    enqueueAsyncLog("INFO bt cleared_peer=%s", macStr);
  } else {
    enqueueAsyncLog("INFO bt cleared_peer=none");
  }

  if (resetMutex_ != nullptr) {
    xSemaphoreGive(resetMutex_);
  }
  return bondsCleared && nvsCleared;
}

bool ClassicBtControllerTransport::clearBondedPeerDevices() {
  if (!gapReady_) {
    enqueueAsyncLog("WARN bt clear_bonds failed gap_ready=false");
    return false;
  }

  const int bondCount = esp_bt_gap_get_bond_device_num();
  if (bondCount <= 0) {
    enqueueAsyncLog("INFO bt cleared_bonds=0");
    return true;
  }

  auto *bondedDevices = reinterpret_cast<esp_bd_addr_t *>(
      std::calloc(static_cast<size_t>(bondCount), sizeof(esp_bd_addr_t)));
  if (bondedDevices == nullptr) {
    return false;
  }

  int listCount = bondCount;
  esp_err_t err = esp_bt_gap_get_bond_device_list(&listCount, bondedDevices);
  if (err != ESP_OK) {
    std::free(bondedDevices);
    return false;
  }

  bool removedAll = true;
  for (int i = 0; i < listCount; ++i) {
    if (esp_bt_gap_remove_bond_device(bondedDevices[i]) != ESP_OK) {
      removedAll = false;
    }
  }
  std::free(bondedDevices);
  enqueueAsyncLog("INFO bt cleared_bonds=%d", listCount);
  return removedAll;
}

bool ClassicBtControllerTransport::clearPersistedPeerAddress() {
  nvs_handle_t handle = 0;
  esp_err_t err = nvs_open("storage", NVS_READWRITE, &handle);
  if (err != ESP_OK) {
    return false;
  }
  err = nvs_erase_key(handle, "peer_addr");
  if (err == ESP_ERR_NVS_NOT_FOUND) {
    nvs_close(handle);
    return true;
  }
  if (err == ESP_OK) {
    err = nvs_commit(handle);
  }
  nvs_close(handle);
  return err == ESP_OK;
}

void ClassicBtControllerTransport::scheduleAutoReconnect(uint32_t delayMs) {
  if (!hasPeerAddress_ || !hasReconnectablePeer_ || hostRequestedSleep_ || shutdownInProgress_) {
    return;
  }
  autoReconnectAttempts_ = 0;
  autoReconnectNextMs_ = millis() + delayMs;
}

void ClassicBtControllerTransport::cancelAutoReconnect() {
  autoReconnectAttempts_ = 0;
  autoReconnectNextMs_ = 0;
}

void ClassicBtControllerTransport::enterReconnectableState(const char *reason, bool allowAutoReconnect) {
  const bool wasPaired = paired_;
  connected_ = false;
  authComplete_ = false;
  handshakeSeen_ = false;
  reportModeReady_ = false;
  pairingComplete_ = false;
  paired_ = false;
  reportCongested_ = false;
  consecutiveSendReportFailures_ = 0;
  inputReportMode_ = 0x3F;
  lastDropReason_ = reason;

  if (wasPaired && !hostRequestedSleep_ && !shutdownInProgress_) {
    btDrops_ += 1u;
  }

  uint32_t unusedGen = 0;
  setTargetState(0, 0, 0, unusedGen);

  esp_err_t err = ESP_OK;
  if (gapReady_ && appRegistered_ && !shutdownInProgress_) {
    err = esp_bt_gap_set_scan_mode(ESP_BT_CONNECTABLE, ESP_BT_GENERAL_DISCOVERABLE);
    discoverable_ = (err == ESP_OK);
  }

  if (allowAutoReconnect && !hostRequestedSleep_ && !shutdownInProgress_) {
    scheduleAutoReconnect(kAutoReconnectBackoffMs[0]);
  }

  enqueueAsyncLog(
      "INFO bt reconnectable reason=%s discoverable=%s auto_reconn=%s",
      reason,
      boolName(discoverable_),
      boolName(allowAutoReconnect && !hostRequestedSleep_ && hasReconnectablePeer_));
}

BtTransportTelemetry ClassicBtControllerTransport::getTelemetry() const {
  BtTransportTelemetry t;
  t.connected = connected_;
  t.paired = paired_;
  t.bonded = hasPeerAddress_ && hasReconnectablePeer_;
  t.congested = reportCongested_;
  t.btDrops = btDrops_;
  t.hidHz = measuredHidHz_;

  if (!connected_) {
    t.btState = proto_v2::BtState::Disconnected;
  } else if (paired_) {
    t.btState = reportCongested_ ? proto_v2::BtState::Congested : proto_v2::BtState::Ready;
  } else if (handshakeSeen_) {
    t.btState = proto_v2::BtState::Handshake;
  } else {
    t.btState = proto_v2::BtState::Connected;
  }
  return t;
}

void ClassicBtControllerTransport::printStatus(Print &output) const {
  const ProfileParams prof = currentProfileParams();
  output.println("INFO bt_mode=classic-bt-hid");
  output.println("INFO bt_profile=uartswitchcon-pro-controller");
  output.print("INFO bt_timing_profile=");
  output.println(prof.name);
  output.print("INFO bt_stack_started=");
  output.println(boolName(stackStarted_));
  output.print("INFO bt_bluedroid_ready=");
  output.println(boolName(bluedroidReady_));
  output.print("INFO bt_gap_ready=");
  output.println(boolName(gapReady_));
  output.print("INFO bt_hid_ready=");
  output.println(boolName(hidReady_));
  output.print("INFO bt_app_registered=");
  output.println(boolName(appRegistered_));
  output.print("INFO bt_sdp_di_registered=");
  output.println(boolName(sdpDiRegistered_));
  output.print("INFO bt_discoverable=");
  output.println(boolName(discoverable_));
  output.print("INFO bt_connected=");
  output.println(boolName(connected_));
  output.print("INFO bt_auth_complete=");
  output.println(boolName(authComplete_));
  output.print("INFO bt_pairing_complete=");
  output.println(boolName(pairingComplete_));
  output.print("INFO bt_paired=");
  output.println(boolName(paired_));
  output.print("INFO bt_ready_for_reports=");
  output.println(boolName(isControllerInputReady()));
  output.print("INFO bt_hid_hz=");
  output.println(measuredHidHz_);
  output.print("INFO bt_drops=");
  output.println(btDrops_);
  output.print("INFO bt_init_step=");
  output.println(initStep_);
  output.print("INFO bt_init_error=");
  output.println(initError_);
  output.print("INFO bt_last_drop_reason=");
  output.println(lastDropReason_);
  output.print("INFO bt_ignored_report_count=");
  output.println(ignoredReportCount_);
  output.print("INFO bt_last_acl_disconnect_reason=");
  output.println(lastAclDisconnectReason_);
  output.print("INFO bt_last_hid_close_status=");
  output.println(lastHidCloseStatus_);
  output.print("INFO bt_last_hid_close_conn_status=");
  output.println(lastHidCloseConnStatus_);
  output.print("INFO bt_send_report_failures=");
  output.println(sendReportFailureCount_);
  output.print("INFO bt_last_send_report_status=");
  output.println(lastSendEvtStatus_);
  output.print("INFO bt_last_send_report_reason=");
  output.println(lastSendEvtReason_);
  output.print("INFO bt_last_send_report_id=");
  output.println(lastSendEvtReportId_);
  output.print("INFO bt_last_peer_reconnectable=");
  output.println(boolName(hasReconnectablePeer_));
  if (hasPeerAddress_) {
    char macStr[18];
    formatMacBuf(lastPeerAddress_, macStr);
    output.print("INFO bt_last_peer=");
    output.println(macStr);
  }
}

const char *ClassicBtControllerTransport::name() const { return CONTROL_TRANSPORT; }

bool ClassicBtControllerTransport::isHidReportChannelOpen() const {
  return connected_ && appRegistered_ && hidReady_;
}

bool ClassicBtControllerTransport::isControllerInputReady() const {
  return isHidReportChannelOpen() && paired_;
}

void ClassicBtControllerTransport::markControllerPaired() {
  paired_ = true;
  pairingComplete_ = true;
  if (hasPeerAddress_) {
    hasReconnectablePeer_ = true;
    peerDirtyForNvs_ = true;
  }
}

void ClassicBtControllerTransport::enqueueSubcmdReply(const uint8_t body[36], const char *label) {
  if (subcmdReplyQueue_ == nullptr) {
    return;
  }
  SubcmdReplyItem item = {};
  std::memcpy(item.body, body, sizeof(item.body));
  std::snprintf(item.label, sizeof(item.label), "%s", label != nullptr ? label : "reply");
  if (xQueueSend(subcmdReplyQueue_, &item, 0) != pdTRUE) {
    enqueueAsyncLog("WARN bt subcmd_queue full label=%s", item.label);
    return;
  }
  if (hidEngineTaskHandle_ != nullptr) {
    xTaskNotify(hidEngineTaskHandle_, kNotifySubcmd, eSetBits);
  }
}

void ClassicBtControllerTransport::buildSpiReadReply(
    uint32_t addr, uint8_t reqLen, uint8_t bodyOut[36]) const {
  std::memset(bodyOut, 0, 36);
  const uint8_t clampedLen = reqLen > 29u ? 29u : reqLen;
  bodyOut[0] = 0x90;  // ACK + SPI data
  bodyOut[1] = 0x10;  // Subcommand 0x10 (SPI Flash Read)
  bodyOut[2] = static_cast<uint8_t>(addr & 0xFFu);
  bodyOut[3] = static_cast<uint8_t>((addr >> 8) & 0xFFu);
  bodyOut[4] = static_cast<uint8_t>((addr >> 16) & 0xFFu);
  bodyOut[5] = static_cast<uint8_t>((addr >> 24) & 0xFFu);
  bodyOut[6] = clampedLen;
  for (uint8_t i = 0; i < clampedLen; ++i) {
    bodyOut[7 + i] = readVirtualSpiByte(addr + i);
  }
}

bool ClassicBtControllerTransport::attemptVirtualCablePlug(
    const uint8_t peerAddress[6], const char *reason) {
  if (!appRegistered_ || !hidReady_ || connected_) {
    return false;
  }
  const esp_err_t err = esp_bt_hid_device_connect(const_cast<uint8_t *>(peerAddress));
  char macStr[18];
  formatMacBuf(peerAddress, macStr);
  if (err != ESP_OK) {
    enqueueAsyncLog(
        "WARN bt virtual-cable reason=%s err=%s peer=%s",
        reason,
        esp_err_to_name(err),
        macStr);
    return false;
  }
  enqueueAsyncLog("INFO bt virtual-cable reason=%s peer=%s", reason, macStr);
  return true;
}

void ClassicBtControllerTransport::processIncomingReport(
    uint8_t reportId, uint16_t len, uint8_t *data) {
  // Ignore rumble-only (0x10) and malformed short packets without spamming UART.
  if (reportId != 0x01 || len < 10 || data == nullptr) {
    ignoredReportCount_ += 1u;
    lastIgnoredReportId_ = reportId;
    lastIgnoredReportLen_ = len;
    return;
  }

  handshakeSeen_ = true;
  const uint8_t subcmd = data[9];
  const uint8_t arg0 = len >= 11 ? data[10] : 0;
  uint8_t body[36] = {};

  switch (subcmd) {
    case 0x00:  // Get controller state
      body[0] = 0x80;
      body[1] = 0x00;
      body[2] = 0x03;
      enqueueSubcmdReply(body, "reply00");
      return;

    case 0x01:  // Bluetooth manual pairing
      body[0] = 0x81;
      body[1] = 0x01;
      body[2] = 0x03;
      enqueueSubcmdReply(body, "reply01");
      return;

    case 0x02: {  // Request Device Info — dynamically injects live BT MAC!
      body[0] = 0x82;
      body[1] = 0x02;
      body[2] = 0x04;  // FW major (4.33)
      body[3] = 0x21;  // FW minor
      body[4] = kControllerTypeProCon;
      body[5] = 0x02;
      const uint8_t *mac = hasLocalBtMac_ ? localBtMac_ : esp_bt_dev_get_address();
      if (mac != nullptr) {
        std::memcpy(body + 6, mac, 6);
      } else {
        const uint8_t fallback[6] = {0xD4, 0xF0, 0x57, 0x00, 0x00, 0x02};
        std::memcpy(body + 6, fallback, 6);
      }
      body[12] = 0x01;
      body[13] = 0x02;  // Use colors from SPI flash
      enqueueSubcmdReply(body, "reply02");
      return;
    }

    case 0x03: {  // Set input report mode (gates 0x30 emission cleanly!)
      inputReportMode_ = (len >= 11) ? arg0 : 0x30;
      if (inputReportMode_ == 0x30 || inputReportMode_ == 0x31) {
        reportModeReady_ = true;
      }
      body[0] = 0x80;
      body[1] = 0x03;
      enqueueSubcmdReply(body, "reply03");
      if (currentProfileParams().markPairedOnSubcmd03) {
        markControllerPaired();
      }
      return;
    }

    case 0x04:  // Trigger buttons elapsed time
      body[0] = 0x83;
      body[1] = 0x04;
      body[10] = 0x2C;
      body[11] = 0x01;
      body[12] = 0x2C;
      body[13] = 0x01;
      enqueueSubcmdReply(body, "reply04");
      return;

    case 0x06:  // Set HCI state (0x00 = Switch sleep/disconnect)
      body[0] = 0x80;
      body[1] = 0x06;
      enqueueSubcmdReply(body, "reply06");
      if (arg0 == 0x00) {
        hostRequestedSleep_ = true;
        cancelAutoReconnect();
        enqueueAsyncLog("INFO bt host_hci_sleep");
      }
      return;

    case 0x07:  // Reset pairing info
      body[0] = 0x80;
      body[1] = 0x07;
      enqueueSubcmdReply(body, "reply07");
      return;

    case 0x08:  // Set shipment low power state
      body[0] = 0x80;
      body[1] = 0x08;
      enqueueSubcmdReply(body, "reply08");
      return;

    case 0x10: {  // Dynamic SPI Flash Read (handles ALL addresses & lengths)
      const uint32_t addr =
          (len >= 14) ? (static_cast<uint32_t>(data[10]) |
                         (static_cast<uint32_t>(data[11]) << 8) |
                         (static_cast<uint32_t>(data[12]) << 16) |
                         (static_cast<uint32_t>(data[13]) << 24))
                      : 0x6000u;
      const uint8_t reqLen = (len >= 15) ? data[14] : 0x10u;
      buildSpiReadReply(addr, reqLen, body);
      enqueueSubcmdReply(body, "replyspi");
      return;
    }

    case 0x21:  // Set NFC/IR MCU configuration
      body[0] = 0xA0;
      body[1] = 0x21;
      body[2] = 0x01;
      body[6] = 0x03;
      body[8] = 0x05;
      body[9] = 0x01;
      body[35] = 0x7B;  // Exact 48-byte frame (byte 47 of report)
      markControllerPaired();
      enqueueSubcmdReply(body, "reply21");
      return;

    case 0x22:  // Set NFC/IR MCU state
      body[0] = 0x80;
      body[1] = 0x22;
      enqueueSubcmdReply(body, "reply22");
      return;

    case 0x30:  // Set player lights
      playerLeds_ = arg0;
      reportModeReady_ = true;
      markControllerPaired();
      body[0] = 0x80;
      body[1] = 0x30;
      enqueueSubcmdReply(body, "reply30");
      return;

    case 0x31:  // Get player lights
      body[0] = 0xB0;
      body[1] = 0x31;
      body[2] = playerLeds_;
      enqueueSubcmdReply(body, "reply31");
      return;

    case 0x38:  // Set HOME light
      body[0] = 0x80;
      body[1] = 0x38;
      enqueueSubcmdReply(body, "reply38");
      return;

    case 0x40:  // Enable IMU (6-axis)
      imuEnabled_ = (arg0 != 0);
      body[0] = 0x80;
      body[1] = 0x40;
      enqueueSubcmdReply(body, "reply40");
      return;

    case 0x48:  // Enable vibration
      body[0] = 0x80;
      body[1] = 0x48;
      enqueueSubcmdReply(body, "reply48");
      return;

    case 0x50:  // Get regulated voltage (~4.16V full battery = 0x0680 LE)
      body[0] = 0xD0;
      body[1] = 0x50;
      body[2] = 0x80;
      body[3] = 0x06;
      enqueueSubcmdReply(body, "reply50");
      return;

    default:
      // Always ACK unknown subcommands so Switch never stalls waiting for a reply.
      body[0] = 0x80;
      body[1] = subcmd;
      enqueueSubcmdReply(body, "replyunk");
      return;
  }
}

void ClassicBtControllerTransport::handleGapEvent(int event, void *rawParam) {
  const auto gapEvent = static_cast<esp_bt_gap_cb_event_t>(event);
  auto *param = reinterpret_cast<esp_bt_gap_cb_param_t *>(rawParam);

  switch (gapEvent) {
    case ESP_BT_GAP_AUTH_CMPL_EVT: {
      authComplete_ = (param->auth_cmpl.stat == ESP_BT_STATUS_SUCCESS);
      char peerStr[18];
      formatMacBuf(param->auth_cmpl.bda, peerStr);
      enqueueAsyncLog(
          "INFO bt auth status=%d peer=%s device=\"%s\"",
          param->auth_cmpl.stat,
          peerStr,
          reinterpret_cast<const char *>(param->auth_cmpl.device_name));
      if (authComplete_) {
        portENTER_CRITICAL(&stateMux_);
        const bool samePeer =
            hasPeerAddress_ && std::memcmp(lastPeerAddress_, param->auth_cmpl.bda, 6) == 0;
        std::memcpy(lastPeerAddress_, param->auth_cmpl.bda, 6);
        hasPeerAddress_ = true;
        if (!samePeer) {
          hasReconnectablePeer_ = false;
        }
        portEXIT_CRITICAL(&stateMux_);
        if (currentProfileParams().attemptVcOnAuthComplete) {
          attemptVirtualCablePlug(param->auth_cmpl.bda, "auth-complete");
        }
      }
      break;
    }

    case ESP_BT_GAP_PIN_REQ_EVT: {
      const uint8_t pinLength = param->pin_req.min_16_digit ? 16 : 4;
      esp_bt_pin_code_t pinCode = {};
      for (uint8_t i = 0; i < pinLength; ++i) {
        pinCode[i] = '0';
      }
      char peerStr[18];
      formatMacBuf(param->pin_req.bda, peerStr);
      enqueueAsyncLog("INFO bt pin-request peer=%s pin_len=%u", peerStr, pinLength);
      const esp_err_t replyErr =
          esp_bt_gap_pin_reply(param->pin_req.bda, true, pinLength, pinCode);
      enqueueAsyncLog(
          "INFO bt pin-reply peer=%s err=%s", peerStr, esp_err_to_name(replyErr));
      break;
    }

    case ESP_BT_GAP_CFM_REQ_EVT: {
      char peerStr[18];
      formatMacBuf(param->cfm_req.bda, peerStr);
      enqueueAsyncLog(
          "INFO bt confirm-request peer=%s value=%lu",
          peerStr,
          static_cast<unsigned long>(param->cfm_req.num_val));
      const esp_err_t replyErr = esp_bt_gap_ssp_confirm_reply(param->cfm_req.bda, true);
      enqueueAsyncLog(
          "INFO bt confirm-reply peer=%s err=%s", peerStr, esp_err_to_name(replyErr));
      break;
    }

    case ESP_BT_GAP_KEY_NOTIF_EVT: {
      char peerStr[18];
      formatMacBuf(param->key_notif.bda, peerStr);
      enqueueAsyncLog(
          "INFO bt passkey-notify peer=%s value=%lu",
          peerStr,
          static_cast<unsigned long>(param->key_notif.passkey));
      break;
    }

    case ESP_BT_GAP_KEY_REQ_EVT: {
      char peerStr[18];
      formatMacBuf(param->key_req.bda, peerStr);
      enqueueAsyncLog("INFO bt passkey-request peer=%s", peerStr);
      esp_bt_gap_ssp_passkey_reply(param->key_req.bda, true, 0);
      break;
    }

    case ESP_BT_GAP_MODE_CHG_EVT:
      // No destructive 250-300ms mid-press freeze; steady 60Hz reports keep ACL active!
      enqueueAsyncLog("INFO bt mode-change mode=%u", param->mode_chg.mode);
      break;

    case ESP_BT_GAP_ACL_CONN_CMPL_STAT_EVT:
      enqueueAsyncLog("INFO bt acl-connect status=%u", param->acl_conn_cmpl_stat.stat);
      break;

    case ESP_BT_GAP_ACL_DISCONN_CMPL_STAT_EVT:
      lastAclDisconnectReason_ = param->acl_disconn_cmpl_stat.reason;
      enqueueAsyncLog("INFO bt acl-disconnect reason=%u", lastAclDisconnectReason_);
      enterReconnectableState("acl-disconnect", true);
      break;

    default:
      break;
  }
}

void ClassicBtControllerTransport::handleHidEvent(int event, void *rawParam) {
  const auto hidEvent = static_cast<esp_hidd_cb_event_t>(event);
  auto *param = reinterpret_cast<esp_hidd_cb_param_t *>(rawParam);

  switch (hidEvent) {
    case ESP_HIDD_INIT_EVT:
      hidReady_ = (param->init.status == ESP_HIDD_SUCCESS);
      initStep_ = "hid_init_event";
      initError_ = esp_err_to_name(static_cast<esp_err_t>(param->init.status));
      enqueueAsyncLog("INFO bt hid event=init status=%d", param->init.status);
      if (hidReady_) {
        const esp_err_t err =
            esp_bt_hid_device_register_app(&kHidAppParam, &kHidQos, &kHidQos);
        if (err != ESP_OK) {
          enqueueAsyncLog("WARN bt register_app failed err=%s", esp_err_to_name(err));
        }
      }
      break;

    case ESP_HIDD_REGISTER_APP_EVT:
      appRegistered_ = (param->register_app.status == ESP_HIDD_SUCCESS);
      initStep_ = "register_app_event";
      initError_ = esp_err_to_name(static_cast<esp_err_t>(param->register_app.status));
      enqueueAsyncLog(
          "INFO bt hid event=register-app status=%d in_use=%s",
          param->register_app.status,
          boolName(param->register_app.in_use));
      if (appRegistered_) {
        registerNintendoSdpDiRecord();
        esp_bt_gap_set_cod(kDeviceClass, ESP_BT_SET_COD_ALL);
        const esp_err_t err =
            esp_bt_gap_set_scan_mode(ESP_BT_CONNECTABLE, ESP_BT_GENERAL_DISCOVERABLE);
        discoverable_ = (err == ESP_OK);
        initStep_ = discoverable_ ? "discoverable" : "scan_mode_failed";
        initError_ = esp_err_to_name(err);

        if (param->register_app.in_use) {
          reconnectLastPeerOnRegister_ = false;
          attemptVirtualCablePlug(param->register_app.bd_addr, "register-app");
        } else if (reconnectLastPeerOnRegister_ && hasPeerAddress_) {
          reconnectLastPeerOnRegister_ = false;
          attemptVirtualCablePlug(lastPeerAddress_, "register-app-last-peer");
        } else if (hasPeerAddress_ && hasReconnectablePeer_) {
          // Gentle boot auto-reconnect while staying discoverable for new pairings.
          scheduleAutoReconnect(500);
        } else {
          reconnectLastPeerOnRegister_ = false;
        }
      }
      break;

    case ESP_HIDD_OPEN_EVT:
      connected_ = (param->open.status == ESP_HIDD_SUCCESS &&
                    param->open.conn_status == ESP_HIDD_CONN_STATE_CONNECTED);
      discoverable_ = !connected_;
      reportCongested_ = false;
      consecutiveSendReportFailures_ = 0;
      if (connected_) {
        hostRequestedSleep_ = false;
        handshakeSeen_ = false;
        reportModeReady_ = false;
        openAtMs_ = millis();
        cancelAutoReconnect();

        portENTER_CRITICAL(&stateMux_);
        const bool samePeer =
            hasPeerAddress_ && std::memcmp(lastPeerAddress_, param->open.bd_addr, 6) == 0;
        std::memcpy(lastPeerAddress_, param->open.bd_addr, 6);
        hasPeerAddress_ = true;
        if (!samePeer) {
          hasReconnectablePeer_ = false;
        }
        portEXIT_CRITICAL(&stateMux_);

        esp_bt_gap_set_scan_mode(ESP_BT_NON_CONNECTABLE, ESP_BT_NON_DISCOVERABLE);
        // Request tight 10ms ACL poll interval (16 * 0.625ms) for deterministic 60Hz HID.
        esp_bt_gap_set_qos(param->open.bd_addr, kGapQosTPollSlots);
        ensureHidEngineTask();
        if (hidEngineTaskHandle_ != nullptr) {
          xTaskNotify(hidEngineTaskHandle_, kNotifyDirty, eSetBits);
        }
      }
      {
        char peerStr[18];
        if (connected_) {
          formatMacBuf(lastPeerAddress_, peerStr);
        } else {
          std::snprintf(peerStr, sizeof(peerStr), "unknown");
        }
        enqueueAsyncLog(
            "INFO bt hid event=open status=%d conn=%d peer=%s",
            param->open.status,
            param->open.conn_status,
            peerStr);
      }
      break;

    case ESP_HIDD_CLOSE_EVT:
      lastHidCloseStatus_ = param->close.status;
      lastHidCloseConnStatus_ = param->close.conn_status;
      enterReconnectableState("hid-close", true);
      enqueueAsyncLog(
          "INFO bt hid event=close status=%d conn=%d",
          param->close.status,
          param->close.conn_status);
      break;

    case ESP_HIDD_SEND_REPORT_EVT:
      lastSendEvtStatus_ = param->send_report.status;
      lastSendEvtReason_ = param->send_report.reason;
      lastSendEvtReportId_ = param->send_report.report_id;
      if (param->send_report.status != ESP_HIDD_SUCCESS) {
        sendReportFailureCount_ += 1u;
        if (consecutiveSendReportFailures_ < UINT8_MAX) {
          consecutiveSendReportFailures_ += 1u;
        }
      } else {
        consecutiveSendReportFailures_ = 0;
      }
      if (hidEngineTaskHandle_ != nullptr) {
        xTaskNotify(hidEngineTaskHandle_, kNotifySendEvt, eSetBits);
      }
      break;

    case ESP_HIDD_INTR_DATA_EVT:
      processIncomingReport(
          param->intr_data.report_id,
          param->intr_data.len,
          param->intr_data.data);
      break;

    case ESP_HIDD_REPORT_ERR_EVT:
      enqueueAsyncLog(
          "WARN bt hid event=report-error status=%d reason=%u",
          param->report_err.status,
          param->report_err.reason);
      break;

    case ESP_HIDD_API_ERR_EVT:
      enqueueAsyncLog("WARN bt hid event=api-error");
      break;

    case ESP_HIDD_DEINIT_EVT:
      hidReady_ = false;
      appRegistered_ = false;
      discoverable_ = false;
      connected_ = false;
      paired_ = false;
      enqueueAsyncLog("INFO bt hid event=deinit status=%d", param->deinit.status);
      break;

    case ESP_HIDD_UNREGISTER_APP_EVT:
      appRegistered_ = false;
      discoverable_ = false;
      enqueueAsyncLog("INFO bt hid event=unregister-app status=%d", param->unregister_app.status);
      break;

    case ESP_HIDD_VC_UNPLUG_EVT:
      enterReconnectableState("vc-unplug", false);
      enqueueAsyncLog(
          "INFO bt hid event=vc-unplug status=%d conn=%d",
          param->vc_unplug.status,
          param->vc_unplug.conn_status);
      break;

    default:
      break;
  }
}

void ClassicBtControllerTransport::onGapEvent(int event, void *param) {
  if (instance_ != nullptr) {
    instance_->handleGapEvent(event, param);
  }
}

void ClassicBtControllerTransport::onHidEvent(int event, void *param) {
  if (instance_ != nullptr) {
    instance_->handleHidEvent(event, param);
  }
}

#else

ClassicBtControllerTransport *ClassicBtControllerTransport::instance_ = nullptr;

void ClassicBtControllerTransport::begin() {}
bool ClassicBtControllerTransport::pressButtons(uint32_t, uint16_t holdMs, uint16_t settleMs) {
  delay(holdMs);
  delay(settleMs);
  return false;
}
bool ClassicBtControllerTransport::pressButtonsReliable(uint32_t m, uint16_t h, uint16_t s) {
  return pressButtons(m, h, s);
}
bool ClassicBtControllerTransport::setHeldState(uint32_t, int8_t, int8_t, uint16_t d, bool) {
  delay(d);
  return false;
}
bool ClassicBtControllerTransport::releaseAll(uint16_t s) {
  delay(s);
  return false;
}
bool ClassicBtControllerTransport::moveDirection(int, int, uint16_t h, uint16_t s) {
  delay(h);
  delay(s);
  return false;
}
bool ClassicBtControllerTransport::resetConnection(bool) { return false; }
bool ClassicBtControllerTransport::clearStoredPeer() { return false; }
bool ClassicBtControllerTransport::setBtProfile(BtProfileMode) { return false; }
void ClassicBtControllerTransport::setAbortCheck(AbortCheckFn, void *) {}
void ClassicBtControllerTransport::serviceBackground(AsyncLogSink, void *) {}
BtTransportTelemetry ClassicBtControllerTransport::getTelemetry() const {
  return BtTransportTelemetry{};
}
void ClassicBtControllerTransport::printStatus(Print &output) const {
  output.println("INFO bt_mode=classic-bt-disabled");
}
const char *ClassicBtControllerTransport::name() const { return CONTROL_TRANSPORT; }

#endif
