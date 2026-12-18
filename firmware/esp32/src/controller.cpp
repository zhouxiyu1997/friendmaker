#include "controller.h"

#include <math.h>

#include "config.h"

namespace {

struct HsvColor {
  float hue;
  float saturation;
  float value;
};

int clampPaletteSlotIndex(int index) {
  if (index < 0) {
    return 0;
  }
  if (index >= COLOR_PALETTE_SLOT_COUNT) {
    return COLOR_PALETTE_SLOT_COUNT - 1;
  }
  return index;
}

uint8_t clampBasicColorRow(int row) {
  if (row < 0) return 0;
  if (row >= BASIC_COLOR_GRID_ROWS) return BASIC_COLOR_GRID_ROWS - 1;
  return static_cast<uint8_t>(row);
}

uint8_t clampBasicColorCol(int col) {
  if (col < 0) return 0;
  if (col >= BASIC_COLOR_GRID_COLS) return BASIC_COLOR_GRID_COLS - 1;
  return static_cast<uint8_t>(col);
}

int basicColorDelta(uint8_t currentValue, uint8_t targetValue) {
  return static_cast<int>(targetValue) - static_cast<int>(currentValue);
}

uint8_t scaleChannelToSteps(float value, uint8_t steps) {
  if (steps == 0) {
    return 0;
  }
  const float clamped = value < 0.0f ? 0.0f : (value > 1.0f ? 1.0f : value);
  return static_cast<uint8_t>(roundf(clamped * steps));
}

HsvColor rgbToHsv(uint8_t red, uint8_t green, uint8_t blue) {
  const float r = static_cast<float>(red) / 255.0f;
  const float g = static_cast<float>(green) / 255.0f;
  const float b = static_cast<float>(blue) / 255.0f;

  const float maxChannel = fmaxf(r, fmaxf(g, b));
  const float minChannel = fminf(r, fminf(g, b));
  const float delta = maxChannel - minChannel;

  float hue = 0.0f;
  if (delta > 0.0f) {
    if (maxChannel == r) {
      hue = 60.0f * fmodf(((g - b) / delta), 6.0f);
    } else if (maxChannel == g) {
      hue = 60.0f * (((b - r) / delta) + 2.0f);
    } else {
      hue = 60.0f * (((r - g) / delta) + 4.0f);
    }
  }
  if (hue < 0.0f) {
    hue += 360.0f;
  }

  return {
      hue,
      maxChannel <= 0.0f ? 0.0f : delta / maxChannel,
      maxChannel,
  };
}

}  // namespace

SwitchController::SwitchController(ControllerTransport &transport) : transport_(transport) {}

bool SwitchController::checkAbortTrampoline(void *ctx) {
  return static_cast<const SwitchController *>(ctx)->abortRequested_;
}

void SwitchController::begin() {
  transport_.setAbortCheck(&SwitchController::checkAbortTrampoline, this);
  transport_.begin();
  resetBasicPaletteTracking();
}

void SwitchController::configureInputTiming(
    uint16_t buttonPressMs, uint16_t inputDelayMs, uint16_t homeMs) {
  buttonPressMs_ = buttonPressMs;
  inputDelayMs_ = inputDelayMs;
  homeMs_ = homeMs;
}

void SwitchController::configureTiming(
    uint16_t pressMs,
    uint16_t delayMs,
    bool hasMenuTiming,
    uint16_t menuPressMs,
    uint16_t menuDelayMs) {
  buttonPressMs_ = pressMs;
  inputDelayMs_ = delayMs;
  if (hasMenuTiming) {
    menuPressMs_ = menuPressMs;
    menuDelayMs_ = menuDelayMs;
  }
}

bool SwitchController::waitUntilReady() {
  if (abortRequested_) {
    return false;
  }
  if (!paused_) {
    return true;
  }
  // Release any held button/stick immediately when entering paused state.
  transport_.releaseAll(0);
  while (paused_) {
    if (abortRequested_) {
      return false;
    }
    vTaskDelay(pdMS_TO_TICKS(5));
  }
  return !abortRequested_;
}

bool SwitchController::waitAbortableMs(uint16_t durationMs) {
  if (durationMs == 0) {
    return !abortRequested_;
  }
  uint32_t startMs = millis();
  while (true) {
    if (abortRequested_) {
      return false;
    }
    if (paused_) {
      const uint32_t pauseStartMs = millis();
      if (!waitUntilReady()) {
        return false;
      }
      startMs += millis() - pauseStartMs;
      continue;
    }
    const uint32_t elapsed = millis() - startMs;
    if (elapsed >= durationMs) break;
    const uint32_t rem = durationMs - elapsed;
    vTaskDelay(pdMS_TO_TICKS(rem > 5 ? 5 : rem));
  }
  return !abortRequested_;
}

