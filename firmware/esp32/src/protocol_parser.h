#pragma once

#include <stddef.h>
#include <stdint.h>

#include "button_types.h"

constexpr size_t kMaxPolySegments = 32;
constexpr uint16_t kMaxPolyTotalSteps = 512;
constexpr size_t kMaxCommandTextLen = 512;

enum class CommandKind : uint8_t {
  Noop = 0,
  Info,
  Hello,
  ProtoV2,
  BtReset,
  BtClearPeer,
  BtProfile,
  BtDebug,
  CfgInput,
  Timing,
  Home,
  DrawPoint,
  ComboLR,
  PressButton,
  Pause,
  Resume,
  End,
  MoveCursor,
  Stick,
  DrawLine,
  DrawPoly,
  Fill,
  HoldButton,
  TapButton,
  PaletteConfig,
  BasicColorReset,
  BasicColorConfig,
  SelectColor,
  Wait,
};

struct ParsedCommand {
  CommandKind kind = CommandKind::Noop;
  // Scalar parameters (reused cleanly across command kinds to keep queue item compact)
  int32_t a = 0;       // dx, x, slot, pressMs, waitMs, baud, count
  int32_t b = 0;       // dy, y, row, delayMs, quiet, holdMs
  int32_t c = 0;       // stride, col, homeMs, menuPressMs, blue
  int32_t d = 0;       // menuDelayMs
  uint8_t r = 0;
  uint8_t g = 0;
  uint8_t blue = 0;
  bool flag = false;   // reconnectLastPeer, hasMenuTiming, debugEnabled
  ControllerButton button = ControllerButton::A;
  MoveMode moveMode = MoveMode::Discrete;
  BtProfileMode btProfile = BtProfileMode::Auto;
  uint8_t polyCount = 0;
  PolySegment poly[kMaxPolySegments] = {};
};

struct SequencedLineView {
  char sessionHex[9] = {};
  uint32_t sessionId = 0;
  uint32_t sequence = 0;
  const char *commandPtr = nullptr;
  size_t commandLen = 0;
};

enum class SeqLineParseResult : uint8_t {
  NotSequenced = 0,  // Does not begin with "SEQ"
  Valid = 1,
  Malformed = 2,     // Begins with "SEQ" but invalid syntax -> MUST NOT fall back to raw!
};

// Strict integer/hex parsers (no silent 0 on garbage!).
bool parseStrictInt32(const char *str, size_t len, int32_t &out);
bool parseStrictUint32(const char *str, size_t len, uint32_t &out);
bool parseStrictHexU32(const char *str, size_t len, uint32_t &out);
bool parseStrictHexColor(const char *str, size_t len, uint8_t &r, uint8_t &g, uint8_t &b);

// Parses a v1 line for `SEQ <8hex> <seq> <cmd>`.
SeqLineParseResult parseSequencedLine(const char *line, size_t len, SequencedLineView &out);

// Parses a canonical command string (trimmed, no trailing \r\n) into ParsedCommand.
// Sets errorOut to a short static reason string on failure.
bool parseCanonicalCommand(
    const char *text, size_t len, ParsedCommand &cmdOut, const char *&errorOut);
