#include <Arduino.h>
#include <cstdio>
#include <cstring>

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "classic_bt_controller_transport.h"
#include "config.h"
#include "controller.h"
#include "framing_v2.h"
#include "protocol.h"
#include "protocol_parser.h"

#if USE_MOCK_CONTROLLER
#include "mock_controller_transport.h"
#endif

namespace {

constexpr char kHelloReply[] =
    "OK PROTO=2 MAX_BAUD=921600 WINDOW=16 QUEUE=64 "
    "CAPS=COBS,CRC16,POLY,FILL,FAST_PALETTE,QUIET,OOB_CTRL,DIAG,HOLD_STEP,BT_PROFILE";

enum class ProtoMode : uint8_t {
  V1 = 1,
  V2 = 2,
};

enum class QueueOrigin : uint8_t {
  V1Raw = 0,
  V1Seq = 1,
  V2Cmd = 2,
};

struct QueuedCommand {
  QueueOrigin origin = QueueOrigin::V1Raw;
  uint32_t sessionId = 0;
  char sessionHex[9] = {};
  uint32_t seq = 0;
  ParsedCommand cmd;
};

struct V1DedupEntry {
  bool valid = false;
  uint32_t sessionId = 0;
  uint32_t seq = 0;
  char ackLine[96] = {};
};

// Fixed-capacity Print sink used to capture `I` status output for v2 EVENT/EXEC without heap allocs.
class FixedBufferPrint : public Print {
 public:
  FixedBufferPrint(char *buf, size_t cap) : buf_(buf), cap_(cap) {
    if (cap_ > 0) buf_[0] = '\0';
  }
  size_t write(uint8_t ch) override {
    if (len_ + 1 >= cap_) {
      return 0;
    }
    buf_[len_++] = static_cast<char>(ch);
    buf_[len_] = '\0';
    return 1;
  }
  size_t length() const { return len_; }
  const char *c_str() const { return buf_; }

