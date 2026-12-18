#pragma once

#include <Arduino.h>

#include "button_types.h"
#include "config.h"
#include "controller_transport.h"

class SwitchController {
 public:
  explicit SwitchController(ControllerTransport &transport);

  void begin();
  void configureInputTiming(uint16_t buttonPressMs, uint16_t inputDelayMs, uint16_t homeMs);
  void configureTiming(
      uint16_t pressMs,
      uint16_t delayMs,
      bool hasMenuTiming = false,
      uint16_t menuPressMs = 0,
      uint16_t menuDelayMs = 0);
  bool moveHome();
  bool moveCursor(int dx, int dy, MoveMode mode = MoveMode::Discrete);
  bool moveStick(int x, int y, uint16_t holdMs);
  bool drawStroke();
  bool drawLine(int dx, int dy, uint8_t stride = 1);
  bool drawPolyline(const PolySegment *segments, uint8_t count);
  bool executeBucketFill(
      uint16_t switchSettleMs = FILL_DEFAULT_SWITCH_SETTLE_MS,
      uint16_t fillSettleMs = FILL_DEFAULT_ACTION_SETTLE_MS,
      uint16_t returnSettleMs = FILL_DEFAULT_RETURN_SETTLE_MS,
      bool useSubmenu = false);
  bool pressButton(ControllerButton button);
  bool holdButton(ControllerButton button, uint16_t holdMs);
  bool tapButton(ControllerButton button, uint16_t count);
  bool pressButtons(uint32_t buttonsMask);
  bool selectColor(int index);
  void resetBasicPaletteTracking();
  bool configurePaletteSlot(int index, uint8_t red, uint8_t green, uint8_t blue);
  bool configureBasicPaletteSlot(int index, uint8_t row, uint8_t col);
  bool waitMs(uint16_t durationMs);
  bool resetBluetooth(bool reconnectLastPeer = false);
  bool clearBluetoothPeer();
  bool setBluetoothProfile(BtProfileMode mode);
  void setVerboseInputLogging(bool enabled);
  void setQuietLogging(bool quiet);
  void pause();
  void resume();
  void requestAbort();
  void clearAbort();
  bool isPaused() const { return paused_; }
  bool isAbortRequested() const { return abortRequested_; }
  void end();
  void serviceBackground(AsyncLogSink logSink, void *logCtx);
  BtTransportTelemetry getTelemetry() const;
  void printTransportStatus(Print &output) const;
  const char *transportName() const;

 private:
  static bool checkAbortTrampoline(void *ctx);

  bool waitUntilReady();
  bool waitAbortableMs(uint16_t durationMs);
  bool pressPaletteMenuButton(ControllerButton button);
  bool openPaletteSlot(int slotIndex);

  ControllerTransport &transport_;
  volatile bool paused_ = false;
  volatile bool abortRequested_ = false;
  uint8_t basicPaletteSlotRows_[COLOR_PALETTE_SLOT_COUNT] = {};
  uint8_t basicPaletteSlotCols_[COLOR_PALETTE_SLOT_COUNT] = {};
  bool basicPaletteTrackingReady_ = false;
  uint16_t buttonPressMs_ = BUTTON_PRESS_DURATION_MS;
  uint16_t inputDelayMs_ = INPUT_DELAY_MS;
  uint16_t homeMs_ = HOME_DURATION_MS;
  uint16_t menuPressMs_ = COLOR_PALETTE_MENU_PRESS_DURATION_MS;
  uint16_t menuDelayMs_ = COLOR_PALETTE_MENU_INPUT_DELAY_MS;
};
