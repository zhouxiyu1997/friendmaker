#pragma once

#include "controller_transport.h"

class MockControllerTransport : public ControllerTransport {
 public:
  void begin() override;
  bool pressButtons(uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) override;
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
  void setAbortCheck(AbortCheckFn fn, void *ctx) override;
  BtTransportTelemetry getTelemetry() const override;
  void printStatus(Print &output) const override;
  const char *name() const override;

 private:
  bool sleepAbortable(uint16_t ms) const;

  AbortCheckFn abortCheck_ = nullptr;
  void *abortCtx_ = nullptr;
};