 private:
  char *buf_;
  size_t cap_;
  size_t len_ = 0;
};

#if USE_MOCK_CONTROLLER
MockControllerTransport mockTransport;
ControllerTransport &transport = mockTransport;
#else
ClassicBtControllerTransport classicBtTransport;
ControllerTransport &transport = classicBtTransport;
#endif

SwitchController controller(transport);

QueueHandle_t cmdQueue = nullptr;
SemaphoreHandle_t uartTxMutex = nullptr;
SemaphoreHandle_t sessionMutex = nullptr;
TaskHandle_t uartIoTaskHandle = nullptr;
TaskHandle_t cmdExecTaskHandle = nullptr;

volatile ProtoMode protoMode = ProtoMode::V1;
volatile uint32_t currentBaud = SERIAL_BAUD_RATE;
volatile bool quietMode = false;
volatile bool execBusy = false;
volatile uint32_t v2AutoRevertDeadlineMs = 0;

// Session state (guarded by sessionMutex)
bool hasSession = false;
uint32_t activeSessionId = 0;
uint32_t lastEnqueuedSeq = 0;
uint32_t lastExecSeq = 0;
V1DedupEntry v1DedupRing[PROTO_V2_WINDOW] = {};
uint8_t v1DedupHead = 0;

// Line accumulator for v1 ASCII mode (zero String heap allocations!)
char v1LineBuf[kMaxCommandTextLen + 64] = {};
size_t v1LineLen = 0;
bool v1LineOverflow = false;

// Streaming COBS decoder for v2 binary mode
proto_v2::CobsFrameDecoder cobsDecoder;

uint8_t computeRxCredits() {
  if (cmdQueue == nullptr) {
    return 0;
  }
  const UBaseType_t spaces = uxQueueSpacesAvailable(cmdQueue);
  return spaces >= PROTO_V2_WINDOW ? PROTO_V2_WINDOW : static_cast<uint8_t>(spaces);
}

proto_v2::StatusHeader buildStatusHeader(
    proto_v2::AckStatus status, uint32_t ackedSeq, uint32_t execSeq) {
  const BtTransportTelemetry tel = controller.getTelemetry();
  proto_v2::StatusHeader hdr;
  hdr.status = status;
  hdr.ackedSeq = ackedSeq;
  hdr.execSeq = execSeq;
  hdr.rxCredits = computeRxCredits();
  hdr.btState = tel.btState;
  uint8_t flags = 0;
  if (controller.isPaused()) flags |= proto_v2::kExecFlagPaused;
  if (execBusy) flags |= proto_v2::kExecFlagBusy;
  if (quietMode) flags |= proto_v2::kExecFlagQuiet;
  if (tel.bonded) flags |= proto_v2::kExecFlagBonded;
  hdr.execFlags = flags;
  return hdr;
}

void writeUartRaw(const uint8_t *data, size_t len) {
  if (len == 0) {
    return;
  }
  if (uartTxMutex != nullptr) {
    xSemaphoreTake(uartTxMutex, portMAX_DELAY);
  }
  Serial.write(data, len);
  if (uartTxMutex != nullptr) {
    xSemaphoreGive(uartTxMutex);
  }
}

void writeUartLine(const char *line) {
  if (uartTxMutex != nullptr) {
    xSemaphoreTake(uartTxMutex, portMAX_DELAY);
  }
  Serial.println(line);
  if (uartTxMutex != nullptr) {
    xSemaphoreGive(uartTxMutex);
  }
}

void sendV2Frame(
    proto_v2::FrameType type,
    uint32_t sessionId,
    uint32_t seq,
    uint8_t flagsOrCredits,
    const uint8_t *payload,
    uint16_t payloadLen) {
  uint8_t wire[proto_v2::kMaxEncodedLen + 2];
  const size_t wireLen = proto_v2::encodeWireFrame(
      type, sessionId, seq, flagsOrCredits, payload, payloadLen, wire, sizeof(wire));
  if (wireLen > 0) {
    writeUartRaw(wire, wireLen);
  }
}

void sendV2AckOrExec(
    proto_v2::FrameType type,
    uint32_t sessionId,
    uint32_t frameSeq,
    proto_v2::AckStatus status,
    uint32_t ackedSeq,
    uint32_t execSeq,
    const char *text = nullptr) {
  const proto_v2::StatusHeader hdr = buildStatusHeader(status, ackedSeq, execSeq);
  uint8_t payload[proto_v2::kMaxPayloadLen];
  const size_t payloadLen = proto_v2::buildAckPayload(hdr, text, payload, sizeof(payload));
  sendV2Frame(type, sessionId, frameSeq, hdr.rxCredits, payload, static_cast<uint16_t>(payloadLen));
}

void sendV2Event(const char *line) {
  if (line == nullptr || line[0] == '\0') {
    return;
  }
  size_t len = std::strlen(line);
  if (len > proto_v2::kMaxPayloadLen) {
    len = proto_v2::kMaxPayloadLen;
  }
  uint32_t sid = 0;
  if (sessionMutex != nullptr) {
    xSemaphoreTake(sessionMutex, portMAX_DELAY);
    sid = activeSessionId;
    xSemaphoreGive(sessionMutex);
  }
  sendV2Frame(
      proto_v2::FrameType::Event,
      sid,
      0,
      computeRxCredits(),
      reinterpret_cast<const uint8_t *>(line),
      static_cast<uint16_t>(len));
}

void asyncLogSink(const char *line, void *) {
  if (line == nullptr || line[0] == '\0') {
    return;
  }
  if (protoMode == ProtoMode::V2) {
    // In quiet mode suppress routine INFO logs, but always forward WARN and BT state changes.
    if (quietMode && std::strncmp(line, "WARN ", 5) != 0 &&
        std::strncmp(line, "INFO bt ", 8) != 0) {
      return;
    }
    sendV2Event(line);
  } else {
    writeUartLine(line);
  }
}

void recordV1Dedup(uint32_t sessionId, uint32_t seq, const char *ackLine) {
  if (sessionMutex != nullptr) {
    xSemaphoreTake(sessionMutex, portMAX_DELAY);
  }
  V1DedupEntry &slot = v1DedupRing[v1DedupHead];
  slot.valid = true;
  slot.sessionId = sessionId;
  slot.seq = seq;
  std::snprintf(slot.ackLine, sizeof(slot.ackLine), "%s", ackLine);
  v1DedupHead = static_cast<uint8_t>((v1DedupHead + 1u) % PROTO_V2_WINDOW);
  if (sessionMutex != nullptr) {
    xSemaphoreGive(sessionMutex);
  }
}

bool findV1Dedup(uint32_t sessionId, uint32_t seq, char outAck[96]) {
  bool found = false;
  if (sessionMutex != nullptr) {
    xSemaphoreTake(sessionMutex, portMAX_DELAY);
  }
  for (size_t i = 0; i < PROTO_V2_WINDOW; ++i) {
    if (v1DedupRing[i].valid && v1DedupRing[i].sessionId == sessionId &&
        v1DedupRing[i].seq == seq) {
      std::memcpy(outAck, v1DedupRing[i].ackLine, 96);
      found = true;
      break;
    }
  }
  if (sessionMutex != nullptr) {
    xSemaphoreGive(sessionMutex);
  }
  return found;
}

void clearV1DedupLocked() {
  for (size_t i = 0; i < PROTO_V2_WINDOW; ++i) {
    v1DedupRing[i].valid = false;
  }
  v1DedupHead = 0;
}

void flushCommandQueue(bool notifyV2Aborted) {
  if (cmdQueue == nullptr) {
    return;
  }
  QueuedCommand dropped;
  while (xQueueReceive(cmdQueue, &dropped, 0) == pdTRUE) {
    if (notifyV2Aborted && dropped.origin == QueueOrigin::V2Cmd && protoMode == ProtoMode::V2) {
      uint32_t acked = 0;
      uint32_t execd = 0;
      xSemaphoreTake(sessionMutex, portMAX_DELAY);
      acked = lastEnqueuedSeq;
      execd = lastExecSeq;
      xSemaphoreGive(sessionMutex);
      sendV2AckOrExec(
          proto_v2::FrameType::Exec,
          dropped.sessionId,
          dropped.seq,
          proto_v2::AckStatus::Aborted,
          acked,
          execd,
          "aborted");
    }
  }
}

void abortExecutionAndResetQueue(bool notifyV2Aborted) {
  controller.requestAbort();
  flushCommandQueue(notifyV2Aborted);

  // Wait up to 80ms for cmd_exec_task to observe abort and release buttons cleanly.
  const uint32_t startMs = millis();
  while (execBusy && (millis() - startMs) < 80u) {
    vTaskDelay(pdMS_TO_TICKS(2));
  }
  flushCommandQueue(notifyV2Aborted);

  xSemaphoreTake(sessionMutex, portMAX_DELAY);
  lastEnqueuedSeq = lastExecSeq;
  xSemaphoreGive(sessionMutex);

  // A slow HID operation may still be unwinding. Keep abort latched until it observes it.
  if (!execBusy) controller.end();
}

void enterV2Mode(uint32_t baud, bool quiet) {
  char okBuf[48];
  std::snprintf(
      okBuf,
      sizeof(okBuf),
      "OK PROTO V2 %lu %u",
      static_cast<unsigned long>(baud),
      quiet ? 1u : 0u);
  if (uartTxMutex != nullptr) {
    xSemaphoreTake(uartTxMutex, portMAX_DELAY);
  }
  Serial.println(okBuf);
  Serial.flush();
  vTaskDelay(pdMS_TO_TICKS(PROTO_V2_BAUD_SWITCH_DELAY_MS));
  if (baud != currentBaud) {
    Serial.updateBaudRate(baud);
    currentBaud = baud;
  }
  esp_log_level_set("*", ESP_LOG_NONE);
  cobsDecoder.reset();
  quietMode = quiet;
  controller.setQuietLogging(quiet);
  protoMode = ProtoMode::V2;
  v2AutoRevertDeadlineMs =
      (baud != SERIAL_BAUD_RATE) ? (millis() + PROTO_V2_AUTO_REVERT_MS) : 0u;
  if (uartTxMutex != nullptr) {
    xSemaphoreGive(uartTxMutex);
  }
}

void revertToV1Mode() {
  if (uartTxMutex != nullptr) {
    xSemaphoreTake(uartTxMutex, portMAX_DELAY);
  }
  Serial.flush();
  vTaskDelay(pdMS_TO_TICKS(PROTO_V2_BAUD_SWITCH_DELAY_MS));
  if (currentBaud != SERIAL_BAUD_RATE) {
    Serial.updateBaudRate(SERIAL_BAUD_RATE);
    currentBaud = SERIAL_BAUD_RATE;
  }
  protoMode = ProtoMode::V1;
  quietMode = false;
  controller.setQuietLogging(false);
  v2AutoRevertDeadlineMs = 0;
  v1LineLen = 0;
  v1LineOverflow = false;
  cobsDecoder.reset();
  if (uartTxMutex != nullptr) {
    xSemaphoreGive(uartTxMutex);
  }
}

void handleV2Frame(const proto_v2::Frame &frame) {
  // First valid CRC-verified v2 frame confirms baud link -> cancel auto-revert timer.
  v2AutoRevertDeadlineMs = 0;

  switch (frame.type) {
    case proto_v2::FrameType::Ping: {
      uint32_t activeSid = 0;
      uint32_t acked = 0;
      uint32_t execd = 0;
      xSemaphoreTake(sessionMutex, portMAX_DELAY);
      activeSid = hasSession ? activeSessionId : 0u;
      acked = lastEnqueuedSeq;
      execd = lastExecSeq;
      xSemaphoreGive(sessionMutex);

      const BtTransportTelemetry tel = controller.getTelemetry();
      proto_v2::PongTelemetry pong;
      pong.status = buildStatusHeader(proto_v2::AckStatus::Ok, acked, execd);
      pong.uptimeMs = millis();
      pong.freeHeap = ESP.getFreeHeap();
      pong.btDrops = tel.btDrops;
      pong.hidHz = tel.hidHz;

      uint8_t payload[24];
      const size_t len = proto_v2::buildPongPayload(pong, payload, sizeof(payload));
      sendV2Frame(
          proto_v2::FrameType::Pong,
          activeSid,
          frame.seq,
          pong.status.rxCredits,
          payload,
          static_cast<uint16_t>(len));
      return;
    }

    case proto_v2::FrameType::Ctrl: {
      if (frame.payloadLen < 1) {
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
        const uint32_t acked = lastEnqueuedSeq;
        const uint32_t execd = lastExecSeq;
        xSemaphoreGive(sessionMutex);
        sendV2AckOrExec(
            proto_v2::FrameType::Ack,
            frame.sessionId,
            frame.seq,
            proto_v2::AckStatus::Err,
            acked,
            execd,
            "missing ctrl op");
        return;
      }

      const auto op = static_cast<proto_v2::CtrlOp>(frame.payload[0]);
      bool exitAfterAck = false;
      proto_v2::AckStatus status = proto_v2::AckStatus::Ok;
      const char *errText = nullptr;

      switch (op) {
        case proto_v2::CtrlOp::Pause:
          controller.pause();
          break;
        case proto_v2::CtrlOp::Resume:
          controller.resume();
          break;
        case proto_v2::CtrlOp::Abort:
          abortExecutionAndResetQueue(true);
          break;
        case proto_v2::CtrlOp::QuietOn:
          quietMode = true;
          controller.setQuietLogging(true);
          break;
        case proto_v2::CtrlOp::QuietOff:
          quietMode = false;
          controller.setQuietLogging(false);
          break;
        case proto_v2::CtrlOp::ExitV2:
          exitAfterAck = true;
          break;
        default:
          status = proto_v2::AckStatus::Err;
          errText = "unknown ctrl op";
          break;
      }

      xSemaphoreTake(sessionMutex, portMAX_DELAY);
      const uint32_t acked = lastEnqueuedSeq;
      const uint32_t execd = lastExecSeq;
      xSemaphoreGive(sessionMutex);

      sendV2AckOrExec(
          proto_v2::FrameType::Ack,
          frame.sessionId,
          frame.seq,
          status,
          acked,
          execd,
          errText);

      if (exitAfterAck) {
        revertToV1Mode();
      }
      return;
    }

    case proto_v2::FrameType::Cmd: {
      ParsedCommand parsed;
      const char *parseErr = nullptr;
      if (!parseCanonicalCommand(
              reinterpret_cast<const char *>(frame.payload),
              frame.payloadLen,
              parsed,
              parseErr)) {
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
        const uint32_t acked = lastEnqueuedSeq;
        const uint32_t execd = lastExecSeq;
        xSemaphoreGive(sessionMutex);
        sendV2AckOrExec(
            proto_v2::FrameType::Ack,
            frame.sessionId,
            frame.seq,
            proto_v2::AckStatus::Err,
            acked,
            execd,
            parseErr != nullptr ? parseErr : "invalid command");
        return;
      }

      xSemaphoreTake(sessionMutex, portMAX_DELAY);
      if (!hasSession || activeSessionId != frame.sessionId) {
        if (frame.seq != 1u) {
          const uint32_t acked = lastEnqueuedSeq;
          const uint32_t execd = lastExecSeq;
          xSemaphoreGive(sessionMutex);
          sendV2AckOrExec(
              proto_v2::FrameType::Ack,
              frame.sessionId,
              frame.seq,
              proto_v2::AckStatus::Err,
              acked,
              execd,
              "sequence expected 1 for new session");
          return;
        }
        if (execBusy && controller.isAbortRequested()) {
          xSemaphoreGive(sessionMutex);
          return;
        }
        hasSession = true;
        activeSessionId = frame.sessionId;
        lastEnqueuedSeq = 0;
        lastExecSeq = 0;
        clearV1DedupLocked();
        xSemaphoreGive(sessionMutex);
        // Ensure clean slate when starting a brand-new session.
        flushCommandQueue(false);
        controller.clearAbort();
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
      }

      if (frame.seq <= lastEnqueuedSeq) {
        const uint32_t acked = lastEnqueuedSeq;
        const uint32_t execd = lastExecSeq;
        xSemaphoreGive(sessionMutex);
        sendV2AckOrExec(
            proto_v2::FrameType::Ack,
            frame.sessionId,
            frame.seq,
            proto_v2::AckStatus::Dup,
            acked,
            execd);
        return;
      }

      if (frame.seq > lastEnqueuedSeq + 1u) {
        // Silently drop out-of-order frames in a sliding window (W=16) so the host
        // cleanly retransmits the missing gap (lastEnqueuedSeq + 1) without triggering
        // fatal ERR aborts on single-frame UART bit-flips.
        xSemaphoreGive(sessionMutex);
        return;
      }

      QueuedCommand item;
      item.origin = QueueOrigin::V2Cmd;
      item.sessionId = frame.sessionId;
      item.seq = frame.seq;
      item.cmd = parsed;

      if (xQueueSend(cmdQueue, &item, 0) != pdTRUE) {
        const uint32_t acked = lastEnqueuedSeq;
        const uint32_t execd = lastExecSeq;
        xSemaphoreGive(sessionMutex);
        sendV2AckOrExec(
            proto_v2::FrameType::Ack,
            frame.sessionId,
            frame.seq,
            proto_v2::AckStatus::Full,
            acked,
            execd,
            "queue full");
        return;
      }

      lastEnqueuedSeq = frame.seq;
      const uint32_t acked = lastEnqueuedSeq;
      const uint32_t execd = lastExecSeq;
      xSemaphoreGive(sessionMutex);

      sendV2AckOrExec(
          proto_v2::FrameType::Ack,
          frame.sessionId,
          frame.seq,
          proto_v2::AckStatus::Ok,
          acked,
          execd);
      return;
    }

    default:
      return;
  }
}

void handleV1Line(const char *line, size_t len) {
  SequencedLineView seqView;
  const SeqLineParseResult seqRes = parseSequencedLine(line, len, seqView);

  // CRITICAL SECURITY/INTEGRITY FIX: malformed `SEQ ...` NEVER falls back to raw execution!
  if (seqRes == SeqLineParseResult::Malformed) {
    writeUartLine("ERR invalid sequenced frame");
    return;
  }

  const char *cmdPtr = (seqRes == SeqLineParseResult::Valid) ? seqView.commandPtr : line;
  const size_t cmdLen = (seqRes == SeqLineParseResult::Valid) ? seqView.commandLen : len;

  ParsedCommand parsed;
  const char *parseErr = nullptr;
  if (!parseCanonicalCommand(cmdPtr, cmdLen, parsed, parseErr)) {
    if (seqRes == SeqLineParseResult::Valid) {
      char errBuf[96];
      std::snprintf(
          errBuf,
          sizeof(errBuf),
          "ERR %s %lu %s",
          seqView.sessionHex,
          static_cast<unsigned long>(seqView.sequence),
          parseErr != nullptr ? parseErr : "unknown command");
      writeUartLine(errBuf);
    } else {
      char errBuf[96];
      std::snprintf(
          errBuf, sizeof(errBuf), "ERR %s", parseErr != nullptr ? parseErr : "unknown command");
      writeUartLine(errBuf);
    }
    return;
  }

  if (parsed.kind == CommandKind::Noop) {
    return;
  }

  // Immediate handshake & OOB control commands handled directly on uart_io_task (zero deadlock!).
  if (parsed.kind == CommandKind::Hello) {
    if (seqRes == SeqLineParseResult::Valid) {
      char okBuf[160];
      std::snprintf(
          okBuf,
          sizeof(okBuf),
          "OK %s %lu PROTO=2 MAX_BAUD=921600 WINDOW=16 QUEUE=64 "
          "CAPS=COBS,CRC16,POLY,FILL,FAST_PALETTE,QUIET,OOB_CTRL,DIAG,HOLD_STEP,BT_PROFILE",
          seqView.sessionHex,
          static_cast<unsigned long>(seqView.sequence));
      writeUartLine(okBuf);
    } else {
      writeUartLine(kHelloReply);
    }
    return;
  }

  if (parsed.kind == CommandKind::ProtoV2) {
    enterV2Mode(static_cast<uint32_t>(parsed.a), parsed.b != 0);
    return;
  }

  if (parsed.kind == CommandKind::Pause || parsed.kind == CommandKind::Resume ||
      parsed.kind == CommandKind::End) {
    if (parsed.kind == CommandKind::Pause) {
      controller.pause();
    } else if (parsed.kind == CommandKind::Resume) {
      controller.resume();
    } else {
      abortExecutionAndResetQueue(false);
    }
    if (seqRes == SeqLineParseResult::Valid) {
      xSemaphoreTake(sessionMutex, portMAX_DELAY);
      if (hasSession && activeSessionId == seqView.sessionId &&
          seqView.sequence == lastEnqueuedSeq + 1u) {
        lastEnqueuedSeq = seqView.sequence;
        lastExecSeq = seqView.sequence;
      }
      xSemaphoreGive(sessionMutex);
      char okBuf[64];
      std::snprintf(
          okBuf,
          sizeof(okBuf),
          "OK %s %lu",
          seqView.sessionHex,
          static_cast<unsigned long>(seqView.sequence));
      recordV1Dedup(seqView.sessionId, seqView.sequence, okBuf);
      writeUartLine(okBuf);
    } else {
      writeUartLine("OK");
    }
    return;
  }

  // Validate v1 SEQ ordering & 16-entry dedup cache.
  if (seqRes == SeqLineParseResult::Valid) {
    char cachedAck[96];
    if (findV1Dedup(seqView.sessionId, seqView.sequence, cachedAck)) {
      writeUartLine(cachedAck);
      return;
    }

    xSemaphoreTake(sessionMutex, portMAX_DELAY);
    if (!hasSession || activeSessionId != seqView.sessionId) {
      if (seqView.sequence != 1u) {
        xSemaphoreGive(sessionMutex);
        char errBuf[96];
        std::snprintf(
            errBuf,
            sizeof(errBuf),
            "ERR %s %lu sequence expected 1 for new session",
            seqView.sessionHex,
            static_cast<unsigned long>(seqView.sequence));
        writeUartLine(errBuf);
        return;
      }
      hasSession = true;
      activeSessionId = seqView.sessionId;
      lastEnqueuedSeq = 0;
      lastExecSeq = 0;
      clearV1DedupLocked();
    } else if (seqView.sequence != lastEnqueuedSeq + 1u) {
      const uint32_t expected = lastEnqueuedSeq + 1u;
      xSemaphoreGive(sessionMutex);
      char errBuf[96];
      std::snprintf(
          errBuf,
          sizeof(errBuf),
          "ERR %s %lu sequence expected %lu",
          seqView.sessionHex,
          static_cast<unsigned long>(seqView.sequence),
          static_cast<unsigned long>(expected));
      writeUartLine(errBuf);
      return;
    }

    QueuedCommand item;
    item.origin = QueueOrigin::V1Seq;
    item.sessionId = seqView.sessionId;
    std::memcpy(item.sessionHex, seqView.sessionHex, sizeof(item.sessionHex));
    item.seq = seqView.sequence;
    item.cmd = parsed;

    if (xQueueSend(cmdQueue, &item, 0) != pdTRUE) {
      xSemaphoreGive(sessionMutex);
      char errBuf[96];
      std::snprintf(
          errBuf,
          sizeof(errBuf),
          "ERR %s %lu queue full",
          seqView.sessionHex,
          static_cast<unsigned long>(seqView.sequence));
      writeUartLine(errBuf);
      return;
    }
    lastEnqueuedSeq = seqView.sequence;
    xSemaphoreGive(sessionMutex);
    return;
  }

  // Raw unsequenced monitor command.
  QueuedCommand item;
  item.origin = QueueOrigin::V1Raw;
  item.cmd = parsed;
  if (xQueueSend(cmdQueue, &item, 0) != pdTRUE) {
    writeUartLine("ERR queue full");
  }
}

void uartIoTask(void *) {
  uint8_t rxChunk[128];

  while (true) {
    // 1. Drain async BT logs and safely persist dirty NVS peer_addr from Core 1.
    controller.serviceBackground(&asyncLogSink, nullptr);

    // 2. Check v2 baud-upgrade auto-revert watchdog (3000ms).
    if (protoMode == ProtoMode::V2 && v2AutoRevertDeadlineMs != 0 &&
        static_cast<int32_t>(millis() - v2AutoRevertDeadlineMs) >= 0) {
      revertToV1Mode();
    }

    // 3. Non-blocking chunked UART RX read.
    const int avail = Serial.available();
    if (avail <= 0) {
      vTaskDelay(1);
      continue;
    }

    const size_t toRead = static_cast<size_t>(avail) > sizeof(rxChunk) ? sizeof(rxChunk)
                                                                       : static_cast<size_t>(avail);
    const size_t got = Serial.readBytes(rxChunk, toRead);

    for (size_t i = 0; i < got; ++i) {
      const uint8_t b = rxChunk[i];
      if (protoMode == ProtoMode::V2) {
        proto_v2::Frame frame;
        bool fmtErr = false;
        if (cobsDecoder.feed(b, frame, fmtErr)) {
          handleV2Frame(frame);
        }
      } else {
        if (b == '\n') {
          if (!v1LineOverflow && v1LineLen > 0) {
            v1LineBuf[v1LineLen] = '\0';
            handleV1Line(v1LineBuf, v1LineLen);
          } else if (v1LineOverflow) {
            writeUartLine("ERR line too long");
          }
          v1LineLen = 0;
          v1LineOverflow = false;
        } else if (b != '\r') {
          if (v1LineLen < sizeof(v1LineBuf) - 1) {
            v1LineBuf[v1LineLen++] = static_cast<char>(b);
          } else {
            v1LineOverflow = true;
          }
        }
      }
    }
  }
}

void cmdExecTask(void *) {
  QueuedCommand item;
  char infoCaptureBuf[1024];

  while (true) {
    if (xQueueReceive(cmdQueue, &item, portMAX_DELAY) != pdTRUE) {
      continue;
    }

    execBusy = true;
    const char *errStr = nullptr;
    bool ok = false;

    if (item.origin == QueueOrigin::V2Cmd) {
      if (item.cmd.kind == CommandKind::Info) {
        FixedBufferPrint capture(infoCaptureBuf, sizeof(infoCaptureBuf));
        ok = executeParsedCommand(item.cmd, controller, &capture, errStr);
        // Stream status lines as v2 EVENT frames so full diagnostics reach the host cleanly.
        const char *p = capture.c_str();
        while (*p != '\0') {
          const char *nl = std::strchr(p, '\n');
          char lineBuf[128];
          const size_t segLen = nl != nullptr ? static_cast<size_t>(nl - p) : std::strlen(p);
          const size_t copyLen = segLen < sizeof(lineBuf) - 1 ? segLen : sizeof(lineBuf) - 1;
          std::memcpy(lineBuf, p, copyLen);
          lineBuf[copyLen] = '\0';
          if (copyLen > 0) {
            sendV2Event(lineBuf);
          }
          if (nl == nullptr) break;
          p = nl + 1;
        }
      } else {
        ok = executeParsedCommand(item.cmd, controller, nullptr, errStr);
      }

      const bool wasAborted = controller.isAbortRequested();
      execBusy = false;
      if (wasAborted) {
        controller.end();
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
        const uint32_t acked = lastEnqueuedSeq;
        const uint32_t execd = lastExecSeq;
        xSemaphoreGive(sessionMutex);
        sendV2AckOrExec(
            proto_v2::FrameType::Exec,
            item.sessionId,
            item.seq,
            proto_v2::AckStatus::Aborted,
            acked,
            execd,
            "aborted");
        continue;
      }

      if (ok) {
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
        lastExecSeq = item.seq;
        const uint32_t acked = lastEnqueuedSeq;
        const uint32_t execd = lastExecSeq;
        xSemaphoreGive(sessionMutex);
        sendV2AckOrExec(
            proto_v2::FrameType::Exec,
            item.sessionId,
            item.seq,
            proto_v2::AckStatus::Ok,
            acked,
            execd);
      } else {
        // Execution failed (e.g. BT drop): keep lastExecSeq at last succeeded seq and flush
        // dependent queued commands so host resumes cleanly at exec_seq + 1!
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
        const uint32_t execd = lastExecSeq;
        lastEnqueuedSeq = execd;
        xSemaphoreGive(sessionMutex);
        // Report the failed command before ABORTED events for its queued dependents.
        sendV2AckOrExec(
            proto_v2::FrameType::Exec,
            item.sessionId,
            item.seq,
            proto_v2::AckStatus::Err,
            execd,
            execd,
            errStr != nullptr ? errStr : "execution failed");
        flushCommandQueue(true);
      }
      continue;
    }

    // v1 execution path (synchronized UART output).
    FixedBufferPrint v1Capture(infoCaptureBuf, sizeof(infoCaptureBuf));
    Print *sink = (item.cmd.kind == CommandKind::Info || !quietMode) ? &v1Capture : nullptr;
    ok = executeParsedCommand(item.cmd, controller, sink, errStr);
    execBusy = false;

    if (v1Capture.length() > 0 && protoMode == ProtoMode::V1) {
      writeUartRaw(
          reinterpret_cast<const uint8_t *>(v1Capture.c_str()), v1Capture.length());
    }

    if (item.origin == QueueOrigin::V1Seq) {
      char ackBuf[96];
      if (ok) {
        xSemaphoreTake(sessionMutex, portMAX_DELAY);
        lastExecSeq = item.seq;
        xSemaphoreGive(sessionMutex);
        std::snprintf(
            ackBuf,
            sizeof(ackBuf),
            "OK %s %lu",
            item.sessionHex,
            static_cast<unsigned long>(item.seq));
      } else {
        std::snprintf(
            ackBuf,
            sizeof(ackBuf),
            "ERR %s %lu %s",
            item.sessionHex,
            static_cast<unsigned long>(item.seq),
            errStr != nullptr ? errStr : "unknown error");
      }
      recordV1Dedup(item.sessionId, item.seq, ackBuf);
      if (protoMode == ProtoMode::V1) {
        writeUartLine(ackBuf);
      }
    } else if (protoMode == ProtoMode::V1) {
      if (ok) {
        writeUartLine("OK");
      } else if (errStr != nullptr && std::strcmp(errStr, "controller input report failed") == 0) {
        writeUartLine("OK dry-run no-bt");
      } else {
        char errBuf[96];
        std::snprintf(
            errBuf, sizeof(errBuf), "ERR %s", errStr != nullptr ? errStr : "unknown error");
        writeUartLine(errBuf);
      }
    }
  }
}

}  // namespace

