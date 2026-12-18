#pragma once

#include <stddef.h>
#include <stdint.h>

namespace proto_v2 {

constexpr uint8_t kMagic = 0xA5;
constexpr size_t kHeaderSize = 13;
constexpr size_t kCrcSize = 2;
constexpr size_t kMaxPayloadLen = 512;
constexpr size_t kMaxRawFrameLen = kHeaderSize + kMaxPayloadLen + kCrcSize;
constexpr size_t kMaxEncodedLen = 1024;

enum class FrameType : uint8_t {
  Cmd = 0x01,
  Ack = 0x02,
  Ping = 0x03,
  Pong = 0x04,
  Ctrl = 0x05,
  Event = 0x06,
  Exec = 0x07,
};

enum class AckStatus : uint8_t {
  Ok = 0,
  Err = 1,
  Dup = 2,
  Full = 3,
  Aborted = 4,
};

enum class BtState : uint8_t {
  Disconnected = 0,
  Connected = 1,
  Handshake = 2,
  Ready = 3,
  Congested = 4,
};

enum class CtrlOp : uint8_t {
  Pause = 1,
  Resume = 2,
  Abort = 3,
  QuietOn = 4,
  QuietOff = 5,
  ExitV2 = 6,
};

constexpr uint8_t kExecFlagPaused = 1u << 0;
constexpr uint8_t kExecFlagBusy = 1u << 1;
constexpr uint8_t kExecFlagQuiet = 1u << 2;
constexpr uint8_t kExecFlagBonded = 1u << 3;

struct Frame {
  FrameType type = FrameType::Cmd;
  uint32_t sessionId = 0;
  uint32_t seq = 0;
  uint8_t flagsOrCredits = 0;
  uint16_t payloadLen = 0;
  uint8_t payload[kMaxPayloadLen] = {};
};

struct StatusHeader {
  AckStatus status = AckStatus::Ok;
  uint32_t ackedSeq = 0;
  uint32_t execSeq = 0;
  uint8_t rxCredits = 0;
  BtState btState = BtState::Disconnected;
  uint8_t execFlags = 0;
};

struct PongTelemetry {
  StatusHeader status;
  uint32_t uptimeMs = 0;
  uint32_t freeHeap = 0;
  uint16_t btDrops = 0;
  uint16_t hidHz = 0;
};

// CRC-16/CCITT-FALSE: poly=0x1021, init=0xFFFF, xorout=0x0000, refin=false, refout=false.
uint16_t crc16CcittFalse(const uint8_t *data, size_t len);

// COBS encode/decode. Returns output byte count, or 0 on error (overflow / malformed).
size_t cobsEncode(const uint8_t *input, size_t inputLen, uint8_t *output, size_t outputCap);
size_t cobsDecode(const uint8_t *input, size_t inputLen, uint8_t *output, size_t outputCap);

// Encodes a raw v2 frame wrapped in [0x00][COBS(raw)][0x00]. Returns total wire length or 0 on error.
size_t encodeWireFrame(
    FrameType type,
    uint32_t sessionId,
    uint32_t seq,
    uint8_t flagsOrCredits,
    const uint8_t *payload,
    uint16_t payloadLen,
    uint8_t *wireOut,
    size_t wireCap);

// Decodes a COBS payload (excluding 0x00 delimiters) and verifies magic, length, and CRC-16.
bool decodeCobsPayload(const uint8_t *encoded, size_t encodedLen, Frame &frameOut);

// Payload builders for ACK/EXEC (12B + optional text) and PONG (24B).
size_t buildAckPayload(
    const StatusHeader &hdr,
    const char *text,
    uint8_t *out,
    size_t outCap);

size_t buildPongPayload(const PongTelemetry &telemetry, uint8_t *out, size_t outCap);

// Streaming byte-by-byte COBS frame accumulator with overflow protection.
class CobsFrameDecoder {
 public:
  void reset();
  // Feeds one byte. Returns true when a valid CRC-verified frame is written into frameOut.
  // Sets crcOrFormatError=true if a non-empty delimited chunk failed decode/CRC.
  bool feed(uint8_t byte, Frame &frameOut, bool &crcOrFormatError);

 private:
  uint8_t buf_[kMaxEncodedLen] = {};
  size_t len_ = 0;
  bool overflowed_ = false;
};

}  // namespace proto_v2
