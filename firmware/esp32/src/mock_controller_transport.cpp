#include "mock_controller_transport.h"

#include "config.h"

void MockControllerTransport::begin() {}

void MockControllerTransport::setAbortCheck(AbortCheckFn fn, void *ctx) {
  abortCheck_ = fn;
  abortCtx_ = ctx;
}

bool MockControllerTransport::sleepAbortable(uint16_t ms) const {
  if (ms == 0) {
    return abortCheck_ == nullptr || !abortCheck_(abortCtx_);
  }
  const uint32_t start = millis();
  while (static_cast<uint32_t>(millis() - start) < ms) {
    if (abortCheck_ != nullptr && abortCheck_(abortCtx_)) {
      return false;
    }
    const uint32_t rem = ms - static_cast<uint32_t>(millis() - start);
    delay(rem > 5 ? 5 : rem);
  }
  return true;
}

bool MockControllerTransport::pressButtons(
    uint32_t buttonsMask, uint16_t holdMs, uint16_t settleMs) {
  (void)buttonsMask;
  if (!sleepAbortable(holdMs)) {
    return false;
  }
  return sleepAbortable(settleMs);
}

bool MockControllerTransport::setHeldState(
    uint32_t buttonsMask,
    int8_t stickX,
    int8_t stickY,
    uint16_t durationMs,
    bool reliable) {
  (void)buttonsMask;
  (void)stickX;
  (void)stickY;
  (void)reliable;
  return sleepAbortable(durationMs);
}

bool MockControllerTransport::releaseAll(uint16_t settleMs) {
  return sleepAbortable(settleMs);
}

bool MockControllerTransport::moveDirection(
    int x, int y, uint16_t holdMs, uint16_t settleMs) {
  (void)x;
  (void)y;
  if (!sleepAbortable(holdMs)) {
    return false;
  }
  return sleepAbortable(settleMs);
}

bool MockControllerTransport::resetConnection(bool reconnectLastPeer) {
  (void)reconnectLastPeer;
  return true;
}

bool MockControllerTransport::clearStoredPeer() { return true; }

BtTransportTelemetry MockControllerTransport::getTelemetry() const {
  BtTransportTelemetry t;
  t.btState = proto_v2::BtState::Ready;
  t.connected = true;
  t.paired = true;
  t.bonded = false;
  t.hidHz = 62;
  return t;
}

void MockControllerTransport::printStatus(Print &output) const {
  output.print("INFO transport=");
  output.println(name());
  output.println("INFO bt_mode=mock");
  output.println("INFO connected=false");
}

const char *MockControllerTransport::name() const { return CONTROL_TRANSPORT; }