void setup() {
  // Size UART RX/TX buffers BEFORE Serial.begin() to eliminate RX overflow and TX blocking!
  Serial.setRxBufferSize(UART_RX_BUFFER_SIZE);
  Serial.setTxBufferSize(UART_TX_BUFFER_SIZE);
  Serial.begin(SERIAL_BAUD_RATE);
  esp_log_level_set("*", ESP_LOG_ERROR);

  cmdQueue = xQueueCreate(PROTO_V2_QUEUE_SIZE, sizeof(QueuedCommand));
  uartTxMutex = xSemaphoreCreateMutex();
  sessionMutex = xSemaphoreCreateMutex();

  controller.begin();

  Serial.printf(
      "BOOT %s board=%s transport=%s mock=%s proto=2\n",
      FIRMWARE_NAME,
      BOARD_FAMILY,
      controller.transportName(),
      USE_MOCK_CONTROLLER ? "true" : "false");

  xTaskCreatePinnedToCore(&cmdExecTask, "cmd_exec", 8192, nullptr, 3, &cmdExecTaskHandle, 1);
  xTaskCreatePinnedToCore(&uartIoTask, "uart_io", 8192, nullptr, 4, &uartIoTaskHandle, 1);
}

void loop() { vTaskDelay(pdMS_TO_TICKS(1000)); }