bool SwitchController::pressPaletteMenuButton(ControllerButton button) {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.pressButtonReliable(button, menuPressMs_, menuDelayMs_);
}

bool SwitchController::openPaletteSlot(int slotIndex) {
  // 1. Y opens the right-side palette selector.
  if (!pressPaletteMenuButton(ControllerButton::Y)) {
    return false;
  }
  if (!waitAbortableMs(COLOR_PALETTE_MENU_OPEN_SETTLE_MS)) {
    return false;
  }

  // 2. Fast deterministic bottom-clamp hold (550ms instead of 18x 255ms = 4.6s!).
  if (!waitUntilReady()) {
    return false;
  }
  if (!transport_.pressButtonReliable(
          ControllerButton::DpadDown, COLOR_PALETTE_RESET_BOTTOM_HOLD_MS, menuDelayMs_)) {
    return false;
  }

  // 3. Step up discretely from bottom slot (8) to requested slotIndex.
  for (int step = 0; step < (COLOR_PALETTE_SLOT_COUNT - 1 - slotIndex); step += 1) {
    if (!pressPaletteMenuButton(ControllerButton::DpadUp)) {
      return false;
    }
  }
  return true;
}

bool SwitchController::moveHome() {
  if (!waitUntilReady()) {
    return false;
  }
  if (!transport_.moveDirection(-1, 0, homeMs_, inputDelayMs_)) {
    return false;
  }
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.moveDirection(0, -1, homeMs_, inputDelayMs_);
}

bool SwitchController::moveCursor(int dx, int dy, MoveMode mode) {
  if (!waitUntilReady()) {
    return false;
  }
  if (dx == 0 && dy == 0) {
    return true;
  }

  const ControllerButton horizontalButton =
      dx < 0 ? ControllerButton::DpadLeft : ControllerButton::DpadRight;
  const ControllerButton verticalButton =
      dy < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown;

  int remX = abs(dx);
  int remY = abs(dy);

  if (mode == MoveMode::Diagonal && remX > 0 && remY > 0) {
    const int diagSteps = remX < remY ? remX : remY;
    const uint32_t diagMask =
        controllerButtonMask(horizontalButton) | controllerButtonMask(verticalButton);
    for (int i = 0; i < diagSteps; ++i) {
      if (!waitUntilReady()) {
        return false;
      }
      if (!transport_.pressButtons(diagMask, buttonPressMs_, inputDelayMs_)) {
        return false;
      }
    }
    remX -= diagSteps;
    remY -= diagSteps;
  }

  auto moveAxis = [&](ControllerButton btn, int steps) -> bool {
    if (steps <= 0) {
      return true;
    }
    if (mode == MoveMode::Hold && steps >= HOLD_MOVE_MIN_STEPS) {
      if (!waitUntilReady()) {
        return false;
      }
      const uint32_t holdMs = static_cast<uint32_t>(HOLD_MOVE_INITIAL_DELAY_MS) +
                              static_cast<uint32_t>(steps - 1) * HOLD_MOVE_PER_STEP_MS;
      const uint16_t clampedHold = holdMs > 60000u ? 60000u : static_cast<uint16_t>(holdMs);
      return transport_.pressButton(btn, clampedHold, inputDelayMs_);
    }
    for (int index = 0; index < steps; index += 1) {
      if (!waitUntilReady()) {
        return false;
      }
      if (!transport_.pressButton(btn, buttonPressMs_, inputDelayMs_)) {
        return false;
      }
    }
    return true;
  };

  if (!moveAxis(horizontalButton, remX)) {
    return false;
  }
  return moveAxis(verticalButton, remY);
}

bool SwitchController::moveStick(int x, int y, uint16_t holdMs) {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.moveDirection(x, y, holdMs, inputDelayMs_);
}

bool SwitchController::drawStroke() {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.pressButton(ControllerButton::A, buttonPressMs_, inputDelayMs_);
}

