#pragma once

#include <stdint.h>

#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "controller_transport.h"

class ClassicBtControllerTransport : public ControllerTransport {
 public:
  void begin() override;
  bool pressButtons(uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) override;
  bool pressButtonsReliable(uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) override;
  bool setHeldState(
      uint32_t buttonsMask,
      int8_t stickX,
      int8_t stickY,
      uint16_t durationMs,
      bool reliable = false) override;
  bool releaseAll(uint16_t settleMs = 0) override;
  bool moveDirection(int x, int y, uint16_t holdMs, uint16_t settleMs) override;
  bool resetConnection(bool reconnectLastPeer = false) override;
  bool clearStoredPeer() override;
  bool setBtProfile(BtProfileMode mode) override;
  BtProfileMode btProfile() const override { return activeProfile_; }
  void setQuietLogging(bool quiet) override { quietLogging_ = quiet; }
  void setVerboseInputLogging(bool enabled) override { verboseInputLogging_ = enabled; }
  void setAbortCheck(AbortCheckFn fn, void *ctx) override;
  void serviceBackground(AsyncLogSink logSink, void *logCtx) override;
  BtTransportTelemetry getTelemetry() const override;
  void printStatus(Print &output) const override;
  const char *name() const override;

 private:
  struct SubcmdReplyItem {
    uint8_t body[36];  // Bytes 12..47 of 48-byte 0x21 input report
    char label[16];
  };

  struct ProfileParams {
    const char *name;
    uint16_t activePeriodMs;
    uint16_t congestionRetryBudgetMs;
    uint16_t congestionRetryDelayMs;
    bool markPairedOnSubcmd03;
    bool attemptVcOnAuthComplete;
  };

  static constexpr size_t kAsyncLogSlots = 32;
  static constexpr size_t kAsyncLogLineLen = 128;
  static constexpr size_t kSubcmdQueueDepth = 16;

  bool initializeClassicBluetooth();
  bool initializeNvsAndBaseAddress();
  bool loadPersistedPeerAddress();
  bool persistPeerAddressToNvs(const uint8_t peerAddress[6]);
  bool shutdownClassicBluetooth(bool unplugVirtualCable);
  bool startBtControllerYielding();
  bool stopBtControllerYielding();
  void registerNintendoSdpDiRecord();
  void clearConnectionState(bool preservePeer);
  void setTargetState(uint32_t buttonsMask, int8_t stickX, int8_t stickY, uint32_t &genOut);
  void buildReport30(uint32_t buttonsMask, int8_t stickX, int8_t stickY, uint8_t out[48]) const;
  void ensureHidEngineTask();
  void pauseHidEngine();
  void resumeHidEngine();
  void hidEngineLoop();
  bool sendReportAndAwaitConfirm(
      uint8_t reportId,
      const uint8_t *payload,
      size_t length,
      uint16_t retryBudgetMs,
      bool logFailure);
  bool waitForStateCommit(uint32_t targetGen, uint16_t timeoutMs);
  bool sleepAbortable(uint16_t durationMs) const;
  bool isAborted() const;
  bool isHidReportChannelOpen() const;
  bool isControllerInputReady() const;
  ProfileParams currentProfileParams() const;
  void enqueueAsyncLog(const char *fmt, ...) const;
  void logInputReportIfEnabled(const char *command, const char *phase, uint32_t mask, int8_t sx, int8_t sy) const;
  void enqueueSubcmdReply(const uint8_t body[36], const char *label);
  void buildSpiReadReply(uint32_t addr, uint8_t reqLen, uint8_t bodyOut[36]) const;
  bool clearBondedPeerDevices();
  bool clearPersistedPeerAddress();
  void markControllerPaired();
  void scheduleAutoReconnect(uint32_t delayMs);
  void cancelAutoReconnect();
  bool attemptVirtualCablePlug(const uint8_t peerAddress[6], const char *reason);
  void enterReconnectableState(const char *reason, bool allowAutoReconnect);
  void processIncomingReport(uint8_t reportId, uint16_t len, uint8_t *data);
  void handleGapEvent(int event, void *param);
  void handleHidEvent(int event, void *param);

  static void onGapEvent(int event, void *param);
  static void onHidEvent(int event, void *param);
  static void hidEngineTrampoline(void *param);

  static ClassicBtControllerTransport *instance_;

