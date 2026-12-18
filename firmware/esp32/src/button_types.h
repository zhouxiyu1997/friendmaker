#pragma once

#include <stdint.h>

enum class ControllerButton : uint8_t {
  A,
  B,
  X,
  Y,
  L,
  R,
  ZL,
  ZR,
  Plus,
  Minus,
  Home,
  Capture,
  LStick,
  RStick,
  DpadUp,
  DpadDown,
  DpadLeft,
  DpadRight,
};

enum class MoveMode : uint8_t {
  Discrete = 0,
  Diagonal = 1,
  Hold = 2,
};

enum class PolyDirection : uint8_t {
  U = 0,
  D = 1,
  L = 2,
  R = 3,
  UR = 4,
  UL = 5,
  DR = 6,
  DL = 7,
};

struct PolySegment {
  PolyDirection dir = PolyDirection::R;
  uint16_t steps = 0;
};

enum class BtProfileMode : uint8_t {
  Auto = 0,
  Standard = 1,
  Lite = 2,
  Switch2 = 3,
};

inline uint32_t controllerButtonMask(ControllerButton button) {
  switch (button) {
    case ControllerButton::A:
      return 1ul << 0;
    case ControllerButton::B:
      return 1ul << 1;
    case ControllerButton::X:
      return 1ul << 2;
    case ControllerButton::Y:
      return 1ul << 3;
    case ControllerButton::L:
      return 1ul << 4;
    case ControllerButton::R:
      return 1ul << 5;
    case ControllerButton::ZL:
      return 1ul << 6;
    case ControllerButton::ZR:
      return 1ul << 7;
    case ControllerButton::Plus:
      return 1ul << 8;
    case ControllerButton::Minus:
      return 1ul << 9;
    case ControllerButton::Home:
      return 1ul << 10;
    case ControllerButton::Capture:
      return 1ul << 11;
    case ControllerButton::LStick:
      return 1ul << 12;
    case ControllerButton::RStick:
      return 1ul << 13;
    case ControllerButton::DpadUp:
      return 1ul << 14;
    case ControllerButton::DpadDown:
      return 1ul << 15;
    case ControllerButton::DpadLeft:
      return 1ul << 16;
    case ControllerButton::DpadRight:
      return 1ul << 17;
    default:
      return 0;
  }
}

inline uint32_t polyDirectionMask(PolyDirection dir) {
  switch (dir) {
    case PolyDirection::U:
      return controllerButtonMask(ControllerButton::DpadUp);
    case PolyDirection::D:
      return controllerButtonMask(ControllerButton::DpadDown);
    case PolyDirection::L:
      return controllerButtonMask(ControllerButton::DpadLeft);
    case PolyDirection::R:
      return controllerButtonMask(ControllerButton::DpadRight);
    case PolyDirection::UR:
      return controllerButtonMask(ControllerButton::DpadUp) |
             controllerButtonMask(ControllerButton::DpadRight);
    case PolyDirection::UL:
      return controllerButtonMask(ControllerButton::DpadUp) |
             controllerButtonMask(ControllerButton::DpadLeft);
    case PolyDirection::DR:
      return controllerButtonMask(ControllerButton::DpadDown) |
             controllerButtonMask(ControllerButton::DpadRight);
    case PolyDirection::DL:
      return controllerButtonMask(ControllerButton::DpadDown) |
             controllerButtonMask(ControllerButton::DpadLeft);
    default:
      return 0;
  }
}

inline const char *controllerButtonName(ControllerButton button) {
  switch (button) {
    case ControllerButton::A:
      return "A";
    case ControllerButton::B:
      return "B";
    case ControllerButton::X:
      return "X";
    case ControllerButton::Y:
      return "Y";
    case ControllerButton::L:
      return "L";
    case ControllerButton::R:
      return "R";
    case ControllerButton::ZL:
      return "ZL";
    case ControllerButton::ZR:
      return "ZR";
    case ControllerButton::Plus:
      return "PLUS";
    case ControllerButton::Minus:
      return "MINUS";
    case ControllerButton::Home:
      return "HOME";
    case ControllerButton::Capture:
      return "CAPTURE";
    case ControllerButton::LStick:
      return "LS";
    case ControllerButton::RStick:
      return "RS";
    case ControllerButton::DpadUp:
      return "DUP";
    case ControllerButton::DpadDown:
      return "DDOWN";
    case ControllerButton::DpadLeft:
      return "DLEFT";
    case ControllerButton::DpadRight:
      return "DRIGHT";
    default:
      return "?";
  }
}

inline const char *btProfileModeName(BtProfileMode mode) {
  switch (mode) {
    case BtProfileMode::Standard:
      return "standard";
    case BtProfileMode::Lite:
      return "lite";
    case BtProfileMode::Switch2:
      return "switch2";
    case BtProfileMode::Auto:
    default:
      return "auto";
  }
}
