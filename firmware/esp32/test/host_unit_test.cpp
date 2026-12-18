#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "../src/framing_v2.h"
#include "../src/protocol_parser.h"

static void testCrc16StandardVector() {
  const uint8_t vec[] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};
  const uint16_t crc = proto_v2::crc16CcittFalse(vec, sizeof(vec));
  assert(crc == 0x29B1u);
}

static void testCobsVectors() {
  // Vector 1: single 0x00 -> [0x01, 0x01]
  {
    const uint8_t in[1] = {0x00};
    uint8_t enc[8] = {};
    uint8_t dec[8] = {};
    const size_t encLen = proto_v2::cobsEncode(in, 1, enc, sizeof(enc));
    assert(encLen == 2 && enc[0] == 0x01 && enc[1] == 0x01);
    const size_t decLen = proto_v2::cobsDecode(enc, encLen, dec, sizeof(dec));
    assert(decLen == 1 && dec[0] == 0x00);
  }

  // Vector 2: 0x11 0x22 0x00 0x33 -> [0x03, 0x11, 0x22, 0x02, 0x33]
  {
    const uint8_t in[4] = {0x11, 0x22, 0x00, 0x33};
    uint8_t enc[16] = {};
    uint8_t dec[16] = {};
    const size_t encLen = proto_v2::cobsEncode(in, 4, enc, sizeof(enc));
    assert(encLen == 5 && enc[0] == 0x03 && enc[1] == 0x11 && enc[2] == 0x22 &&
           enc[3] == 0x02 && enc[4] == 0x33);
    const size_t decLen = proto_v2::cobsDecode(enc, encLen, dec, sizeof(dec));
    assert(decLen == 4 && memcmp(in, dec, 4) == 0);
  }

  // Vector 3: exact 254 non-zero bytes
  {
    uint8_t in[254];
    for (size_t i = 0; i < sizeof(in); ++i) in[i] = static_cast<uint8_t>((i % 254) + 1);
    uint8_t enc[300] = {};
    uint8_t dec[300] = {};
    const size_t encLen = proto_v2::cobsEncode(in, sizeof(in), enc, sizeof(enc));
    assert(encLen == 255 && enc[0] == 0xFF);
    const size_t decLen = proto_v2::cobsDecode(enc, encLen, dec, sizeof(dec));
    assert(decLen == sizeof(in) && memcmp(in, dec, sizeof(in)) == 0);
  }

  // Vector 4: 254 non-zero bytes + 0x00
  {
    uint8_t in[255];
    for (size_t i = 0; i < 254; ++i) in[i] = static_cast<uint8_t>((i % 254) + 1);
    in[254] = 0x00;
    uint8_t enc[300] = {};
    uint8_t dec[300] = {};
    const size_t encLen = proto_v2::cobsEncode(in, sizeof(in), enc, sizeof(enc));
    assert(encLen == 257 && enc[0] == 0xFF && enc[255] == 0x01 && enc[256] == 0x01);
    const size_t decLen = proto_v2::cobsDecode(enc, encLen, dec, sizeof(dec));
    assert(decLen == sizeof(in) && memcmp(in, dec, sizeof(in)) == 0);
  }

  // Vector 5: 512 bytes alternating zeros and non-zeros
  {
    uint8_t in[512];
    for (size_t i = 0; i < sizeof(in); ++i) in[i] = (i % 7 == 0) ? 0 : static_cast<uint8_t>(i & 0xFF);
    uint8_t enc[600] = {};
    uint8_t dec[600] = {};
    const size_t encLen = proto_v2::cobsEncode(in, sizeof(in), enc, sizeof(enc));
    assert(encLen > 0);
    for (size_t i = 0; i < encLen; ++i) assert(enc[i] != 0);
    const size_t decLen = proto_v2::cobsDecode(enc, encLen, dec, sizeof(dec));
    assert(decLen == sizeof(in) && memcmp(in, dec, sizeof(in)) == 0);
  }
}

