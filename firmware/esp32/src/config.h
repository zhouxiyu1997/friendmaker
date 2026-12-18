#pragma once

#include <Arduino.h>

constexpr uint32_t SERIAL_BAUD_RATE = 115200;
constexpr uint32_t PROTO_V2_MAX_BAUD = 921600;
constexpr uint8_t PROTO_V2_VERSION = 2;
constexpr uint8_t PROTO_V2_WINDOW = 16;
constexpr uint8_t PROTO_V2_QUEUE_SIZE = 64;
constexpr uint16_t PROTO_V2_AUTO_REVERT_MS = 3000;
constexpr uint16_t PROTO_V2_BAUD_SWITCH_DELAY_MS = 15;
constexpr size_t UART_RX_BUFFER_SIZE = 4096;
constexpr size_t UART_TX_BUFFER_SIZE = 2048;

constexpr uint16_t HOME_DURATION_MS = 1800;
constexpr uint16_t CELL_MOVE_DURATION_MS = 80;
constexpr uint16_t INPUT_DELAY_MS = 100;
constexpr uint16_t BUTTON_PRESS_DURATION_MS = 100;
constexpr uint16_t TIMING_MIN_PRESS_MS = 16;
constexpr uint16_t TIMING_MAX_PRESS_MS = 1000;
constexpr uint16_t TIMING_MIN_DELAY_MS = 16;
constexpr uint16_t TIMING_MAX_DELAY_MS = 1000;
constexpr uint16_t TIMING_MIN_MENU_MS = 24;
constexpr uint16_t TIMING_MAX_MENU_MS = 500;
constexpr uint16_t HID_REPEAT_INTERVAL_MS = 16;
constexpr uint16_t HID_SEND_REPORT_TIMEOUT_MS = 400;

constexpr uint8_t COLOR_PALETTE_SLOT_COUNT = 9;
constexpr uint8_t COLOR_PALETTE_RESET_TO_BOTTOM_STEPS = 18;
constexpr uint16_t COLOR_PALETTE_RESET_BOTTOM_HOLD_MS = 550;
constexpr uint16_t COLOR_PALETTE_MENU_OPEN_SETTLE_MS = 160;
constexpr uint16_t COLOR_PALETTE_MENU_PRESS_DURATION_MS = 90;
constexpr uint16_t COLOR_PALETTE_MENU_INPUT_DELAY_MS = 150;
constexpr uint16_t COLOR_PALETTE_EDITOR_OPEN_SETTLE_MS = 160;
constexpr uint16_t COLOR_PALETTE_EDITOR_HUE_RESET_HOLD_MS = 2500;
constexpr uint16_t COLOR_PALETTE_EDITOR_HUE_STEP_COUNT = 200;
constexpr uint16_t COLOR_PALETTE_EDITOR_SATURATION_STEP_COUNT = 213;
constexpr uint16_t COLOR_PALETTE_EDITOR_VALUE_STEP_COUNT = 112;
constexpr uint16_t COLOR_PALETTE_EDITOR_RESET_UP_HOLD_MS = 1500;
constexpr uint16_t COLOR_PALETTE_EDITOR_RESET_LEFT_HOLD_MS = 3000;
constexpr uint16_t COLOR_PALETTE_EDITOR_MOVE_STEP_MS = 20;
constexpr uint16_t COLOR_PALETTE_EDITOR_HUE_RESET_SETTLE_MS = 250;

constexpr uint8_t BASIC_COLOR_GRID_ROWS = 7;
constexpr uint8_t BASIC_COLOR_GRID_COLS = 12;
constexpr uint16_t BASIC_COLOR_TAB_SETTLE_MS = 120;
constexpr uint8_t BASIC_COLOR_ANCHOR_ROW = 0;
constexpr uint8_t BASIC_COLOR_ANCHOR_COL = 0;
constexpr uint8_t BASIC_COLOR_INITIAL_SLOT_ROWS[COLOR_PALETTE_SLOT_COUNT] = {6, 0, 3, 3, 3, 3, 3, 3, 3};
constexpr uint8_t BASIC_COLOR_INITIAL_SLOT_COLS[COLOR_PALETTE_SLOT_COUNT] = {0, 0, 10, 9, 8, 6, 5, 2, 1};

// Calibrated continuous D-pad hold constants for opt-in `M dx dy H` (runs >= 10 cells).
constexpr uint16_t HOLD_MOVE_MIN_STEPS = 10;
constexpr uint16_t HOLD_MOVE_INITIAL_DELAY_MS = 220;
constexpr uint16_t HOLD_MOVE_PER_STEP_MS = 17;

// Atomic lag-safe Bucket Fill (`FILL`) defaults and bounds.
constexpr uint16_t FILL_DEFAULT_SWITCH_SETTLE_MS = 650;
constexpr uint16_t FILL_DEFAULT_ACTION_SETTLE_MS = 600;
constexpr uint16_t FILL_DEFAULT_RETURN_SETTLE_MS = 650;
constexpr uint16_t FILL_ACTION_PRESS_MS = 100;
constexpr uint16_t FILL_MIN_SETTLE_MS = 100;
constexpr uint16_t FILL_MAX_SWITCH_SETTLE_MS = 3000;
constexpr uint16_t FILL_MAX_ACTION_SETTLE_MS = 5000;
constexpr uint16_t FILL_MAX_RETURN_SETTLE_MS = 3000;

constexpr char FIRMWARE_NAME[] = "switch-auto-draw";
constexpr char BOARD_FAMILY[] = "esp32-classic";
constexpr char BT_DEVICE_NAME[] = "Pro Controller";
constexpr char BT_DEVICE_PROVIDER[] = "Nintendo";
constexpr char BT_DEVICE_DESCRIPTION[] = "Gamepad";
constexpr uint8_t BT_PAIR_PIN_LENGTH = 4;
constexpr char BT_PAIR_PIN[] = "1234";
constexpr uint8_t GAMEPAD_REPORT_ID = 1;

#if defined(SWITCH_AUTO_DRAW_USE_CLASSIC_BT)
constexpr char CONTROL_TRANSPORT[] = "classic-bt-uartswitchcon";
constexpr bool USE_MOCK_CONTROLLER = false;
#else
constexpr char CONTROL_TRANSPORT[] = "mock-classic-bt";
constexpr bool USE_MOCK_CONTROLLER = true;
#endif
