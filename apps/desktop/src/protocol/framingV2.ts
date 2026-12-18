export const V2_MAGIC = 0xa5;
export const V2_HEADER_BYTES = 13;
export const V2_CRC_BYTES = 2;
export const V2_MIN_RAW_FRAME_BYTES = V2_HEADER_BYTES + V2_CRC_BYTES;
export const V2_MAX_PAYLOAD_BYTES = 512;
export const V2_MAX_RAW_FRAME_BYTES = V2_HEADER_BYTES + V2_MAX_PAYLOAD_BYTES + V2_CRC_BYTES;
export const V2_MAX_ENCODED_FRAME_BYTES = 1024;
export const V2_DEFAULT_WINDOW = 16;
export const V2_DEFAULT_QUEUE = 64;
export const V2_VALID_BAUDS = [115200, 230400, 460800, 921600] as const;
export const V2_BAUD_LADDER = [921600, 460800, 115200] as const;
export const V2_AUTO_REVERT_MS = 3_000;

export const V2FrameType = {
  CMD: 0x01,
  ACK: 0x02,
  PING: 0x03,
  PONG: 0x04,
  CTRL: 0x05,
  EVENT: 0x06,
  EXEC: 0x07,
} as const;

export type V2FrameTypeValue = (typeof V2FrameType)[keyof typeof V2FrameType];

export const V2AckStatus = {
  OK: 0,
  ERR: 1,
  DUP: 2,
  FULL: 3,
  ABORTED: 4,
} as const;

export type V2AckStatusValue = (typeof V2AckStatus)[keyof typeof V2AckStatus];

export const V2BtState = {
  DISC: 0,
  CONN: 1,
  HANDSHAKE: 2,
  READY: 3,
  CONGESTED: 4,
} as const;

export type V2BtStateValue = (typeof V2BtState)[keyof typeof V2BtState];

export type BtLinkStateName = "DISC" | "CONN" | "HANDSHAKE" | "READY" | "CONGESTED" | "UNKNOWN";

export function btStateName(code: number): BtLinkStateName {
  switch (code) {
    case V2BtState.DISC:
      return "DISC";
    case V2BtState.CONN:
      return "CONN";
    case V2BtState.HANDSHAKE:
      return "HANDSHAKE";
    case V2BtState.READY:
      return "READY";
    case V2BtState.CONGESTED:
      return "CONGESTED";
    default:
      return "UNKNOWN";
  }
}

export const V2ExecFlag = {
  PAUSED: 0x01,
  BUSY: 0x02,
  QUIET: 0x04,
  BONDED: 0x08,
} as const;

export const V2CtrlOp = {
  PAUSE: 1,
  RESUME: 2,
  ABORT: 3,
  QUIET_ON: 4,
  QUIET_OFF: 5,
  EXIT_V2: 6,
} as const;

export type V2CtrlOpValue = (typeof V2CtrlOp)[keyof typeof V2CtrlOp];

export interface V2Frame {
  type: V2FrameTypeValue;
  sessionId: number;
  seq: number;
  flagsOrCredits: number;
  payload: Uint8Array;
}

export interface V2AckPayload {
  status: V2AckStatusValue;
  ackedSeq: number;
  execSeq: number;
  rxCredits: number;
  btState: V2BtStateValue;
  execFlags: number;
  text: string;
}

export interface V2PongPayload extends V2AckPayload {
  uptimeMs: number;
  freeHeap: number;
  btDrops: number;
  hidHz: number;
}

export interface HelloCapabilities {
  proto: number;
  maxBaud: number;
  window: number;
  queue: number;
  caps: Set<string>;
}

export interface ProtoV2Ack {
  baudRate: number;
  quiet: boolean;
}