  // Profile & runtime controls
  volatile BtProfileMode activeProfile_ = BtProfileMode::Auto;
  volatile bool quietLogging_ = false;
  volatile bool verboseInputLogging_ = false;
  AbortCheckFn abortCheck_ = nullptr;
  void *abortCtx_ = nullptr;

  // Stack / connection state
  volatile bool stackStarted_ = false;
  volatile bool bluedroidReady_ = false;
  volatile bool gapReady_ = false;
  volatile bool hidReady_ = false;
  volatile bool appRegistered_ = false;
  volatile bool discoverable_ = false;
  volatile bool connected_ = false;
  volatile bool authComplete_ = false;
  volatile bool handshakeSeen_ = false;
  volatile bool reportModeReady_ = false;
  volatile bool pairingComplete_ = false;
  volatile bool paired_ = false;
  volatile bool hostRequestedSleep_ = false;
  volatile bool shutdownInProgress_ = false;
  volatile bool sdpDiRegistered_ = false;

  uint8_t inputReportMode_ = 0x3F;
  uint8_t playerLeds_ = 0x01;
  bool imuEnabled_ = false;
  uint8_t timer_ = 0;
  uint32_t openAtMs_ = 0;
  uint8_t localBtMac_[6] = {};
  bool hasLocalBtMac_ = false;

  const char *initStep_ = "idle";
  const char *initError_ = "none";
  const char *lastDropReason_ = "none";

  // Target input state (guarded by stateMux_)
  mutable portMUX_TYPE stateMux_ = portMUX_INITIALIZER_UNLOCKED;
  uint32_t targetButtonsMask_ = 0;
  int8_t targetStickX_ = 0;
  int8_t targetStickY_ = 0;
  uint32_t stateGeneration_ = 0;
  uint32_t committedGeneration_ = 0;
  uint32_t failedGeneration_ = 0;
  TaskHandle_t commitWaiterTask_ = nullptr;

  // Core 0 HID Engine task & synchronization
  TaskHandle_t hidEngineTaskHandle_ = nullptr;
  QueueHandle_t subcmdReplyQueue_ = nullptr;
  SemaphoreHandle_t enginePausedSem_ = nullptr;
  SemaphoreHandle_t engineResumeSem_ = nullptr;
  SemaphoreHandle_t resetMutex_ = nullptr;
  volatile bool enginePauseRequested_ = false;

  // L2CAP 1-in-flight send event tracking
  volatile uint8_t inFlightReportId_ = 0;
  volatile int lastSendEvtStatus_ = -1;
  volatile uint8_t lastSendEvtReason_ = 0;
  volatile uint8_t lastSendEvtReportId_ = 0;
  volatile bool reportCongested_ = false;
  volatile uint8_t consecutiveSendReportFailures_ = 0;
  volatile uint32_t sendReportFailureCount_ = 0;

  // Auto-reconnect & NVS peer persistence
  uint8_t lastPeerAddress_[6] = {};
  volatile bool hasPeerAddress_ = false;
  volatile bool hasReconnectablePeer_ = false;
  volatile bool reconnectLastPeerOnRegister_ = false;
  volatile bool peerDirtyForNvs_ = false;
  uint8_t autoReconnectAttempts_ = 0;
  uint32_t autoReconnectNextMs_ = 0;

  // Diagnostics & telemetry
  volatile uint32_t ignoredReportCount_ = 0;
  volatile uint8_t lastIgnoredReportId_ = 0;
  volatile uint16_t lastIgnoredReportLen_ = 0;
  volatile uint8_t lastAclDisconnectReason_ = 0;
  volatile int lastHidCloseStatus_ = -1;
  volatile int lastHidCloseConnStatus_ = -1;
  volatile uint16_t btDrops_ = 0;
  volatile uint16_t measuredHidHz_ = 0;
  uint32_t hidHzWindowStartMs_ = 0;
  uint16_t hidHzWindowCount_ = 0;

  // Lock-free / spinlock-guarded async log ring (BTC_TASK -> Core 1 UART drain)
  mutable portMUX_TYPE logMux_ = portMUX_INITIALIZER_UNLOCKED;
  mutable char asyncLogRing_[kAsyncLogSlots][kAsyncLogLineLen] = {};
  mutable uint8_t asyncLogHead_ = 0;
  mutable uint8_t asyncLogTail_ = 0;
};