bool SwitchController::drawLine(int dx, int dy, uint8_t stride) {
  if (!waitUntilReady()) {
    return false;
  }

  const bool horizontal = dx != 0;
  const int steps = abs(horizontal ? dx : dy);
  if (steps == 0) {
    return false;
  }

  const ControllerButton directionButton = horizontal
      ? (dx < 0 ? ControllerButton::DpadLeft : ControllerButton::DpadRight)
      : (dy < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown);
  const uint32_t aMask = controllerButtonMask(ControllerButton::A);
  const uint32_t comboMask = aMask | controllerButtonMask(directionButton);

  // A legacy script can request separate stamps even with the 1px brush.
  // Generated continuous strokes omit stride and keep the fast held-A path.
  if (stride > 1 && steps % stride == 0) {
    if (!drawStroke()) return false;
    for (int step = 1; step <= steps; ++step) {
      if (!waitUntilReady() ||
          !transport_.pressButton(directionButton, buttonPressMs_, inputDelayMs_)) {
        return false;
      }
      if (step % stride == 0 && !drawStroke()) return false;
    }
    return true;
  }

  // Stamp start pixel with A held continuously.
  if (!transport_.setHeldState(aMask, 0, 0, buttonPressMs_)) {
    transport_.releaseAll(0);
    return false;
  }

  for (int step = 0; step < steps; step += 1) {
    if (paused_ || abortRequested_) {
      transport_.releaseAll(0);
      if (!waitUntilReady()) {
        return false;
      }
      if (!transport_.setHeldState(aMask, 0, 0, buttonPressMs_)) {
        transport_.releaseAll(0);
        return false;
      }
    }
    if (!transport_.setHeldState(comboMask, 0, 0, buttonPressMs_)) {
      transport_.releaseAll(0);
      return false;
    }
    if (!transport_.setHeldState(aMask, 0, 0, inputDelayMs_)) {
      transport_.releaseAll(0);
      return false;
    }
  }

  return transport_.releaseAll(inputDelayMs_);
}

bool SwitchController::drawPolyline(const PolySegment *segments, uint8_t count) {
  if (segments == nullptr || count == 0) {
    return false;
  }
  if (!waitUntilReady()) {
    return false;
  }

  const uint32_t aMask = controllerButtonMask(ControllerButton::A);
  if (!transport_.setHeldState(aMask, 0, 0, buttonPressMs_)) {
    transport_.releaseAll(0);
    return false;
  }

  for (uint8_t segIdx = 0; segIdx < count; ++segIdx) {
    const uint32_t comboMask = aMask | polyDirectionMask(segments[segIdx].dir);
    for (uint16_t step = 0; step < segments[segIdx].steps; ++step) {
      if (paused_ || abortRequested_) {
        transport_.releaseAll(0);
        if (!waitUntilReady()) {
          return false;
        }
        if (!transport_.setHeldState(aMask, 0, 0, buttonPressMs_)) {
          transport_.releaseAll(0);
          return false;
        }
      }
      if (!transport_.setHeldState(comboMask, 0, 0, buttonPressMs_)) {
        transport_.releaseAll(0);
        return false;
      }
      if (!transport_.setHeldState(aMask, 0, 0, inputDelayMs_)) {
        transport_.releaseAll(0);
        return false;
      }
    }
  }

  return transport_.releaseAll(inputDelayMs_);
}

bool SwitchController::executeBucketFill(
    uint16_t switchSettleMs,
    uint16_t fillSettleMs,
    uint16_t returnSettleMs,
    bool useSubmenu) {
  if (!waitUntilReady()) {
    return false;
  }

  // Hardware-safe atomic Bucket Fill sequence (never move cursor or open Y palette
  // while Bucket is active, avoiding Switch 1/2 Bucket cursor/UI lag):
  // 1. From canvas (active Brush [8] at seed): X -> LEFT (focus Bucket [7]) ->
  //    optional X (submenu solid fill default (0,0)) -> A (select Bucket) -> settle.
  if (!pressPaletteMenuButton(ControllerButton::X) ||
      !pressPaletteMenuButton(ControllerButton::DpadLeft)) {
    transport_.releaseAll(0);
    return false;
  }
  if (useSubmenu && !pressPaletteMenuButton(ControllerButton::X)) {
    transport_.releaseAll(0);
    return false;
  }
  if (!pressPaletteMenuButton(ControllerButton::A) || !waitAbortableMs(switchSettleMs)) {
    transport_.releaseAll(0);
    return false;
  }

  // 2. Execute flood fill: reliable 100ms A tap -> wait fillSettleMs.
  if (!waitUntilReady()) {
    return false;
  }
  if (!transport_.pressButtonReliable(ControllerButton::A, FILL_ACTION_PRESS_MS, menuDelayMs_) ||
      !waitAbortableMs(fillSettleMs)) {
    transport_.releaseAll(0);
    return false;
  }

  // 3. Immediately return to Brush [8]: X -> RIGHT -> A -> wait returnSettleMs.
  if (!pressPaletteMenuButton(ControllerButton::X) ||
      !pressPaletteMenuButton(ControllerButton::DpadRight) ||
      !pressPaletteMenuButton(ControllerButton::A) ||
      !waitAbortableMs(returnSettleMs)) {
    transport_.releaseAll(0);
    return false;
  }

  return true;
}