export function sessionIdHexToU32(sessionId: string): number {
  const parsed = Number.parseInt(sessionId.trim(), 16);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid hex sessionId: ${sessionId}`);
  }
  return parsed >>> 0;
}

export function u32ToSessionIdHex(value: number): string {
  return (value >>> 0).toString(16).padStart(8, "0");
}

/**
 * CRC-16/CCITT-FALSE: poly=0x1021, init=0xFFFF, xorout=0x0000, refin=false, refout=false.
 * Standard check value: crc16CcittFalse(Buffer.from("123456789")) === 0x29B1.
 */
export function crc16CcittFalse(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0xffff;

  for (let index = start; index < end; index += 1) {
    crc ^= (data[index] ?? 0) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }

  return crc & 0xffff;
}

export function cobsEncode(input: Uint8Array): Uint8Array {
  const maxLength = input.length + Math.floor(input.length / 254) + 1;
  const output = new Uint8Array(maxLength);
  let writeIndex = 1;
  let codeIndex = 0;
  let code = 1;

  for (let readIndex = 0; readIndex < input.length; readIndex += 1) {
    const byte = input[readIndex] ?? 0;
    if (byte === 0) {
      output[codeIndex] = code;
      codeIndex = writeIndex;
      writeIndex += 1;
      code = 1;
    } else {
      output[writeIndex] = byte;
      writeIndex += 1;
      code += 1;
      if (code === 0xff) {
        output[codeIndex] = code;
        codeIndex = writeIndex;
        writeIndex += 1;
        code = 1;
      }
    }
  }

  output[codeIndex] = code;
  return output.subarray(0, writeIndex);
}

export function cobsDecode(encoded: Uint8Array): Uint8Array | null {
  if (encoded.length === 0) {
    return null;
  }

  const output = new Uint8Array(encoded.length);
  let readIndex = 0;
  let writeIndex = 0;

  while (readIndex < encoded.length) {
    const code = encoded[readIndex] ?? 0;
    if (code === 0) {
      return null;
    }
    readIndex += 1;

    const copyCount = code - 1;
    if (readIndex + copyCount > encoded.length) {
      return null;
    }

    for (let index = 0; index < copyCount; index += 1) {
      const byte = encoded[readIndex + index] ?? 0;
      if (byte === 0) {
        return null;
      }
      output[writeIndex] = byte;
      writeIndex += 1;
    }

    readIndex += copyCount;
    if (code < 0xff && readIndex < encoded.length) {
      output[writeIndex] = 0;
      writeIndex += 1;
    }
  }

  return output.subarray(0, writeIndex);
}

function isValidFrameType(value: number): value is V2FrameTypeValue {
  return value >= V2FrameType.CMD && value <= V2FrameType.EXEC;
}

export function encodeV2RawFrame(frame: V2Frame): Buffer {
  const payloadLen = frame.payload.length;
  if (payloadLen > V2_MAX_PAYLOAD_BYTES) {
    throw new Error(`V2 payload length ${payloadLen} exceeds ${V2_MAX_PAYLOAD_BYTES} bytes.`);
  }

  const raw = Buffer.allocUnsafe(V2_HEADER_BYTES + payloadLen + V2_CRC_BYTES);
  raw[0] = V2_MAGIC;
  raw[1] = frame.type & 0xff;
  raw.writeUInt32LE(frame.sessionId >>> 0, 2);
  raw.writeUInt32LE(frame.seq >>> 0, 6);
  raw[10] = frame.flagsOrCredits & 0xff;
  raw.writeUInt16LE(payloadLen, 11);

  if (payloadLen > 0) {
    raw.set(frame.payload, V2_HEADER_BYTES);
  }

  const crcOffset = V2_HEADER_BYTES + payloadLen;
  const crc = crc16CcittFalse(raw, 0, crcOffset);
  raw.writeUInt16LE(crc, crcOffset);
  return raw;
}

export function decodeV2RawFrame(raw: Uint8Array): V2Frame | null {
  if (raw.length < V2_MIN_RAW_FRAME_BYTES || raw.length > V2_MAX_RAW_FRAME_BYTES) {
    return null;
  }

  if (raw[0] !== V2_MAGIC) {
    return null;
  }

  const type = raw[1] ?? 0;
  if (!isValidFrameType(type)) {
    return null;
  }

  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const payloadLen = buf.readUInt16LE(11);
  if (payloadLen > V2_MAX_PAYLOAD_BYTES) {
    return null;
  }

  const expectedLength = V2_HEADER_BYTES + payloadLen + V2_CRC_BYTES;
  if (buf.length !== expectedLength) {
    return null;
  }

  const crcOffset = V2_HEADER_BYTES + payloadLen;
  const receivedCrc = buf.readUInt16LE(crcOffset);
  const computedCrc = crc16CcittFalse(buf, 0, crcOffset);
  if (receivedCrc !== computedCrc) {
    return null;
  }

  return {
    type,
    sessionId: buf.readUInt32LE(2),
    seq: buf.readUInt32LE(6),
    flagsOrCredits: buf[10] ?? 0,
    payload: Buffer.from(buf.subarray(V2_HEADER_BYTES, crcOffset)),
  };
}

export function encodeV2WireFrame(frame: V2Frame): Buffer {
  const raw = encodeV2RawFrame(frame);
  const encoded = cobsEncode(raw);
  const wire = Buffer.allocUnsafe(encoded.length + 2);
  wire[0] = 0x00;
  wire.set(encoded, 1);
  wire[encoded.length + 1] = 0x00;
  return wire;
}

export function encodeAckPayload(payload: V2AckPayload): Buffer {
  const textBytes = payload.text.length > 0 ? Buffer.from(payload.text, "utf8") : Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(12 + textBytes.length);
  buf[0] = payload.status & 0xff;
  buf.writeUInt32LE(payload.ackedSeq >>> 0, 1);
  buf.writeUInt32LE(payload.execSeq >>> 0, 5);
  buf[9] = payload.rxCredits & 0xff;
  buf[10] = payload.btState & 0xff;
  buf[11] = payload.execFlags & 0xff;
  if (textBytes.length > 0) {
    textBytes.copy(buf, 12);
  }
  return buf;
}

export function decodeAckPayload(payload: Uint8Array): V2AckPayload | null {
  if (payload.length < 12) {
    return null;
  }

  const buf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);

  return {
    status: (buf[0] ?? 0) as V2AckStatusValue,
    ackedSeq: buf.readUInt32LE(1),
    execSeq: buf.readUInt32LE(5),
    rxCredits: buf[9] ?? 0,
    btState: (buf[10] ?? 0) as V2BtStateValue,
    execFlags: buf[11] ?? 0,
    text: buf.length > 12 ? buf.subarray(12).toString("utf8") : "",
  };
}

export function encodePongPayload(payload: V2PongPayload): Buffer {
  const buf = Buffer.allocUnsafe(24);
  buf[0] = payload.status & 0xff;
  buf.writeUInt32LE(payload.ackedSeq >>> 0, 1);
  buf.writeUInt32LE(payload.execSeq >>> 0, 5);
  buf[9] = payload.rxCredits & 0xff;
  buf[10] = payload.btState & 0xff;
  buf[11] = payload.execFlags & 0xff;
  buf.writeUInt32LE(payload.uptimeMs >>> 0, 12);
  buf.writeUInt32LE(payload.freeHeap >>> 0, 16);
  buf.writeUInt16LE(payload.btDrops & 0xffff, 20);
  buf.writeUInt16LE(payload.hidHz & 0xffff, 22);
  return buf;
}

export function decodePongPayload(payload: Uint8Array): V2PongPayload | null {
  if (payload.length < 24) {
    return null;
  }

  const buf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);

  return {
    status: (buf[0] ?? 0) as V2AckStatusValue,
    ackedSeq: buf.readUInt32LE(1),
    execSeq: buf.readUInt32LE(5),
    rxCredits: buf[9] ?? 0,
    btState: (buf[10] ?? 0) as V2BtStateValue,
    execFlags: buf[11] ?? 0,
    text: "",
    uptimeMs: buf.readUInt32LE(12),
    freeHeap: buf.readUInt32LE(16),
    btDrops: buf.readUInt16LE(20),
    hidHz: buf.readUInt16LE(22),
  };
}

export function encodeCmdWireFrame(
  sessionId: number,
  seq: number,
  command: string,
  flags = 0,
): Buffer {
  return encodeV2WireFrame({
    type: V2FrameType.CMD,
    sessionId,
    seq,
    flagsOrCredits: flags,
    payload: Buffer.from(command.trim(), "utf8"),
  });
}

export function encodePingWireFrame(sessionId: number, seq: number): Buffer {
  return encodeV2WireFrame({
    type: V2FrameType.PING,
    sessionId,
    seq,
    flagsOrCredits: 0,
    payload: Buffer.alloc(0),
  });
}

export function encodeCtrlWireFrame(
  sessionId: number,
  seq: number,
  op: V2CtrlOpValue,
): Buffer {
  return encodeV2WireFrame({
    type: V2FrameType.CTRL,
    sessionId,
    seq,
    flagsOrCredits: 0,
    payload: Buffer.from([op & 0xff]),
  });
}

export function encodeEventWireFrame(sessionId: number, seq: number, text: string): Buffer {
  return encodeV2WireFrame({
    type: V2FrameType.EVENT,
    sessionId,
    seq,
    flagsOrCredits: 0,
    payload: Buffer.from(text, "utf8"),
  });
}

export function encodeAckWireFrame(
  type: typeof V2FrameType.ACK | typeof V2FrameType.EXEC,
  sessionId: number,
  seq: number,
  ack: V2AckPayload,
): Buffer {
  return encodeV2WireFrame({
    type,
    sessionId,
    seq,
    flagsOrCredits: ack.rxCredits & 0xff,
    payload: encodeAckPayload(ack),
  });
}

export function encodePongWireFrame(sessionId: number, seq: number, pong: V2PongPayload): Buffer {
  return encodeV2WireFrame({
    type: V2FrameType.PONG,
    sessionId,
    seq,
    flagsOrCredits: pong.rxCredits & 0xff,
    payload: encodePongPayload(pong),
  });
}

export class CobsFrameDecoder {
  private readonly buffer = new Uint8Array(V2_MAX_ENCODED_FRAME_BYTES);
  private length = 0;
  private overflowed = false;

  reset(): void {
    this.length = 0;
    this.overflowed = false;
  }

  push(chunk: Uint8Array): { frames: V2Frame[]; corruptCount: number; overflowCount: number } {
    const frames: V2Frame[] = [];
    let corruptCount = 0;
    let overflowCount = 0;

    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index] ?? 0;

      if (byte === 0x00) {
        if (this.overflowed) {
          overflowCount += 1;
          this.overflowed = false;
          this.length = 0;
          continue;
        }

        if (this.length > 0) {
          const decoded = cobsDecode(this.buffer.subarray(0, this.length));
          const frame = decoded ? decodeV2RawFrame(decoded) : null;
          if (frame) {
            frames.push(frame);
          } else {
            corruptCount += 1;
          }
          this.length = 0;
        }
        continue;
      }

      if (this.overflowed) {
        continue;
      }

      if (this.length >= V2_MAX_ENCODED_FRAME_BYTES) {
        this.overflowed = true;
        this.length = 0;
        continue;
      }

      this.buffer[this.length] = byte;
      this.length += 1;
    }

    return { frames, corruptCount, overflowCount };
  }
}

export function parseHelloCapabilities(line: string): HelloCapabilities | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("OK ")) {
    return null;
  }

  const tokens = trimmed.slice(3).trim().split(/\s+/u);
  const fields = new Map<string, string>();
  for (const token of tokens) {
    const eqIndex = token.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    fields.set(token.slice(0, eqIndex).toUpperCase(), token.slice(eqIndex + 1));
  }

  const proto = Number.parseInt(fields.get("PROTO") ?? "", 10);
  const maxBaud = Number.parseInt(fields.get("MAX_BAUD") ?? "", 10);
  const window = Number.parseInt(fields.get("WINDOW") ?? String(V2_DEFAULT_WINDOW), 10);
  const queue = Number.parseInt(fields.get("QUEUE") ?? String(V2_DEFAULT_QUEUE), 10);

  if (!Number.isFinite(proto) || proto < 2 || !Number.isFinite(maxBaud) || maxBaud < 115200) {
    return null;
  }

  const capsRaw = fields.get("CAPS") ?? "";
  const caps = new Set(
    capsRaw
      .split(",")
      .map((item) => item.trim().toUpperCase())
      .filter((item) => item.length > 0),
  );

  return {
    proto,
    maxBaud,
    window: Number.isFinite(window) && window > 0 ? window : V2_DEFAULT_WINDOW,
    queue: Number.isFinite(queue) && queue > 0 ? queue : V2_DEFAULT_QUEUE,
    caps,
  };
}

export function parseProtoV2Ack(line: string): ProtoV2Ack | null {
  const match = /^OK\s+PROTO\s+V2\s+(\d+)\s+([01])$/iu.exec(line.trim());
  if (!match?.[1] || !match[2]) {
    return null;
  }

  const baudRate = Number.parseInt(match[1], 10);
  if (!Number.isFinite(baudRate) || baudRate <= 0) {
    return null;
  }

  return {
    baudRate,
    quiet: match[2] === "1",
  };
}