static void testWireFrameRoundTripAndCorruption() {
  const char *cmd = "POLY R10 D5 UR3 L2";
  uint8_t wire[1026] = {};
  const size_t wireLen = proto_v2::encodeWireFrame(
      proto_v2::FrameType::Cmd,
      0xA1B2C3D4u,
      42u,
      16u,
      reinterpret_cast<const uint8_t *>(cmd),
      static_cast<uint16_t>(strlen(cmd)),
      wire,
      sizeof(wire));
  assert(wireLen > 4);
  assert(wire[0] == 0x00 && wire[wireLen - 1] == 0x00);
  for (size_t i = 1; i + 1 < wireLen; ++i) {
    assert(wire[i] != 0x00);
  }

  proto_v2::CobsFrameDecoder decoder;
  proto_v2::Frame decoded;
  bool got = false;
  bool err = false;
  for (size_t i = 0; i < wireLen; ++i) {
    if (decoder.feed(wire[i], decoded, err)) {
      got = true;
    }
    assert(!err);
  }
  assert(got);
  assert(decoded.type == proto_v2::FrameType::Cmd);
  assert(decoded.sessionId == 0xA1B2C3D4u);
  assert(decoded.seq == 42u);
  assert(decoded.flagsOrCredits == 16u);
  assert(decoded.payloadLen == strlen(cmd));
  assert(memcmp(decoded.payload, cmd, decoded.payloadLen) == 0);

  // Flip 1 bit in middle of encoded payload -> MUST fail CRC!
  wire[wireLen / 2] ^= 0x01u;
  if (wire[wireLen / 2] == 0x00) wire[wireLen / 2] = 0x02u;
  got = false;
  bool sawErr = false;
  for (size_t i = 0; i < wireLen; ++i) {
    if (decoder.feed(wire[i], decoded, err)) got = true;
    if (err) sawErr = true;
  }
  assert(!got && sawErr);

  // Verify exact ACK & PONG payload binary layouts match #10 spec.
  proto_v2::PongTelemetry pong;
  pong.status.status = proto_v2::AckStatus::Ok;
  pong.status.ackedSeq = 0x11223344u;
  pong.status.execSeq = 0x55667788u;
  pong.status.rxCredits = 14u;
  pong.status.btState = proto_v2::BtState::Ready;
  pong.status.execFlags = proto_v2::kExecFlagQuiet | proto_v2::kExecFlagBonded;
  pong.uptimeMs = 0x01020304u;
  pong.freeHeap = 0x05060708u;
  pong.btDrops = 0x090Au;
  pong.hidHz = 62u;

  uint8_t pbuf[32] = {};
  const size_t plen = proto_v2::buildPongPayload(pong, pbuf, sizeof(pbuf));
  assert(plen == 24);
  assert(pbuf[0] == 0);
  assert(pbuf[1] == 0x44 && pbuf[4] == 0x11);
  assert(pbuf[5] == 0x88 && pbuf[8] == 0x55);
  assert(pbuf[9] == 14);
  assert(pbuf[10] == 3);
  assert(pbuf[11] == (proto_v2::kExecFlagQuiet | proto_v2::kExecFlagBonded));
  assert(pbuf[12] == 0x04 && pbuf[15] == 0x01);
  assert(pbuf[16] == 0x08 && pbuf[19] == 0x05);
  assert(pbuf[20] == 0x0A && pbuf[21] == 0x09);
  assert(pbuf[22] == 62 && pbuf[23] == 0);
}

