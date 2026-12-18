#pragma once

#include <Arduino.h>

#include "button_types.h"
#include "framing_v2.h"

struct BtTransportTelemetry {
  proto_v2::BtState btState = proto_v2::BtState::Disconnected;
  bool connected = false;
  bool paired = false;
  bool bonded = false;
  bool congested = false;
  uint16_t btDrops = 0;
  uint16_t hidHz = 0;
};

using AsyncLogSink = void (*)(const char *line, void *ctx);
using AbortCheckFn = bool (*)(void *ctx);

class ControllerTransport {
 public:
  virtual ~ControllerTransport() = default;

  virtual void begin() = 0;
  virtual bool pressButtons(uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) = 0;
  virtual bool pressButtonsReliable(uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) {
    return pressButtons(buttonsMask, holdMs, settleMs);
  }
  virtual bool setHeldState(
      uint32_t buttonsMask,
      int8_t stickX,
      int8_t stickY,
      uint16_t durationMs,
      bool reliable = false) {
    (void)stickX;
    (void)stickY;
    return reliable ? pressButtonsReliable(buttonsMask, durationMs, 0)
                    : pressButtons(buttonsMask, durationMs, 0);
  }
  virtual bool releaseAll(uint16_t settleMs = 0) {
    return setHeldState(0, 0, 0, settleMs, false);
  }
  virtual bool moveDirection(int x, int y, uint16_t holdMs, uint16_t settleMs) = 0;
  virtual bool resetConnection(bool reconnectLastPeer = false) = 0;
  virtual bool clearStoredPeer() = 0;
  virtual bool setBtProfile(BtProfileMode mode) {
    (void)mode;
    return true;
  }
  virtual BtProfileMode btProfile() const { return BtProfileMode::Auto; }
  virtual void setQuietLogging(bool quiet) { (void)quiet; }
  virtual void setVerboseInputLogging(bool enabled) { (void)enabled; }
  virtual void setAbortCheck(AbortCheckFn fn, void *ctx) {
    (void)fn;
    (void)ctx;
  }
  virtual void serviceBackground(AsyncLogSink logSink, void *logCtx) {
    (void)logSink;
    (void)logCtx;
  }
  virtual BtTransportTelemetry getTelemetry() const { return BtTransportTelemetry{}; }
  virtual void printStatus(Print &output) const = 0;
  virtual const char *name() const = 0;

  bool pressButton(ControllerButton button, uint16_t holdMs, uint16_t settleMs) {
    return pressButtons(controllerButtonMask(button), holdMs, settleMs);
  }

  bool pressButtonReliable(ControllerButton button, uint16_t holdMs, uint16_t settleMs) {
    return pressButtonsReliable(controllerButtonMask(button), holdMs, settleMs);
  }
};
