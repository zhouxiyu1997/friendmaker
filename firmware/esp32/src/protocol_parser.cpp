#include "protocol_parser.h"

#include <limits.h>
#include <string.h>

namespace {

struct Slice {
  const char *ptr;
  size_t len;

  Slice() : ptr(nullptr), len(0) {}
  Slice(const char *p, size_t l) : ptr(p), len(l) {}

  bool empty() const { return len == 0; }
  bool equals(const char *lit) const {
    const size_t litLen = strlen(lit);
    return len == litLen && memcmp(ptr, lit, litLen) == 0;
  }
  bool equalsIgnoreCase(const char *lit) const {
    const size_t litLen = strlen(lit);
    if (len != litLen) {
      return false;
    }
    for (size_t i = 0; i < len; ++i) {
      char a = ptr[i];
      char b = lit[i];
      if (a >= 'a' && a <= 'z') a = static_cast<char>(a - 'a' + 'A');
      if (b >= 'a' && b <= 'z') b = static_cast<char>(b - 'a' + 'A');
      if (a != b) return false;
    }
    return true;
  }
};

inline bool isSpace(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

Slice trimSlice(const char *str, size_t len) {
  if (str == nullptr) {
    return {nullptr, 0};
  }
  size_t start = 0;
  while (start < len && isSpace(str[start])) {
    ++start;
  }
  size_t end = len;
  while (end > start && isSpace(str[end - 1])) {
    --end;
  }
  return {str + start, end - start};
}

// Splits a slice by single or multiple ASCII spaces/tabs into up to maxTokens tokens.
// Returns total token count; if > maxTokens, returns maxTokens + 1.
size_t tokenize(Slice input, Slice *tokens, size_t maxTokens) {
  size_t count = 0;
  size_t i = 0;
  while (i < input.len) {
    while (i < input.len && (input.ptr[i] == ' ' || input.ptr[i] == '\t')) {
      ++i;
    }
    if (i >= input.len) {
      break;
    }
    const size_t start = i;
    while (i < input.len && input.ptr[i] != ' ' && input.ptr[i] != '\t') {
      ++i;
    }
    if (count < maxTokens) {
      tokens[count] = {input.ptr + start, i - start};
    }
    ++count;
    if (count > maxTokens) {
      return count;
    }
  }
  return count;
}

int hexDigitValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

bool parseButtonSlice(Slice tok, ControllerButton &out) {
  if (tok.equals("A")) { out = ControllerButton::A; return true; }
  if (tok.equals("B")) { out = ControllerButton::B; return true; }
  if (tok.equals("X")) { out = ControllerButton::X; return true; }
  if (tok.equals("Y")) { out = ControllerButton::Y; return true; }
  if (tok.equals("L")) { out = ControllerButton::L; return true; }
  if (tok.equals("R")) { out = ControllerButton::R; return true; }
  if (tok.equals("ZL")) { out = ControllerButton::ZL; return true; }
  if (tok.equals("ZR")) { out = ControllerButton::ZR; return true; }
  if (tok.equals("+") || tok.equals("PLUS")) { out = ControllerButton::Plus; return true; }
  if (tok.equals("-") || tok.equals("MINUS")) { out = ControllerButton::Minus; return true; }
  if (tok.equals("HOME")) { out = ControllerButton::Home; return true; }
  if (tok.equals("CAPTURE") || tok.equals("CAP")) { out = ControllerButton::Capture; return true; }
  if (tok.equals("LS") || tok.equals("L3")) { out = ControllerButton::LStick; return true; }
  if (tok.equals("RS") || tok.equals("R3")) { out = ControllerButton::RStick; return true; }
  if (tok.equals("DUP") || tok.equals("UP")) { out = ControllerButton::DpadUp; return true; }
  if (tok.equals("DDOWN") || tok.equals("DOWN")) { out = ControllerButton::DpadDown; return true; }
  if (tok.equals("DLEFT") || tok.equals("LEFT")) { out = ControllerButton::DpadLeft; return true; }
  if (tok.equals("DRIGHT") || tok.equals("RIGHT")) { out = ControllerButton::DpadRight; return true; }
  return false;
}

bool parsePolyToken(Slice tok, PolySegment &segOut) {
  if (tok.len < 2) {
    return false;
  }
  size_t numStart = 1;
  const char c0 = tok.ptr[0];
  const char c1 = tok.ptr[1];
  if (tok.len >= 3 && (c0 == 'U' || c0 == 'D') && (c1 == 'R' || c1 == 'L')) {
    numStart = 2;
    if (c0 == 'U' && c1 == 'R') segOut.dir = PolyDirection::UR;
    else if (c0 == 'U' && c1 == 'L') segOut.dir = PolyDirection::UL;
    else if (c0 == 'D' && c1 == 'R') segOut.dir = PolyDirection::DR;
    else segOut.dir = PolyDirection::DL;
  } else if (c0 == 'U') {
    segOut.dir = PolyDirection::U;
  } else if (c0 == 'D') {
    segOut.dir = PolyDirection::D;
  } else if (c0 == 'L') {
    segOut.dir = PolyDirection::L;
  } else if (c0 == 'R') {
    segOut.dir = PolyDirection::R;
  } else {
    return false;
  }

  uint32_t steps = 0;
  if (!parseStrictUint32(tok.ptr + numStart, tok.len - numStart, steps)) {
    return false;
  }
  if (steps == 0 || steps > kMaxPolyTotalSteps) {
    return false;
  }
  segOut.steps = static_cast<uint16_t>(steps);
  return true;
}

int32_t clampI32(int32_t v, int32_t lo, int32_t hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

}  // namespace

bool parseStrictUint32(const char *str, size_t len, uint32_t &out) {
  if (str == nullptr || len == 0) {
    return false;
  }
  uint32_t acc = 0;
  for (size_t i = 0; i < len; ++i) {
    const char c = str[i];
    if (c < '0' || c > '9') {
      return false;
    }
    const uint32_t digit = static_cast<uint32_t>(c - '0');
    if (acc > (UINT32_MAX - digit) / 10u) {
      return false;
    }
    acc = acc * 10u + digit;
  }
  out = acc;
  return true;
}

bool parseStrictInt32(const char *str, size_t len, int32_t &out) {
  if (str == nullptr || len == 0) {
    return false;
  }
  size_t idx = 0;
  bool negative = false;
  if (str[0] == '-') {
    negative = true;
    idx = 1;
  } else if (str[0] == '+') {
    idx = 1;
  }
  if (idx >= len) {
    return false;
  }
  uint32_t mag = 0;
  if (!parseStrictUint32(str + idx, len - idx, mag)) {
    return false;
  }
  if (negative) {
    constexpr uint32_t kMinMag = 2147483648u;
    if (mag > kMinMag) {
      return false;
    }
    out = (mag == kMinMag) ? INT32_MIN : -static_cast<int32_t>(mag);
  } else {
    if (mag > static_cast<uint32_t>(INT32_MAX)) {
      return false;
    }
    out = static_cast<int32_t>(mag);
  }
  return true;
}

bool parseStrictHexU32(const char *str, size_t len, uint32_t &out) {
  if (str == nullptr || len == 0 || len > 8) {
    return false;
  }
  uint32_t acc = 0;
  for (size_t i = 0; i < len; ++i) {
    const int d = hexDigitValue(str[i]);
    if (d < 0) {
      return false;
    }
    acc = (acc << 4) | static_cast<uint32_t>(d);
  }
  out = acc;
  return true;
}

bool parseStrictHexColor(const char *str, size_t len, uint8_t &r, uint8_t &g, uint8_t &b) {
  Slice s = trimSlice(str, len);
  if (s.len == 7 && s.ptr[0] == '#') {
    s.ptr += 1;
    s.len -= 1;
  }
  if (s.len != 6) {
    return false;
  }
  uint32_t rgb = 0;
  if (!parseStrictHexU32(s.ptr, 6, rgb)) {
    return false;
  }
  r = static_cast<uint8_t>((rgb >> 16) & 0xFFu);
  g = static_cast<uint8_t>((rgb >> 8) & 0xFFu);
  b = static_cast<uint8_t>(rgb & 0xFFu);
  return true;
}

SeqLineParseResult parseSequencedLine(const char *line, size_t len, SequencedLineView &out) {
  const Slice trimmed = trimSlice(line, len);
  if (trimmed.len < 3 || memcmp(trimmed.ptr, "SEQ", 3) != 0) {
    return SeqLineParseResult::NotSequenced;
  }
  if (trimmed.len == 3) {
    return SeqLineParseResult::Malformed;
  }
  if (trimmed.ptr[3] != ' ' && trimmed.ptr[3] != '\t') {
    return SeqLineParseResult::NotSequenced;
  }

  // Extract session token, seq token, and remainder command.
  size_t i = 3;
  while (i < trimmed.len && (trimmed.ptr[i] == ' ' || trimmed.ptr[i] == '\t')) ++i;
  const size_t sidStart = i;
  while (i < trimmed.len && trimmed.ptr[i] != ' ' && trimmed.ptr[i] != '\t') ++i;
  const size_t sidLen = i - sidStart;

  while (i < trimmed.len && (trimmed.ptr[i] == ' ' || trimmed.ptr[i] == '\t')) ++i;
  const size_t seqStart = i;
  while (i < trimmed.len && trimmed.ptr[i] != ' ' && trimmed.ptr[i] != '\t') ++i;
  const size_t seqLen = i - seqStart;

  while (i < trimmed.len && (trimmed.ptr[i] == ' ' || trimmed.ptr[i] == '\t')) ++i;
  const size_t cmdStart = i;
  const size_t cmdLen = trimmed.len - cmdStart;

  if (sidLen != 8 || seqLen == 0 || cmdLen == 0) {
    return SeqLineParseResult::Malformed;
  }

  uint32_t sessionId = 0;
  if (!parseStrictHexU32(trimmed.ptr + sidStart, 8, sessionId)) {
    return SeqLineParseResult::Malformed;
  }

  uint32_t sequence = 0;
  if (!parseStrictUint32(trimmed.ptr + seqStart, seqLen, sequence) || sequence == 0) {
    return SeqLineParseResult::Malformed;
  }

  for (size_t k = 0; k < 8; ++k) {
    char c = trimmed.ptr[sidStart + k];
    if (c >= 'A' && c <= 'F') c = static_cast<char>(c - 'A' + 'a');
    out.sessionHex[k] = c;
  }
  out.sessionHex[8] = '\0';
  out.sessionId = sessionId;
  out.sequence = sequence;
  out.commandPtr = trimmed.ptr + cmdStart;
  out.commandLen = cmdLen;
  return SeqLineParseResult::Valid;
}

bool parseCanonicalCommand(
    const char *text, size_t len, ParsedCommand &cmdOut, const char *&errorOut) {
  cmdOut = ParsedCommand{};
  errorOut = nullptr;

  const Slice line = trimSlice(text, len);
  if (line.empty()) {
    cmdOut.kind = CommandKind::Noop;
    return true;
  }

  Slice tok[kMaxPolySegments + 2];
  const size_t n = tokenize(line, tok, kMaxPolySegments + 2);
  if (n == 0) {
    cmdOut.kind = CommandKind::Noop;
    return true;
  }

  if (tok[0].equals("I") && n == 1) {
    cmdOut.kind = CommandKind::Info;
    return true;
  }

  if (tok[0].equals("HELLO") && n == 1) {
    cmdOut.kind = CommandKind::Hello;
    return true;
  }

  if (tok[0].equals("PROTO")) {
    if (n != 4 || !tok[1].equals("V2")) {
      errorOut = "invalid proto command";
      return false;
    }
    uint32_t baud = 0;
    uint32_t quiet = 0;
    if (!parseStrictUint32(tok[2].ptr, tok[2].len, baud) ||
        !parseStrictUint32(tok[3].ptr, tok[3].len, quiet)) {
      errorOut = "invalid proto args";
      return false;
    }
    if ((baud != 115200 && baud != 230400 && baud != 460800 && baud != 921600) || quiet > 1) {
      errorOut = "unsupported proto baud or quiet";
      return false;
    }
    cmdOut.kind = CommandKind::ProtoV2;
    cmdOut.a = static_cast<int32_t>(baud);
    cmdOut.b = static_cast<int32_t>(quiet);
    return true;
  }

  if (tok[0].equals("BT")) {
    if (n == 2 && tok[1].equals("RESET")) {
      cmdOut.kind = CommandKind::BtReset;
      cmdOut.flag = false;
      return true;
    }
    if (n == 3 && tok[1].equals("RESET") && tok[2].equals("LAST-PEER")) {
      cmdOut.kind = CommandKind::BtReset;
      cmdOut.flag = true;
      return true;
    }
    if (n == 2 && tok[1].equals("CLEAR-PEER")) {
      cmdOut.kind = CommandKind::BtClearPeer;
      return true;
    }
    if (n == 3 && tok[1].equals("PROFILE")) {
      if (tok[2].equalsIgnoreCase("standard")) {
        cmdOut.btProfile = BtProfileMode::Standard;
      } else if (tok[2].equalsIgnoreCase("lite")) {
        cmdOut.btProfile = BtProfileMode::Lite;
      } else if (tok[2].equalsIgnoreCase("switch2")) {
        cmdOut.btProfile = BtProfileMode::Switch2;
      } else if (tok[2].equalsIgnoreCase("auto")) {
        cmdOut.btProfile = BtProfileMode::Auto;
      } else {
        errorOut = "invalid bt profile";
        return false;
      }
      cmdOut.kind = CommandKind::BtProfile;
      return true;
    }
    if (n == 3 && tok[1].equals("DEBUG")) {
      uint32_t en = 0;
      if (!parseStrictUint32(tok[2].ptr, tok[2].len, en) || en > 1) {
        errorOut = "invalid bt debug flag";
        return false;
      }
      cmdOut.kind = CommandKind::BtDebug;
      cmdOut.flag = (en == 1);
      return true;
    }
    errorOut = "invalid bt command";
    return false;
  }

  if (tok[0].equals("CFG")) {
    if (n != 5 || !tok[1].equals("INPUT")) {
      errorOut = "invalid input config";
      return false;
    }
    int32_t pressMs = 0;
    int32_t delayMs = 0;
    int32_t homeMs = 0;
    if (!parseStrictInt32(tok[2].ptr, tok[2].len, pressMs) ||
        !parseStrictInt32(tok[3].ptr, tok[3].len, delayMs) ||
        !parseStrictInt32(tok[4].ptr, tok[4].len, homeMs) ||
        pressMs <= 0 || pressMs > 60000 ||
        delayMs <= 0 || delayMs > 60000 ||
        homeMs <= 0 || homeMs > 60000) {
      errorOut = "invalid input config";
      return false;
    }
    cmdOut.kind = CommandKind::CfgInput;
    cmdOut.a = pressMs;
    cmdOut.b = delayMs;
    cmdOut.c = homeMs;
    return true;
  }

  if (tok[0].equals("T")) {
    if (n != 3 && n != 5) {
      errorOut = "invalid timing command";
      return false;
    }
    int32_t pressMs = 0;
    int32_t delayMs = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, pressMs) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, delayMs) ||
        pressMs <= 0 || delayMs <= 0) {
      errorOut = "invalid timing args";
      return false;
    }
    cmdOut.kind = CommandKind::Timing;
    cmdOut.a = clampI32(pressMs, 16, 1000);
    cmdOut.b = clampI32(delayMs, 16, 1000);
    cmdOut.flag = false;
    if (n == 5) {
      int32_t menuPressMs = 0;
      int32_t menuDelayMs = 0;
      if (!parseStrictInt32(tok[3].ptr, tok[3].len, menuPressMs) ||
          !parseStrictInt32(tok[4].ptr, tok[4].len, menuDelayMs) ||
          menuPressMs <= 0 || menuDelayMs <= 0) {
        errorOut = "invalid menu timing args";
        return false;
      }
      cmdOut.c = clampI32(menuPressMs, 24, 500);
      cmdOut.d = clampI32(menuDelayMs, 24, 500);
      cmdOut.flag = true;
    }
    return true;
  }

  if (tok[0].equals("H") && n == 1) {
    cmdOut.kind = CommandKind::Home;
    return true;
  }

  if (tok[0].equals("P") && n == 1) {
    cmdOut.kind = CommandKind::DrawPoint;
    return true;
  }

  if ((tok[0].equals("LR") || tok[0].equals("L+R")) && n == 1) {
    cmdOut.kind = CommandKind::ComboLR;
    return true;
  }

  if (tok[0].equals("BTN")) {
    if (n != 2) {
      errorOut = "invalid button";
      return false;
    }
    if (tok[1].equals("LR") || tok[1].equals("L+R")) {
      cmdOut.kind = CommandKind::ComboLR;
      return true;
    }
    ControllerButton btn = ControllerButton::A;
    if (!parseButtonSlice(tok[1], btn)) {
      errorOut = "unknown button";
      return false;
    }
    cmdOut.kind = CommandKind::PressButton;
    cmdOut.button = btn;
    return true;
  }

  if (tok[0].equals("S") && n == 1) {
    cmdOut.kind = CommandKind::Pause;
    return true;
  }

  if (tok[0].equals("R") && n == 1) {
    cmdOut.kind = CommandKind::Resume;
    return true;
  }

  if (tok[0].equals("E") && n == 1) {
    cmdOut.kind = CommandKind::End;
    return true;
  }

  if (tok[0].equals("M")) {
    if (n != 3 && n != 4) {
      errorOut = "invalid move";
      return false;
    }
    int32_t dx = 0;
    int32_t dy = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, dx) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, dy) ||
        dx < -2000 || dx > 2000 || dy < -2000 || dy > 2000) {
      errorOut = "invalid move";
      return false;
    }
    MoveMode mode = MoveMode::Discrete;
    if (n == 4) {
      if (tok[3].equals("D")) {
        mode = MoveMode::Diagonal;
      } else if (tok[3].equals("H")) {
        mode = MoveMode::Hold;
      } else {
        errorOut = "invalid move mode";
        return false;
      }
    }
    cmdOut.kind = CommandKind::MoveCursor;
    cmdOut.a = dx;
    cmdOut.b = dy;
    cmdOut.moveMode = mode;
    return true;
  }

  if (tok[0].equals("STICK")) {
    if (n != 4) {
      errorOut = "invalid stick";
      return false;
    }
    int32_t x = 0;
    int32_t y = 0;
    int32_t holdMs = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, x) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, y) ||
        !parseStrictInt32(tok[3].ptr, tok[3].len, holdMs) ||
        x < -1 || x > 1 || y < -1 || y > 1 || (x == 0 && y == 0) ||
        holdMs <= 0 || holdMs > 60000) {
      errorOut = "invalid stick";
      return false;
    }
    cmdOut.kind = CommandKind::Stick;
    cmdOut.a = x;
    cmdOut.b = y;
    cmdOut.c = holdMs;
    return true;
  }

  if (tok[0].equals("L") && n > 1) {
    if (n != 3 && n != 4) {
      errorOut = "invalid line";
      return false;
    }
    int32_t dx = 0;
    int32_t dy = 0;
    int32_t stride = 1;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, dx) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, dy)) {
      errorOut = "invalid line";
      return false;
    }
    if (n == 4) {
      if (!parseStrictInt32(tok[3].ptr, tok[3].len, stride) || stride <= 0 || stride > 255) {
        errorOut = "invalid line";
        return false;
      }
    }
    if ((dx == 0 && dy == 0) || (dx != 0 && dy != 0) ||
        dx < -2000 || dx > 2000 || dy < -2000 || dy > 2000) {
      errorOut = "invalid line";
      return false;
    }
    cmdOut.kind = CommandKind::DrawLine;
    cmdOut.a = dx;
    cmdOut.b = dy;
    cmdOut.c = stride;
    return true;
  }

  if (tok[0].equals("POLY")) {
    if (n < 2 || n - 1 > kMaxPolySegments) {
      errorOut = "invalid poly";
      return false;
    }
    uint32_t totalSteps = 0;
    const uint8_t segCount = static_cast<uint8_t>(n - 1);
    for (uint8_t i = 0; i < segCount; ++i) {
      if (!parsePolyToken(tok[i + 1], cmdOut.poly[i])) {
        errorOut = "invalid poly token";
        return false;
      }
      totalSteps += cmdOut.poly[i].steps;
      if (totalSteps > kMaxPolyTotalSteps) {
        errorOut = "poly steps exceed 512";
        return false;
      }
    }
    cmdOut.kind = CommandKind::DrawPoly;
    cmdOut.polyCount = segCount;
    return true;
  }

  if (tok[0].equals("FILL")) {
    if (n == 1) {
      cmdOut.kind = CommandKind::Fill;
      cmdOut.a = 650;
      cmdOut.b = 600;
      cmdOut.c = 650;
      cmdOut.flag = false;
      return true;
    }
    if (n != 4 && n != 5) {
      errorOut = "invalid fill";
      return false;
    }
    int32_t switchSettleMs = 0;
    int32_t fillSettleMs = 0;
    int32_t returnSettleMs = 0;
    uint32_t useSubmenu = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, switchSettleMs) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, fillSettleMs) ||
        !parseStrictInt32(tok[3].ptr, tok[3].len, returnSettleMs) ||
        switchSettleMs < 100 || switchSettleMs > 3000 ||
        fillSettleMs < 100 || fillSettleMs > 5000 ||
        returnSettleMs < 100 || returnSettleMs > 3000) {
      errorOut = "invalid fill";
      return false;
    }
    if (n == 5) {
      if (!parseStrictUint32(tok[4].ptr, tok[4].len, useSubmenu) || useSubmenu > 1) {
        errorOut = "invalid fill";
        return false;
      }
    }
    cmdOut.kind = CommandKind::Fill;
    cmdOut.a = switchSettleMs;
    cmdOut.b = fillSettleMs;
    cmdOut.c = returnSettleMs;
    cmdOut.flag = (useSubmenu == 1);
    return true;
  }

  if (tok[0].equals("HOLD")) {
    if (n != 3) {
      errorOut = "invalid hold";
      return false;
    }
    ControllerButton btn = ControllerButton::A;
    int32_t holdMs = 0;
    if (!parseButtonSlice(tok[1], btn) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, holdMs) ||
        holdMs <= 0 || holdMs > 60000) {
      errorOut = "invalid hold";
      return false;
    }
    cmdOut.kind = CommandKind::HoldButton;
    cmdOut.button = btn;
    cmdOut.a = holdMs;
    return true;
  }

  if (tok[0].equals("TAP")) {
    if (n != 3) {
      errorOut = "invalid tap";
      return false;
    }
    ControllerButton btn = ControllerButton::A;
    int32_t count = 0;
    if (!parseButtonSlice(tok[1], btn) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, count) ||
        count <= 0 || count > 2000) {
      errorOut = "invalid tap";
      return false;
    }
    cmdOut.kind = CommandKind::TapButton;
    cmdOut.button = btn;
    cmdOut.a = count;
    return true;
  }

  if (tok[0].equals("PC")) {
    if (n != 3) {
      errorOut = "invalid palette config";
      return false;
    }
    int32_t slot = 0;
    uint8_t r = 0, g = 0, b = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, slot) ||
        slot < 0 || slot >= 9 ||
        !parseStrictHexColor(tok[2].ptr, tok[2].len, r, g, b)) {
      errorOut = "invalid palette config";
      return false;
    }
    cmdOut.kind = CommandKind::PaletteConfig;
    cmdOut.a = slot;
    cmdOut.r = r;
    cmdOut.g = g;
    cmdOut.blue = b;
    return true;
  }

  if (tok[0].equals("BC")) {
    if (n == 2 && tok[1].equals("RESET")) {
      cmdOut.kind = CommandKind::BasicColorReset;
      return true;
    }
    if (n != 4) {
      errorOut = "invalid basic color config";
      return false;
    }
    int32_t slot = 0, row = 0, col = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, slot) ||
        !parseStrictInt32(tok[2].ptr, tok[2].len, row) ||
        !parseStrictInt32(tok[3].ptr, tok[3].len, col) ||
        slot < 0 || slot >= 9 || row < 0 || row >= 7 || col < 0 || col >= 12) {
      errorOut = "invalid basic color config";
      return false;
    }
    cmdOut.kind = CommandKind::BasicColorConfig;
    cmdOut.a = slot;
    cmdOut.b = row;
    cmdOut.c = col;
    return true;
  }

  if (tok[0].equals("C")) {
    if (n != 2) {
      errorOut = "invalid color";
      return false;
    }
    int32_t slot = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, slot) || slot < 0 || slot >= 9) {
      errorOut = "invalid color";
      return false;
    }
    cmdOut.kind = CommandKind::SelectColor;
    cmdOut.a = slot;
    return true;
  }

  if (tok[0].equals("W")) {
    if (n != 2) {
      errorOut = "invalid wait";
      return false;
    }
    int32_t delayMs = 0;
    if (!parseStrictInt32(tok[1].ptr, tok[1].len, delayMs) || delayMs < 0 || delayMs > 60000) {
      errorOut = "invalid wait";
      return false;
    }
    cmdOut.kind = CommandKind::Wait;
    cmdOut.a = delayMs;
    return true;
  }

  if (n == 1) {
    ControllerButton btn = ControllerButton::A;
    if (parseButtonSlice(tok[0], btn)) {
      cmdOut.kind = CommandKind::PressButton;
      cmdOut.button = btn;
      return true;
    }
  }

  errorOut = "unknown command";
  return false;
}
