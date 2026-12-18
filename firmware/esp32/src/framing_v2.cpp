#include "framing_v2.h"

#include <string.h>

namespace proto_v2 {

namespace {

inline void writeU16Le(uint8_t *dst, uint16_t v) {
  dst[0] = static_cast<uint8_t>(v & 0xFFu);
  dst[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
}

inline void writeU32Le(uint8_t *dst, uint32_t v) {
  dst[0] = static_cast<uint8_t>(v & 0xFFu);
  dst[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  dst[2] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  dst[3] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

inline uint16_t readU16Le(const uint8_t *src) {
  return static_cast<uint16_t>(src[0]) | (static_cast<uint16_t>(src[1]) << 8);
}

inline uint32_t readU32Le(const uint8_t *src) {
  return static_cast<uint32_t>(src[0]) | (static_cast<uint32_t>(src[1]) << 8) |
         (static_cast<uint32_t>(src[2]) << 16) | (static_cast<uint32_t>(src[3]) << 24);
}

inline bool isKnownFrameType(uint8_t raw) {
  return raw >= static_cast<uint8_t>(FrameType::Cmd) &&
         raw <= static_cast<uint8_t>(FrameType::Exec);
}

}  // namespace

uint16_t crc16CcittFalse(const uint8_t *data, size_t len) {
  uint16_t crc = 0xFFFFu;
  for (size_t i = 0; i < len; ++i) {
    crc ^= static_cast<uint16_t>(data[i]) << 8;
    for (uint8_t bit = 0; bit < 8; ++bit) {
      if ((crc & 0x8000u) != 0) {
        crc = static_cast<uint16_t>((crc << 1) ^ 0x1021u);
      } else {
        crc = static_cast<uint16_t>(crc << 1);
      }
    }
  }
  return crc;
}

size_t cobsEncode(const uint8_t *input, size_t inputLen, uint8_t *output, size_t outputCap) {
  if (output == nullptr || outputCap == 0) {
    return 0;
  }
  if (inputLen > 0 && input == nullptr) {
    return 0;
  }

  size_t readIdx = 0;
  size_t writeIdx = 1;
  size_t codeIdx = 0;
  uint8_t code = 1;

  while (readIdx < inputLen) {
    if (input[readIdx] == 0) {
      output[codeIdx] = code;
      code = 1;
      if (writeIdx >= outputCap) {
        return 0;
      }
      codeIdx = writeIdx++;
      readIdx++;
    } else {
      if (writeIdx >= outputCap) {
        return 0;
      }
      output[writeIdx++] = input[readIdx++];
      code++;
      if (code == 0xFF) {
        output[codeIdx] = code;
        code = 1;
        if (readIdx < inputLen) {
          if (writeIdx >= outputCap) {
            return 0;
          }
          codeIdx = writeIdx++;
        } else {
          // Exact 254 non-zero bytes at end of input: no trailing phantom block.
          return writeIdx;
        }
      }
    }
  }

  output[codeIdx] = code;
  return writeIdx;
}

size_t cobsDecode(const uint8_t *input, size_t inputLen, uint8_t *output, size_t outputCap) {
  if (input == nullptr || inputLen == 0 || output == nullptr) {
    return 0;
  }

  size_t readIdx = 0;
  size_t writeIdx = 0;

  while (readIdx < inputLen) {
    const uint8_t code = input[readIdx++];
    if (code == 0) {
      return 0;
    }

    const size_t copyCount = static_cast<size_t>(code - 1);
    if (readIdx + copyCount > inputLen) {
      return 0;
    }
    if (writeIdx + copyCount > outputCap) {
      return 0;
    }

    for (size_t i = 0; i < copyCount; ++i) {
      const uint8_t b = input[readIdx++];
      if (b == 0) {
        return 0;
      }
      output[writeIdx++] = b;
    }

    if (code < 0xFF && readIdx < inputLen) {
      if (writeIdx >= outputCap) {
        return 0;
      }
      output[writeIdx++] = 0;
    }
  }

  return writeIdx;
}

size_t encodeWireFrame(
    FrameType type,
    uint32_t sessionId,
    uint32_t seq,
    uint8_t flagsOrCredits,
    const uint8_t *payload,
    uint16_t payloadLen,
    uint8_t *wireOut,
    size_t wireCap) {
  if (payloadLen > kMaxPayloadLen || wireOut == nullptr || wireCap < 4) {
    return 0;
  }
  if (payloadLen > 0 && payload == nullptr) {
    return 0;
  }

  uint8_t raw[kMaxRawFrameLen];
  raw[0] = kMagic;
  raw[1] = static_cast<uint8_t>(type);
  writeU32Le(raw + 2, sessionId);
  writeU32Le(raw + 6, seq);
  raw[10] = flagsOrCredits;
  writeU16Le(raw + 11, payloadLen);
  if (payloadLen > 0) {
    memcpy(raw + kHeaderSize, payload, payloadLen);
  }

  const size_t bodyLen = kHeaderSize + payloadLen;
  const uint16_t crc = crc16CcittFalse(raw, bodyLen);
  writeU16Le(raw + bodyLen, crc);
  const size_t rawLen = bodyLen + kCrcSize;

  wireOut[0] = 0x00;
  const size_t encLen = cobsEncode(raw, rawLen, wireOut + 1, wireCap - 2);
  if (encLen == 0 || encLen + 2 > wireCap || encLen > kMaxEncodedLen) {
    return 0;
  }
  wireOut[1 + encLen] = 0x00;
  return encLen + 2;
}

bool decodeCobsPayload(const uint8_t *encoded, size_t encodedLen, Frame &frameOut) {
  if (encoded == nullptr || encodedLen == 0 || encodedLen > kMaxEncodedLen) {
    return false;
  }

  uint8_t raw[kMaxRawFrameLen];
  const size_t rawLen = cobsDecode(encoded, encodedLen, raw, sizeof(raw));
  if (rawLen < kHeaderSize + kCrcSize) {
    return false;
  }

  if (raw[0] != kMagic || !isKnownFrameType(raw[1])) {
    return false;
  }

  const uint16_t payloadLen = readU16Le(raw + 11);
  if (payloadLen > kMaxPayloadLen) {
    return false;
  }

  const size_t expectedRawLen = kHeaderSize + static_cast<size_t>(payloadLen) + kCrcSize;
  if (rawLen != expectedRawLen) {
    return false;
  }

  const uint16_t expectedCrc = readU16Le(raw + kHeaderSize + payloadLen);
  const uint16_t computedCrc = crc16CcittFalse(raw, kHeaderSize + payloadLen);
  if (expectedCrc != computedCrc) {
    return false;
  }

  frameOut.type = static_cast<FrameType>(raw[1]);
  frameOut.sessionId = readU32Le(raw + 2);
  frameOut.seq = readU32Le(raw + 6);
  frameOut.flagsOrCredits = raw[10];
  frameOut.payloadLen = payloadLen;
  if (payloadLen > 0) {
    memcpy(frameOut.payload, raw + kHeaderSize, payloadLen);
  }
  return true;
}

size_t buildAckPayload(
    const StatusHeader &hdr,
    const char *text,
    uint8_t *out,
    size_t outCap) {
  if (out == nullptr || outCap < 12) {
    return 0;
  }

  out[0] = static_cast<uint8_t>(hdr.status);
  writeU32Le(out + 1, hdr.ackedSeq);
  writeU32Le(out + 5, hdr.execSeq);
  out[9] = hdr.rxCredits;
  out[10] = static_cast<uint8_t>(hdr.btState);
  out[11] = hdr.execFlags;

  size_t total = 12;
  if (text != nullptr && text[0] != '\0') {
    const size_t maxText = (outCap > kMaxPayloadLen ? kMaxPayloadLen : outCap) - 12;
    size_t textLen = strlen(text);
    if (textLen > maxText) {
      textLen = maxText;
    }
    memcpy(out + 12, text, textLen);
    total += textLen;
  }
  return total;
}

size_t buildPongPayload(const PongTelemetry &telemetry, uint8_t *out, size_t outCap) {
  if (out == nullptr || outCap < 24) {
    return 0;
  }
  buildAckPayload(telemetry.status, nullptr, out, 12);
  writeU32Le(out + 12, telemetry.uptimeMs);
  writeU32Le(out + 16, telemetry.freeHeap);
  writeU16Le(out + 20, telemetry.btDrops);
  writeU16Le(out + 22, telemetry.hidHz);
  return 24;
}

void CobsFrameDecoder::reset() {
  len_ = 0;
  overflowed_ = false;
}

bool CobsFrameDecoder::feed(uint8_t byte, Frame &frameOut, bool &crcOrFormatError) {
  crcOrFormatError = false;
  if (byte == 0x00) {
    if (overflowed_) {
      len_ = 0;
      overflowed_ = false;
      crcOrFormatError = true;
      return false;
    }
    if (len_ == 0) {
      return false;
    }
    const bool ok = decodeCobsPayload(buf_, len_, frameOut);
    len_ = 0;
    if (!ok) {
      crcOrFormatError = true;
    }
    return ok;
  }

  if (overflowed_) {
    return false;
  }
  if (len_ >= kMaxEncodedLen) {
    overflowed_ = true;
    len_ = 0;
    return false;
  }
  buf_[len_++] = byte;
  return false;
}

}  // namespace proto_v2