static void testStrictParser() {
  ParsedCommand cmd;
  const char *err = nullptr;

  // HELLO & PROTO V2
  assert(parseCanonicalCommand("HELLO", 5, cmd, err) && cmd.kind == CommandKind::Hello);
  assert(parseCanonicalCommand("PROTO V2 921600 1", 17, cmd, err) &&
         cmd.kind == CommandKind::ProtoV2 && cmd.a == 921600 && cmd.b == 1);
  assert(!parseCanonicalCommand("PROTO V2 57600 1", 16, cmd, err));
  assert(!parseCanonicalCommand("PROTO V2 921600 2", 17, cmd, err));

  // W <negative> and non-numeric garbage MUST fail!
  assert(!parseCanonicalCommand("W -1", 4, cmd, err));
  assert(!parseCanonicalCommand("W abc", 5, cmd, err));
  assert(parseCanonicalCommand("W 0", 3, cmd, err) && cmd.kind == CommandKind::Wait && cmd.a == 0);
  assert(!parseCanonicalCommand("M abc def", 9, cmd, err));
  assert(!parseCanonicalCommand("PC 0 ZZZZZZ", 11, cmd, err));
  assert(!parseCanonicalCommand("BC 0 -1 5", 9, cmd, err));
  assert(!parseCanonicalCommand("C foo", 5, cmd, err));

  // M [D|H]
  assert(parseCanonicalCommand("M -12 34", 8, cmd, err) &&
         cmd.kind == CommandKind::MoveCursor && cmd.a == -12 && cmd.b == 34 &&
         cmd.moveMode == MoveMode::Discrete);
  assert(parseCanonicalCommand("M 10 -5 D", 9, cmd, err) &&
         cmd.moveMode == MoveMode::Diagonal);
  assert(parseCanonicalCommand("M 20 0 H", 8, cmd, err) &&
         cmd.moveMode == MoveMode::Hold);
  assert(!parseCanonicalCommand("M 10 5 Z", 8, cmd, err));

  // POLY
  const char *poly = "POLY R5 D3 UR2 DL1 UL4 DR6 U1 L2";
  assert(parseCanonicalCommand(poly, strlen(poly), cmd, err) &&
         cmd.kind == CommandKind::DrawPoly && cmd.polyCount == 8);
  assert(cmd.poly[0].dir == PolyDirection::R && cmd.poly[0].steps == 5);
  assert(cmd.poly[2].dir == PolyDirection::UR && cmd.poly[2].steps == 2);
  assert(cmd.poly[3].dir == PolyDirection::DL && cmd.poly[3].steps == 1);
  assert(!parseCanonicalCommand("POLY R513", 9, cmd, err));
  assert(!parseCanonicalCommand("POLY R0", 7, cmd, err));
  assert(!parseCanonicalCommand("POLY X5", 7, cmd, err));

  // FILL (bare defaults, 3-arg, 4-arg boundaries, and strict rejection)
  assert(parseCanonicalCommand("FILL", 4, cmd, err) &&
         cmd.kind == CommandKind::Fill && cmd.a == 650 && cmd.b == 600 &&
         cmd.c == 650 && !cmd.flag);
  assert(parseCanonicalCommand("FILL 500 800 450", 16, cmd, err) &&
         cmd.kind == CommandKind::Fill && cmd.a == 500 && cmd.b == 800 &&
         cmd.c == 450 && !cmd.flag);
  assert(parseCanonicalCommand("FILL 700 1200 700 1", 19, cmd, err) &&
         cmd.kind == CommandKind::Fill && cmd.a == 700 && cmd.b == 1200 &&
         cmd.c == 700 && cmd.flag);
  assert(parseCanonicalCommand("FILL 100 100 100 0", 18, cmd, err) &&
         cmd.kind == CommandKind::Fill && cmd.a == 100 && cmd.b == 100 &&
         cmd.c == 100 && !cmd.flag);
  assert(parseCanonicalCommand("FILL 3000 5000 3000 1", 21, cmd, err) &&
         cmd.kind == CommandKind::Fill && cmd.a == 3000 && cmd.b == 5000 &&
         cmd.c == 3000 && cmd.flag);
  assert(!parseCanonicalCommand("FILL 99 600 650", 15, cmd, err));
  assert(!parseCanonicalCommand("FILL 3001 600 650", 17, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 99 650", 15, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 5001 650", 17, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 600 99", 15, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 600 3001", 17, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 600 650 2", 18, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 600", 12, cmd, err));
  assert(!parseCanonicalCommand("FILL 650", 8, cmd, err));
  assert(!parseCanonicalCommand("FILL abc 600 650", 16, cmd, err));
  assert(!parseCanonicalCommand("FILL 650 600 650 0 1", 20, cmd, err));

  // FILL inside v2 COBS+CRC16 wire frame round-trip
  {
    const char *fillCmd = "FILL 650 600 650 1";
    uint8_t wire[1026] = {};
    const size_t wireLen = proto_v2::encodeWireFrame(
        proto_v2::FrameType::Cmd,
        0x12345678u,
        99u,
        16u,
        reinterpret_cast<const uint8_t *>(fillCmd),
        static_cast<uint16_t>(strlen(fillCmd)),
        wire,
        sizeof(wire));
    assert(wireLen > 4);
    proto_v2::CobsFrameDecoder dec;
    proto_v2::Frame frame;
    bool ok = false;
    bool ferr = false;
    for (size_t i = 0; i < wireLen; ++i) {
      if (dec.feed(wire[i], frame, ferr)) ok = true;
      assert(!ferr);
    }
    assert(ok && frame.type == proto_v2::FrameType::Cmd && frame.seq == 99u);
    assert(parseCanonicalCommand(
               reinterpret_cast<const char *>(frame.payload), frame.payloadLen, cmd, err) &&
           cmd.kind == CommandKind::Fill && cmd.a == 650 && cmd.b == 600 &&
           cmd.c == 650 && cmd.flag);
  }

  // T clamping [16..1000] and [24..500]
  assert(parseCanonicalCommand("T 10 1500 10 900", 16, cmd, err) &&
         cmd.kind == CommandKind::Timing && cmd.a == 16 && cmd.b == 1000 &&
         cmd.flag && cmd.c == 24 && cmd.d == 500);

  // BT PROFILE / RESET / CLEAR-PEER
  assert(parseCanonicalCommand("BT PROFILE switch2", 18, cmd, err) &&
         cmd.kind == CommandKind::BtProfile && cmd.btProfile == BtProfileMode::Switch2);
  assert(parseCanonicalCommand("BT RESET LAST-PEER", 18, cmd, err) &&
         cmd.kind == CommandKind::BtReset && cmd.flag == true);
  assert(parseCanonicalCommand("BT CLEAR-PEER", 13, cmd, err) &&
         cmd.kind == CommandKind::BtClearPeer);

  // Bare button L vs Line L dx dy
  assert(parseCanonicalCommand("L", 1, cmd, err) &&
         cmd.kind == CommandKind::PressButton && cmd.button == ControllerButton::L);
  assert(parseCanonicalCommand("L 12 0 3", 8, cmd, err) &&
         cmd.kind == CommandKind::DrawLine && cmd.a == 12 && cmd.b == 0 && cmd.c == 3);

  // SEQ parser MUST reject malformed SEQ without falling back to raw!
  SequencedLineView sv;
  assert(parseSequencedLine("SEQ deadbeef 7 M 1 0", 20, sv) == SeqLineParseResult::Valid);
  assert(sv.sessionId == 0xdeadbeefu && sv.sequence == 7 &&
         sv.commandLen == 5 && memcmp(sv.commandPtr, "M 1 0", 5) == 0);
  assert(parseSequencedLine("SEQ bad 7 P", 11, sv) == SeqLineParseResult::Malformed);
  assert(parseSequencedLine("SEQ deadbeef 0 P", 16, sv) == SeqLineParseResult::Malformed);
  assert(parseSequencedLine("SEQ", 3, sv) == SeqLineParseResult::Malformed);
  assert(parseSequencedLine("M 1 0", 5, sv) == SeqLineParseResult::NotSequenced);
}

int main() {
  testCrc16StandardVector();
  testCobsVectors();
  testWireFrameRoundTripAndCorruption();
  testStrictParser();
  printf("ALL ESP32 FRAMING_V2 & PROTOCOL_PARSER UNIT TESTS PASSED!\n");
  return 0;
}