bool SwitchController::pressButton(ControllerButton button) {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.pressButton(button, buttonPressMs_, inputDelayMs_);
}

bool SwitchController::holdButton(ControllerButton button, uint16_t holdMs) {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.pressButton(button, holdMs, inputDelayMs_);
}

bool SwitchController::tapButton(ControllerButton button, uint16_t count) {
  for (uint16_t step = 0; step < count; step += 1) {
    if (!waitUntilReady()) {
      return false;
    }
    if (!transport_.pressButton(button, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }
  return true;
}

bool SwitchController::pressButtons(uint32_t buttonsMask) {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.pressButtons(buttonsMask, buttonPressMs_, inputDelayMs_);
}

void SwitchController::resetBasicPaletteTracking() {
  for (uint8_t slot = 0; slot < COLOR_PALETTE_SLOT_COUNT; slot += 1) {
    basicPaletteSlotRows_[slot] = BASIC_COLOR_INITIAL_SLOT_ROWS[slot];
    basicPaletteSlotCols_[slot] = BASIC_COLOR_INITIAL_SLOT_COLS[slot];
  }
  basicPaletteTrackingReady_ = true;
}

bool SwitchController::selectColor(int index) {
  const int slotIndex = clampPaletteSlotIndex(index);
  if (!openPaletteSlot(slotIndex)) {
    return false;
  }
  if (!pressPaletteMenuButton(ControllerButton::A) ||
      !pressPaletteMenuButton(ControllerButton::B)) {
    return false;
  }
  return waitAbortableMs(inputDelayMs_);
}

bool SwitchController::configurePaletteSlot(int index, uint8_t red, uint8_t green, uint8_t blue) {
  const int slotIndex = clampPaletteSlotIndex(index);
  const HsvColor hsv = rgbToHsv(red, green, blue);
  const float hueRatio = hsv.hue <= 0.0f ? 0.0f : ((360.0f - hsv.hue) / 360.0f);
  const uint8_t saturationSteps =
      scaleChannelToSteps(hsv.saturation, COLOR_PALETTE_EDITOR_SATURATION_STEP_COUNT);
  // Pure grayscale (saturation == 0): hue is visually irrelevant, so skip hue reset + ZR taps!
  const bool isGrayscale = (saturationSteps == 0);
  const uint8_t hueSteps = isGrayscale
      ? 0u
      : static_cast<uint8_t>(roundf(hueRatio * COLOR_PALETTE_EDITOR_HUE_STEP_COUNT));
  const uint8_t valueDropSteps =
      scaleChannelToSteps(1.0f - hsv.value, COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT);

  if (!openPaletteSlot(slotIndex)) {
    return false;
  }

  // Enter palette editor and switch to custom-color tab (R).
  if (!pressPaletteMenuButton(ControllerButton::Y)) {
    return false;
  }
  if (!waitAbortableMs(COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS)) {
    return false;
  }
  if (!pressPaletteMenuButton(ControllerButton::R)) {
    return false;
  }
  if (!waitAbortableMs(BASIC_COLOR_TAB_SETTLE_MS)) {
    return false;
  }

  // Reset value to top (stick Up 1500ms).
  if (!waitUntilReady()) {
    return false;
  }
  if (!transport_.moveDirection(0, -1, COLOR_PALETTE_EDITOR_RESET_UP_HOLD_MS, inputDelayMs_)) {
    return false;
  }

  // Reset saturation to left (stick Left 3000ms), overlapping ZL hue reset when chromatic!
  if (!waitUntilReady()) {
    return false;
  }
  if (isGrayscale) {
    if (!transport_.moveDirection(-1, 0, COLOR_PALETTE_EDITOR_RESET_LEFT_HOLD_MS, inputDelayMs_)) {
      return false;
    }
  } else {
    const uint32_t zlMask = controllerButtonMask(ControllerButton::ZL);
    if (!transport_.setHeldState(zlMask, -1, 0, COLOR_PALETTE_EDITOR_RESET_LEFT_HOLD_MS, true)) {
      transport_.releaseAll(0);
      return false;
    }
    if (!transport_.releaseAll(COLOR_PALETTE_EDITOR_HUE_RESET_SETTLE_MS)) {
      return false;
    }
  }

  for (int step = 0; step < hueSteps; step += 1) {
    if (!waitUntilReady()) {
      return false;
    }
    if (!transport_.pressButton(ControllerButton::ZR, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  if (saturationSteps > 0) {
    if (!waitUntilReady()) {
      return false;
    }
    if (!transport_.moveDirection(
            1,
            0,
            static_cast<uint16_t>(saturationSteps) * COLOR_PALETTE_EDITOR_MOVE_STEP_MS,
            inputDelayMs_)) {
      return false;
    }
  }

  for (uint16_t step = 0; step < valueDropSteps; step += 1) {
    if (!waitUntilReady()) {
      return false;
    }
    if (!transport_.pressButton(ControllerButton::DpadDown, buttonPressMs_, inputDelayMs_)) {
      return false;
    }
  }

  if (!pressPaletteMenuButton(ControllerButton::B) ||
      !pressPaletteMenuButton(ControllerButton::A) ||
      !pressPaletteMenuButton(ControllerButton::B)) {
    return false;
  }
  return waitAbortableMs(inputDelayMs_);
}

bool SwitchController::configureBasicPaletteSlot(int index, uint8_t row, uint8_t col) {
  const int slotIndex = clampPaletteSlotIndex(index);
  const uint8_t targetRow = clampBasicColorRow(row);
  const uint8_t targetCol = clampBasicColorCol(col);
  const uint8_t currentRow = basicPaletteTrackingReady_ ? basicPaletteSlotRows_[slotIndex]
                                                        : BASIC_COLOR_INITIAL_SLOT_ROWS[slotIndex];
  const uint8_t currentCol = basicPaletteTrackingReady_ ? basicPaletteSlotCols_[slotIndex]
                                                        : BASIC_COLOR_INITIAL_SLOT_COLS[slotIndex];
  const int rowDelta = basicColorDelta(currentRow, targetRow);
  const int colDelta = basicColorDelta(currentCol, targetCol);

  if (!openPaletteSlot(slotIndex)) {
    return false;
  }

  if (!pressPaletteMenuButton(ControllerButton::Y)) {
    return false;
  }
  if (!waitAbortableMs(COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS)) {
    return false;
  }

  if (!pressPaletteMenuButton(ControllerButton::L)) {
    return false;
  }
  if (!waitAbortableMs(BASIC_COLOR_TAB_SETTLE_MS)) {
    return false;
  }

  const ControllerButton verticalButton =
      rowDelta < 0 ? ControllerButton::DpadUp : ControllerButton::DpadDown;
  const ControllerButton horizontalButton =
      colDelta < 0 ? ControllerButton::DpadLeft : ControllerButton::DpadRight;

  for (int step = 0; step < abs(rowDelta); step += 1) {
    if (!pressPaletteMenuButton(verticalButton)) {
      return false;
    }
  }

  for (int step = 0; step < abs(colDelta); step += 1) {
    if (!pressPaletteMenuButton(horizontalButton)) {
      return false;
    }
  }

  if (!pressPaletteMenuButton(ControllerButton::A)) {
    return false;
  }

  basicPaletteSlotRows_[slotIndex] = targetRow;
  basicPaletteSlotCols_[slotIndex] = targetCol;
  basicPaletteTrackingReady_ = true;
  return waitAbortableMs(inputDelayMs_);
}

bool SwitchController::waitMs(uint16_t durationMs) { return waitAbortableMs(durationMs); }

bool SwitchController::resetBluetooth(bool reconnectLastPeer) {
  if (!waitUntilReady()) {
    return false;
  }
  return transport_.resetConnection(reconnectLastPeer);
}

bool SwitchController::clearBluetoothPeer() { return transport_.clearStoredPeer(); }

bool SwitchController::setBluetoothProfile(BtProfileMode mode) {
  return transport_.setBtProfile(mode);
}

void SwitchController::setVerboseInputLogging(bool enabled) {
  transport_.setVerboseInputLogging(enabled);
}

void SwitchController::setQuietLogging(bool quiet) { transport_.setQuietLogging(quiet); }

void SwitchController::pause() {
  paused_ = true;
  transport_.releaseAll(0);
}

void SwitchController::resume() { paused_ = false; }

void SwitchController::requestAbort() {
  abortRequested_ = true;
  paused_ = false;
  transport_.releaseAll(0);
}

void SwitchController::clearAbort() { abortRequested_ = false; }

void SwitchController::end() {
  paused_ = false;
  abortRequested_ = false;
  transport_.releaseAll(0);
}

void SwitchController::serviceBackground(AsyncLogSink logSink, void *logCtx) {
  transport_.serviceBackground(logSink, logCtx);
}

BtTransportTelemetry SwitchController::getTelemetry() const { return transport_.getTelemetry(); }

void SwitchController::printTransportStatus(Print &output) const {
  transport_.printStatus(output);
}

const char *SwitchController::transportName() const { return transport_.name(); }
