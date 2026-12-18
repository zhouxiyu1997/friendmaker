import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import test from "node:test";

import sharp from "sharp";

import {
  cobsDecode,
  cobsEncode,
  CobsFrameDecoder,
  crc16CcittFalse,
  decodeAckPayload,
  decodePongPayload,
  decodeV2RawFrame,
  encodeAckWireFrame,
  encodeCmdWireFrame,
  encodeCtrlWireFrame,
  encodeEventWireFrame,
  encodePingWireFrame,
  encodePongWireFrame,
  encodeV2RawFrame,
  parseHelloCapabilities,
  parseProtoV2Ack,
  V2AckStatus,
  V2BtState,
  V2CtrlOp,
  V2ExecFlag,
  V2FrameType,
} from "../src/protocol/framingV2.js";
import {
  buildPortHardwareKey,
  findMatchingPort,
  type SerialPortInfo,
} from "../src/serial/listPorts.js";
import {
  getAckTimeoutForCommand,
  SerialCommandSession,
  SerialSessionManager,
  type SerialPortLike,
} from "../src/serial/sender.js";
import { buildBrushSwitchCommands } from "../src/brushBehavior.js";
import { DEFAULT_PALETTE_SLOT_CELLS, OFFICIAL_COLOR_GRID } from "../src/config/officialPalette.js";
import { estimateBasicPaletteConfigDurationMs } from "../src/protocol/paletteTiming.js";
import { serializeCommands } from "../src/protocol/serializer.js";
import { DEFAULT_SAFE_INPUT_TIMING } from "../src/protocol/timing.js";
import { SimulatedDevice } from "../src/simulator/device.js";
import { VirtualEsp32Firmware, VirtualUsbHub } from "../src/simulator/virtualTransport.js";
import { inspectPlatformIoPythonDependenciesAsync } from "../src/web/firmwareTooling.js";
import {
  applyRecoveryProgress,
  applyRecoveryStatus,
  RecoverySessionStore,
} from "../src/web/recoverySessions.js";
import {
  ManagedSerialSessionSender,
  startWebServer,
} from "../src/web/server.js";

test("native @serialport/bindings-cpp patch includes both MakeCallback and ~HUPCL fixes and is applied", async () => {
  const patchSource = await readFile(
    new URL("../../../patches/@serialport+bindings-cpp+13.0.0.patch", import.meta.url),
    "utf8",
  );
  assert.match(patchSource, /MakeCallback\(obj->Value\(\)/u);
  assert.match(patchSource, /options\.c_cflag &= ~HUPCL;/u);

  const [pollerSource, unixSource] = await Promise.all([
    readFile(
      new URL("../../../node_modules/@serialport/bindings-cpp/src/poller.cpp", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../../../node_modules/@serialport/bindings-cpp/src/serialport_unix.cpp", import.meta.url),
      "utf8",
    ),
  ]);
  assert.match(pollerSource, /MakeCallback\(obj->Value\(\)/u);
  assert.match(unixSource, /options\.c_cflag &= ~HUPCL;/u);
});

test("CRC-16/CCITT-FALSE matches standard 0x29B1 check vector and detects bit flips", () => {
  const vector = Buffer.from("123456789", "ascii");
  assert.equal(crc16CcittFalse(vector), 0x29b1);

  const mutated = Buffer.from(vector);
  mutated[4] = (mutated[4] ?? 0) ^ 0x01;
  assert.notEqual(crc16CcittFalse(mutated), 0x29b1);
});

test("COBS encode/decode handles zeros, 254/255-byte blocks, and rejects malformed inputs", () => {
  const cases = [
    new Uint8Array([]),
    new Uint8Array([0]),
    new Uint8Array([0, 0, 0]),
    new Uint8Array([1, 2, 0, 3, 4, 0]),
    new Uint8Array(254).fill(0x41),
    new Uint8Array(255).fill(0x42),
    Uint8Array.from({ length: 512 }, (_, idx) => (idx % 17 === 0 ? 0 : (idx * 37) & 0xff || 1)),
  ];

  for (const input of cases) {
    const encoded = cobsEncode(input);
    assert.equal(encoded.includes(0), false, "COBS output must never contain 0x00");
    const decoded = cobsDecode(encoded);
    assert.ok(decoded);
    assert.deepEqual(Array.from(decoded), Array.from(input));
  }

  assert.equal(cobsDecode(new Uint8Array([])), null);
  assert.equal(cobsDecode(new Uint8Array([0x00, 0x01])), null);
  assert.equal(cobsDecode(new Uint8Array([0x05, 0x01, 0x02])), null);
});

test("Protocol v2 wire frames match #10 binary layout byte-for-byte and reject corrupted frames", () => {
  const sid = 0x1234abcd;
  const cmdWire = encodeCmdWireFrame(sid, 42, "POLY R5 D3");
  assert.equal(cmdWire[0], 0x00);
  assert.equal(cmdWire[cmdWire.length - 1], 0x00);

  // Verify raw header field offsets explicitly
  const raw = encodeV2RawFrame({
    type: V2FrameType.CMD,
    sessionId: sid,
    seq: 42,
    flagsOrCredits: 7,
    payload: Buffer.from("P", "utf8"),
  });
  assert.equal(raw[0], 0xa5);
  assert.equal(raw[1], V2FrameType.CMD);
  assert.equal(raw.readUInt32LE(2), sid);
  assert.equal(raw.readUInt32LE(6), 42);
  assert.equal(raw[10], 7);
  assert.equal(raw.readUInt16LE(11), 1);
  assert.equal(raw[13], 0x50);
  assert.equal(raw.readUInt16LE(14), crc16CcittFalse(raw, 0, 14));
  assert.ok(decodeV2RawFrame(raw));

  // Verify all 7 frame types round-trip through streaming 1-byte-at-a-time CobsFrameDecoder
  const ackWire = encodeAckWireFrame(V2FrameType.ACK, sid, 42, {
    status: V2AckStatus.OK,
    ackedSeq: 42,
    execSeq: 40,
    rxCredits: 14,
    btState: V2BtState.READY,
    execFlags: V2ExecFlag.BUSY | V2ExecFlag.BONDED,
    text: "",
  });
  const execWire = encodeAckWireFrame(V2FrameType.EXEC, sid, 42, {
    status: V2AckStatus.OK,
    ackedSeq: 42,
    execSeq: 42,
    rxCredits: 16,
    btState: V2BtState.READY,
    execFlags: V2ExecFlag.BONDED,
    text: "",
  });
  const pingWire = encodePingWireFrame(sid, 0x80000001);
  const pongWire = encodePongWireFrame(sid, 0x80000001, {
    status: V2AckStatus.OK,
    ackedSeq: 42,
    execSeq: 42,
    rxCredits: 16,
    btState: V2BtState.READY,
    execFlags: V2ExecFlag.BONDED,
    text: "",
    uptimeMs: 123_456,
    freeHeap: 150_000,
    btDrops: 1,
    hidHz: 60,
  });
  const ctrlWire = encodeCtrlWireFrame(sid, 0x80000002, V2CtrlOp.PAUSE);
  const eventWire = encodeEventWireFrame(sid, 42, "INFO bt_ready=true");

  const combined = Buffer.concat([cmdWire, ackWire, execWire, pingWire, pongWire, ctrlWire, eventWire]);
  const decoder = new CobsFrameDecoder();
  const decodedFrames = [];
  for (let i = 0; i < combined.length; i += 1) {
    const res = decoder.push(combined.subarray(i, i + 1));
    assert.equal(res.corruptCount, 0);
    decodedFrames.push(...res.frames);
  }
  assert.equal(decodedFrames.length, 7);

  const decodedAck = decodeAckPayload(decodedFrames[1]!.payload);
  assert.equal(decodedAck?.ackedSeq, 42);
  assert.equal(decodedAck?.execSeq, 40);
  assert.equal(decodedAck?.rxCredits, 14);

  const decodedPong = decodePongPayload(decodedFrames[4]!.payload);
  assert.equal(decodedPong?.uptimeMs, 123_456);
  assert.equal(decodedPong?.freeHeap, 150_000);
  assert.equal(decodedPong?.btDrops, 1);
  assert.equal(decodedPong?.hidHz, 60);

  // Corrupt a single bit inside a wire frame -> rejected cleanly, subsequent frame still decodes
  const corrupted = Buffer.from(cmdWire);
  corrupted[5] = (corrupted[5] ?? 0) ^ 0x04;
  const corruptRes = decoder.push(Buffer.concat([corrupted, pingWire]));
  assert.equal(corruptRes.corruptCount, 1);
  assert.equal(corruptRes.frames.length, 1);
  assert.equal(corruptRes.frames[0]?.type, V2FrameType.PING);

  // Handshake line parsers
  const caps = parseHelloCapabilities(
    "OK PROTO=2 MAX_BAUD=921600 WINDOW=16 QUEUE=64 CAPS=COBS,CRC16,POLY,OOB_CTRL",
  );
  assert.equal(caps?.proto, 2);
  assert.equal(caps?.maxBaud, 921600);
  assert.equal(caps?.window, 16);
  assert.equal(caps?.caps.has("OOB_CTRL"), true);
  assert.deepEqual(parseProtoV2Ack("OK PROTO V2 921600 1"), { baudRate: 921600, quiet: true });
});

test("port hardware identity matching rebinds across OS path re-enumeration", () => {
  const original: SerialPortInfo = {
    path: "COM4",
    vendorId: "10c4",
    productId: "ea60",
    serialNumber: "CP2102-9876",
    label: "COM4  Silicon Labs | 10c4:ea60",
  };
  original.hardwareKey = buildPortHardwareKey(original);

  const reenumeratedPorts: SerialPortInfo[] = [
    {
      path: "COM3",
      vendorId: "0403",
      productId: "6001",
      serialNumber: "OTHER-1111",
      label: "COM3",
    },
    {
      path: "COM7",
      vendorId: "10c4",
      productId: "ea60",
      serialNumber: "CP2102-9876",
      label: "COM7  Silicon Labs | 10c4:ea60",
    },
  ];

  const matched = findMatchingPort(reenumeratedPorts, original);
  assert.equal(matched?.path, "COM7");
  const replacement = { ...original, serialNumber: "OTHER" };
  assert.equal(findMatchingPort([replacement], original), null);
  assert.equal(findMatchingPort([original, ...reenumeratedPorts], original), null);
  assert.equal(findMatchingPort([{ path: "COM4", label: "unknown" }], original), null);
  const modelOnly = { path: "COM4", vendorId: "10c4", productId: "ea60" };
  assert.equal(findMatchingPort([original], modelOnly), null);
  const located = { ...original, locationId: "USB-2" };
  assert.equal(findMatchingPort([located], { ...modelOnly, locationId: "usb-2" }), located);
});

test("Protocol v2 negotiates 921600 baud, pipelines with W=16, and supports OOB pause/resume/abort without port close", async () => {
  const firmware = new VirtualEsp32Firmware(
    { canvasWidth: 64, canvasHeight: 64, enableCanvasBounds: true },
    { commandExecDelayMs: 4 },
  );
  const hub = new VirtualUsbHub(firmware, "COM4");

  const session = new SerialCommandSession("COM4", 115200, {
    portFactory: hub.createPortFactory(),
    controlLineSettleMs: 5,
    resetDetectWindowMs: 10,
    postBootSettleMs: 10,
    baudSwitchSettleMs: 15,
  });

  await session.open();
  assert.equal(session.protocolVersion, 2);
  assert.equal(session.activeBaudRate, 921600);

  // Pipelining check: send 32 commands and verify ESP32 ring queue fills > 1 concurrently
  const cmds = Array.from({ length: 32 }, (_, idx) => (idx % 2 === 0 ? "M 1 0" : "P"));
  let progressCount = 0;
  await session.send(cmds, {
    ackTimeoutMs: 5_000,
    retries: 2,
    onProgress: () => {
      progressCount += 1;
    },
  });
  assert.equal(progressCount, 32);
  assert.ok(firmware.stats.maxQueueDepthObserved > 1, "Expected sliding-window queue depth > 1");
  assert.equal(session.getMetrics().protocolVersion, 2);
  assert.equal(session.getMetrics().execSeq, 32);

  // OOB PAUSE + RESUME check
  const pauseCmds = Array.from({ length: 20 }, () => "P");
  let pauseProgress = 0;
  const pauseRun = session.send(pauseCmds, {
    ackTimeoutMs: 5_000,
    retries: 1,
    onProgress: () => {
      pauseProgress += 1;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const pauseAck = await session.sendControlOp(V2CtrlOp.PAUSE);
  assert.ok(pauseAck);
  assert.equal(firmware.isPaused, true);
  const progressAtPause = pauseProgress;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(pauseProgress, progressAtPause, "No commands should execute while OOB paused");
  await session.sendControlOp(V2CtrlOp.RESUME);
  await pauseRun;
  assert.equal(pauseProgress, 20);

  // OOB ABORT check: stops fast (<100ms) WITHOUT closing port or resetting ESP32!
  const abortCmds = Array.from({ length: 40 }, () => "P");
  const abortStartedAt = Date.now();
  const abortRun = session.send(abortCmds, {
    ackTimeoutMs: 5_000,
    retries: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const abortReqAt = Date.now();
  await session.sendControlOp(V2CtrlOp.ABORT);
  await assert.rejects(abortRun, /Execution stopped/u);
  assert.ok(Date.now() - abortReqAt < 250, `Expected fast OOB abort, took ${Date.now() - abortStartedAt}ms`);
  assert.equal(session.isConnected, true, "OOB abort must keep serial session open");
  assert.equal(firmware.stats.resets, 0, "OOB abort must not reboot ESP32");

  const executed = firmware.device.getSnapshot().totalCommandsExecuted;
  assert.equal(firmware.queueDepth, 0);
  await session.send(["P"], { ackTimeoutMs: 500, retries: 0 });
  assert.equal(firmware.device.getSnapshot().totalCommandsExecuted, executed + 1);
  await session.close();
  assert.equal(firmware.currentBaud, 115200);
  assert.equal(firmware.currentMode, "v1");
  assert.equal(firmware.stats.resets, 0, "Closing with hupcl:false must not reset ESP32");
});

test("Protocol v2 falls back down baud ladder (921600 -> 460800) and supports legacy v1 firmware without resets", async () => {
  // 1. Cable fails above 460800 baud -> auto-fallback to 460800
  const flakyCableFw = new VirtualEsp32Firmware(
    {},
    { failBaudAbove: 460800, v2AutoRevertMs: 80, commandExecDelayMs: 1 },
  );
  const flakyHub = new VirtualUsbHub(flakyCableFw, "COM4");
  const flakySession = new SerialCommandSession("COM4", 115200, {
    portFactory: flakyHub.createPortFactory(),
    controlLineSettleMs: 5,
    resetDetectWindowMs: 10,
    postBootSettleMs: 10,
    baudSwitchSettleMs: 15,
    autoRevertWaitMs: 600,
  });

  await flakySession.open();
  assert.equal(flakySession.protocolVersion, 2);
  assert.equal(flakySession.activeBaudRate, 460800);
  await flakySession.send(["P", "M 1 0", "P"], { ackTimeoutMs: 5_000, retries: 1 });
  await flakySession.close();

  // 2. Legacy v1-only firmware -> falls back to v1 SEQ with 0 resets
  const legacyFw = new VirtualEsp32Firmware({}, { legacyV1Only: true });
  const legacyHub = new VirtualUsbHub(legacyFw, "COM5");
  const legacySession = new SerialCommandSession("COM5", 115200, {
    portFactory: legacyHub.createPortFactory(),
    controlLineSettleMs: 5,
    resetDetectWindowMs: 10,
    postBootSettleMs: 10,
  });

  await legacySession.open();
  assert.equal(legacySession.protocolVersion, 1);
  assert.equal(legacyFw.stats.resets, 0);
  const options = { ackTimeoutMs: 500, retries: 0 };
  await assert.rejects(legacySession.send(["P", "C 3", "FILL"], options), /FILL/u);
  await assert.rejects(legacySession.send(["P", "POLY DR3"], options), /POLY/u);
  assert.equal(legacyFw.device.getSnapshot().drawCount, 0);
  const progress: string[] = [];
  await legacySession.send(["P", "POLY R2 D3", "P"], {
    ...options,
    onProgress: ({ command }) => { progress.push(command); },
  });
  assert.deepEqual(progress, ["P", "POLY R2 D3", "P"]);
  assert.equal(legacyFw.device.getSnapshot().drawCount, 9);
  await legacySession.close();
});

test("v2 times only the running command, excluding time spent queued or paused", async (t) => {
  const fw = new VirtualEsp32Firmware({}, { commandExecDelayMs: 45 });
  const hub = new VirtualUsbHub(fw, "COM4");
  const session = new SerialCommandSession("COM4", 115200, {
    portFactory: hub.createPortFactory(), controlLineSettleMs: 1, resetDetectWindowMs: 5, baudSwitchSettleMs: 5,
  });
  t.after(() => session.close());
  await session.send(Array(8).fill("I"), {
    ackTimeoutMs: 160,
    retries: 0,
    onProgress: async ({ index }) => {
      if (index !== 1) return;
      await session.sendControlOp(V2CtrlOp.PAUSE);
      await new Promise((resolve) => setTimeout(resolve, 220));
      await session.sendControlOp(V2CtrlOp.RESUME);
    },
  });
  assert.equal(fw.stats.maxQueueDepthObserved, 8);
  assert.equal(session.lastExecutedSeq, 8);
});

test("A stalled EXEC and a rejected checkpoint both stop the accepted tail before returning", async (t) => {
  const faults = { commandExecDelayMs: 500 };
  const fw = new VirtualEsp32Firmware({}, faults);
  const hub = new VirtualUsbHub(fw, "COM4");
  const session = new SerialCommandSession("COM4", 115200, {
    portFactory: hub.createPortFactory(), controlLineSettleMs: 1, resetDetectWindowMs: 5, baudSwitchSettleMs: 5,
  });
  t.after(() => session.close());
  await assert.rejects(session.send(["I", "P"], { ackTimeoutMs: 60, retries: 0 }), /waiting for EXEC/u);
  assert.equal(fw.queueDepth, 0);
  faults.commandExecDelayMs = 30;
  await assert.rejects(session.send(["P", "P", "P"], {
    ackTimeoutMs: 300,
    retries: 0,
    onProgress: async () => { throw new Error("checkpoint write failed"); },
  }), /checkpoint write failed/u);
  assert.equal(fw.queueDepth, 0);
  assert.equal(fw.device.getSnapshot().drawCount, 1);
});

test("lost stop frames retry once, never report success without a confirmed abort", async (t) => {
  for (const lostFrames of [1, 2]) {
    const fw = new VirtualEsp32Firmware({}, { commandExecDelayMs: 150 });
    const hub = new VirtualUsbHub(fw, "COM4");
    const factory = hub.createPortFactory();
    let attempts = 0;
    const session = new SerialCommandSession("COM4", 115200, {
      portFactory: (options) => {
        const port = factory(options);
        const write = port.write.bind(port);
        port.write = (chunk, cb) => {
          const frame = Buffer.isBuffer(chunk) ? new CobsFrameDecoder().push(chunk).frames[0] : null;
          if (frame?.type === V2FrameType.CTRL && frame.payload[0] === V2CtrlOp.ABORT && ++attempts <= lostFrames) {
            queueMicrotask(() => cb?.(null));
            return true;
          }
          return write(chunk, cb);
        };
        return port;
      },
      controlLineSettleMs: 1, resetDetectWindowMs: 5, postBootSettleMs: 1, baudSwitchSettleMs: 5,
    });
    t.after(async () => { await session.close(); fw.hardReset(false); });
    await assert.rejects(session.send(Array(8).fill("P"), {
      ackTimeoutMs: 2000, retries: 0,
      onProgress: ({ index }) => { if (index === 1) void session.sendControlOp(V2CtrlOp.ABORT); },
    }), lostFrames === 1 ? /Execution stopped/u : /无法确认设备已经停笔/u);
    assert.equal(attempts, 2);
    if (lostFrames === 1) {
      assert.equal(fw.queueDepth, 0);
      assert.equal(fw.device.getSnapshot().drawCount, 1);
    }
  }
});

test("A new desktop instance can negotiate with an idle board left in v2", async () => {
  const fw = new VirtualEsp32Firmware();
  const hub = new VirtualUsbHub(fw, "COM4");
  const createSession = () => new SerialCommandSession("COM4", 115200, {
    portFactory: hub.createPortFactory(), controlLineSettleMs: 1, resetDetectWindowMs: 5, baudSwitchSettleMs: 5,
    helloTimeoutMs: 100,
  });
  const first = createSession();
  await first.send(["P", "P", "P"], { ackTimeoutMs: 1000, retries: 1 });
  await first.close({ preserveDeviceSession: true });
  assert.equal(fw.currentBaud, 921600);
  const next = createSession();
  try {
    await next.send(["P"], { ackTimeoutMs: 1000, retries: 1 });
    assert.equal(fw.device.getSnapshot().drawCount, 4);
    assert.equal(next.lastExecutedSeq, 1);
    assert.equal(next.lastAckedSeq, 1);
    assert.equal(fw.stats.resets, 0);
  } finally {
    await next.close();
  }
});

test("SerialCommandSession.close aborts a stalled open immediately instead of blocking 26s", async () => {
  const { EventEmitter } = await import("node:events");
  class HangingPort extends EventEmitter implements SerialPortLike {
    readonly path = "COM9";
    isOpen = false;
    open(cb?: (err?: Error | null) => void): void {
      this.isOpen = true;
      queueMicrotask(() => cb?.(null));
    }
    close(cb?: (err?: Error | null) => void): void {
      this.isOpen = false;
      this.emit("close");
      queueMicrotask(() => cb?.(null));
    }
    write(_data: string | Buffer | Uint8Array, cb?: (err?: Error | null) => void): boolean {
      queueMicrotask(() => cb?.(null));
      return true;
    }
    set(_opts: { dtr?: boolean; rts?: boolean; brk?: boolean }, cb?: (err?: Error | null) => void): void {
      queueMicrotask(() => cb?.(null));
    }
  }

  const session = new SerialCommandSession("COM9", 115200, {
    portFactory: () => new HangingPort(),
    controlLineSettleMs: 5,
    resetDetectWindowMs: 5_000,
  });

  const openPromise = session.open().catch((err: unknown) => err);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const closeStart = Date.now();
  await session.close();
  const result = await openPromise;
  assert.ok(Date.now() - closeStart < 500, "close() must abort open() immediately");
  assert.ok(result instanceof Error);
});

test("getAckTimeoutForCommand covers BT RESET LAST-PEER, BT CLEAR-PEER, POLY, and proportional jitter", () => {
  const timing = { buttonPressMs: 65, inputDelayMs: 45, homeMs: 1800 };
  assert.equal(getAckTimeoutForCommand("BT RESET LAST-PEER", 5_000, timing), 20_000);
  assert.equal(getAckTimeoutForCommand("BT CLEAR-PEER", 5_000, timing), 10_000);
  assert.ok(getAckTimeoutForCommand("POLY R100 D50", 5_000, timing) > 150 * 110);
  assert.ok(getAckTimeoutForCommand("M -255 0", 5_000, timing) > 255 * 110 + 5_000);
});

test("RecoverySessionStore serializes concurrent atomic writes without leaving .tmp files and throttles checkpoints", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "friendmaker-atomic-recovery-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const store = new RecoverySessionStore(root);
  const record = await store.createSession({
    commands: Array.from({ length: 250 }, () => "P"),
    resumePlan: {
      inputConfigCommand: "CFG INPUT 24 21 1800",
      initialCursor: { x: 16, y: 16 },
      segments: [
        {
          segmentIndex: 0,
          label: "Black",
          colorHex: "#000000",
          slotIndex: 0,
          resumePrefixCommands: [],
          firstCanvasPosition: { x: 16, y: 16 },
          bodyStartCommandIndex: 0,
          commandEndExclusive: 250,
        },
      ],
    },
    sourceLabel: "stress.png",
    profileSummary: {
      brushSize: 1,
      brushShape: "square",
      colorMode: "mono",
      templateId: "none",
      templateLabel: "无模板（正方形）",
      imageScalePercent: 100,
      imageOffsetXPercent: 0,
      imageOffsetYPercent: 0,
    },
    serialOptions: { baudRate: 115200, ackTimeoutMs: 5000, retries: 1 },
  });

  // Throttle check: 50 commands within 10ms should skip disk write, 100+ commands should write
  applyRecoveryProgress(record, 50);
  assert.equal(await store.scheduleProgressWrite(record), false);
  applyRecoveryProgress(record, 120);
  assert.equal(await store.scheduleProgressWrite(record), true);

  // 25 concurrent writes must serialize cleanly and produce valid JSON with 0 leftover .tmp files
  await Promise.all(
    Array.from({ length: 25 }, (_, i) => {
      applyRecoveryProgress(record, 121 + i);
      return store.writeSession(record);
    }),
  );
  applyRecoveryStatus(record, "paused");
  await store.flushSession(record);

  const loaded = await store.loadSession(record.jobId);
  assert.equal(loaded.status, "paused");
  assert.equal(loaded.completedCommands, 145);

  const files = await readdir(root);
  assert.equal(files.some((name) => name.endsWith(".tmp")), false);
});

test("web server exposes SSE /api/events, monotonic 400+ log tracking, planId compact generation, and TOCTOU lock", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "friendmaker-sse-server-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const activeWorkStates: boolean[] = [];
  const server = await startWebServer({
    port: 0,
    recoverySessionsRoot: root,
    onActiveWorkChanged: (active) => activeWorkStates.push(active),
  });
  t.after(async () => {
    await server.close();
  });

  // 1. Compact /api/generate returns planId + commandsPreview without full commands array
  const pngBuffer = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 255 } },
  })
    .png()
    .toBuffer();
  const genResp = await fetch(`${server.url}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      imageDataUrl: `data:image/png;base64,${pngBuffer.toString("base64")}`,
      size: 8,
      brushSize: 1,
      mode: "mono",
      compact: true,
    }),
  });
  assert.equal(genResp.status, 200);
  const genPayload = (await genResp.json()) as {
    planId?: string;
    commands?: string[];
    commandsPreview?: string[];
    stats?: { commandCount?: number };
  };
  assert.ok(genPayload.planId);
  assert.equal(genPayload.commands, undefined);
  assert.ok(Array.isArray(genPayload.commandsPreview));

  const rawPlanResp = await fetch(`${server.url}/api/plans/${encodeURIComponent(genPayload.planId)}/commands`);
  assert.equal(rawPlanResp.status, 200);
  const rawPlanLines = (await rawPlanResp.text()).trim().split("\n");
  assert.equal(rawPlanLines.length, genPayload.stats?.commandCount);

  // 2. Connect SSE /api/events and verify init + execution.log beyond 450 lines!
  const abortSse = new AbortController();
  const sseResp = await fetch(`${server.url}/api/events`, { signal: abortSse.signal });
  assert.equal(sseResp.status, 200);
  assert.match(sseResp.headers.get("content-type") ?? "", /text\/event-stream/u);

  const reader = sseResp.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate(sseText)) {
        return;
      }
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
      ]);
      if (chunk && !chunk.done && chunk.value) {
        sseText += decoder.decode(chunk.value, { stream: true });
      }
    }
  };

  await readUntil((text) => text.includes("event: init"));
  assert.ok(sseText.includes("event: init"));

  // 3. Fire 450 `I` commands (each emits 1 INFO line -> >450 total lines) AND test TOCTOU concurrent double-start
  const manyInfoCommands = Array.from({ length: 450 }, () => "I");
  const [startA, startB] = await Promise.all([
    fetch(`${server.url}/api/execution/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "simulate", commands: manyInfoCommands, ackDelayMs: 1 }),
    }),
    fetch(`${server.url}/api/execution/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "simulate", commands: manyInfoCommands, ackDelayMs: 1 }),
    }),
  ]);
  const statuses = [startA.status, startB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 400], "Concurrent double-start must be rejected by TOCTOU lock");

  // Wait for completion and verify monotonic lineOffset/totalLineCount > 450!
  await readUntil((text) => text.includes('"status":"completed"'), 5_000);
  abortSse.abort();
  reader.releaseLock();

  const statusResp = await fetch(`${server.url}/api/execution/status`);
  const statusPayload = (await statusResp.json()) as {
    execution: { status: string; lineOffset: number; totalLineCount: number; lines: string[] };
  };
  assert.equal(statusPayload.execution.status, "completed");
  assert.ok(statusPayload.execution.totalLineCount >= 450);
  assert.equal(statusPayload.execution.lines.length, 400);
  assert.equal(
    statusPayload.execution.lineOffset,
    statusPayload.execution.totalLineCount - 400,
  );
  assert.ok(activeWorkStates.includes(true) && activeWorkStates.at(-1) === false);

  // 4. Async dependency probe resolves without blocking event loop
  const missingProbe = await inspectPlatformIoPythonDependenciesAsync("/nonexistent/python3");
  assert.equal(missingProbe.state, "probe_failed");
});

test("SerialCommandSession handshakes at 115200 and upgrades when configured baudRate > 115200", async () => {
  const firmware = new VirtualEsp32Firmware(
    {},
    {
      commandExecDelayMs: 0,
    },
  );
  const hub = new VirtualUsbHub(firmware, "COM9");

  const session921k = new SerialCommandSession("COM9", 921600, {
    portFactory: hub.createPortFactory(),
    controlLineSettleMs: 1,
    resetDetectWindowMs: 5,
    postBootSettleMs: 1,
    baudSwitchSettleMs: 5,
  });
  await session921k.open();
  assert.equal(session921k.protocolVersion, 2);
  assert.equal(session921k.activeBaudRate, 921600);
  await session921k.send(["P", "M 1 0", "P"], { ackTimeoutMs: 2_000, retries: 1 });
  assert.equal(firmware.device.getSnapshot().drawCount, 2);
  await session921k.close();

  // Also test configured baudRate = 460800 caps maxV2Baud to 460800
  const firmware460 = new VirtualEsp32Firmware(
    {},
    {
      commandExecDelayMs: 0,
    },
  );
  const hub460 = new VirtualUsbHub(firmware460, "COM10");
  const session460k = new SerialCommandSession("COM10", 460800, {
    portFactory: hub460.createPortFactory(),
    controlLineSettleMs: 1,
    resetDetectWindowMs: 5,
    postBootSettleMs: 1,
    baudSwitchSettleMs: 5,
  });
  await session460k.open();
  assert.equal(session460k.protocolVersion, 2);
  assert.equal(session460k.activeBaudRate, 460800);
  await session460k.close();
});

test("Protocol v2 sliding window recovers from out-of-order ACK(ERR sequence expected) without burning retries", async () => {
  const firmware = new VirtualEsp32Firmware(
    {},
    {
      commandExecDelayMs: 2,
    },
  );
  const hub = new VirtualUsbHub(firmware, "COM11");

  // Intercept raw port writes to drop seq 4 once while simulating an ACK(ERR "sequence expected 4") for seq 5
  const baseFactory = hub.createPortFactory();
  let droppedSeq4Once = false;
  let injectedGapErr = false;
  const session = new SerialCommandSession("COM11", 115200, {
    portFactory: (opts) => {
      const inner = baseFactory(opts);
      const origWrite = inner.write.bind(inner);
      const decoder = new CobsFrameDecoder();
      inner.write = ((chunk: string | Buffer, cb?: (err?: Error | null) => void) => {
        if (Buffer.isBuffer(chunk)) {
          const decoded = decoder.push(chunk);
          for (const frame of decoded.frames) {
            if (frame.type === V2FrameType.CMD) {
              if (frame.seq === 4 && !droppedSeq4Once) {
                droppedSeq4Once = true;
                queueMicrotask(() => cb?.(null));
                return true;
              }
              if (frame.seq === 5 && !injectedGapErr) {
                injectedGapErr = true;
                const errWire = encodeAckWireFrame(
                  V2FrameType.ACK,
                  frame.sessionId,
                  frame.seq,
                  {
                    status: V2AckStatus.ERR,
                    rxCredits: 12,
                    btState: V2BtState.READY,
                    execFlags: 0,
                    ackedSeq: 3,
                    execSeq: 3,
                    text: "sequence expected 4",
                  },
                );
                queueMicrotask(() => {
                  inner.emit("data", errWire);
                });
              }
            }
          }
        }
        return origWrite(chunk, cb);
      }) as typeof inner.write;
      return inner;
    },
    controlLineSettleMs: 1,
    resetDetectWindowMs: 5,
    postBootSettleMs: 1,
    baudSwitchSettleMs: 5,
    ackResendMs: 40,
  });

  await session.open();
  const commands = Array.from({ length: 12 }, (_, idx) => (idx % 2 === 0 ? "P" : "M 1 0"));
  const lines: string[] = [];
  await session.send(commands, {
    ackTimeoutMs: 2_000,
    retries: 1,
    onDeviceLine: (line) => lines.push(line),
  });
  await session.close();

  assert.equal(droppedSeq4Once, true);
  assert.equal(injectedGapErr, true);
  assert.ok(lines.some((line) => line.includes("gap_retransmit")));
  assert.equal(firmware.device.getSnapshot().drawCount, 6);
});

test("ManagedSerialSessionSender wires TransportSupervisor for session reuse and COM re-enumeration hot-resume", async () => {
  const firmware = new VirtualEsp32Firmware(
    {},
    {
      commandExecDelayMs: 4,
      disconnectAtExecCounts: [6],
      reenumeratePathOnDisconnect: "COM7",
    },
  );
  const hub = new VirtualUsbHub(firmware, "COM4");

  const sessionManager = new SerialSessionManager(0, {
    portFactory: hub.createPortFactory(),
    controlLineSettleMs: 1,
    resetDetectWindowMs: 5,
    postBootSettleMs: 1,
    baudSwitchSettleMs: 5,
    hotPingTimeoutMs: 150,
    heartbeatIntervalMs: 80,
    livenessTimeoutMs: 350,
    ackResendMs: 40,
  });

  // Pre-open interactive session (like BT STATUS before starting draw)
  await sessionManager.send(["BT STATUS"], {
    path: "COM4",
    baudRate: 115200,
    ackTimeoutMs: 2_000,
    retries: 1,
  });
  assert.equal(sessionManager.snapshot().connected, true);
  assert.equal(sessionManager.snapshot().protocolVersion, 2);

  const sender = new ManagedSerialSessionSender(sessionManager, {
    listPorts: hub.listPorts,
    reconnectGraceMs: 5_000,
    reconnectBackoffBaseMs: 25,
    reconnectBackoffMaxMs: 80,
  });

  const commands = Array.from({ length: 24 }, (_, idx) => (idx % 2 === 0 ? "P" : "M 1 0"));
  const states: string[] = [];
  await sender.send(commands, {
    path: "COM4",
    baudRate: 115200,
    ackTimeoutMs: 2_000,
    retries: 1,
    onStateChange: (snap) => states.push(snap.state),
  });

  assert.ok(states.includes("RECONNECTING"), `Expected RECONNECTING in ${states.join(",")}`);
  assert.ok(states.includes("RESYNCING"), `Expected RESYNCING in ${states.join(",")}`);
  assert.equal(firmware.device.getSnapshot().drawCount, 12);
  // Session remains open and rebound to COM7 for post-draw commands!
  assert.equal(sessionManager.snapshot().connected, true);
  assert.equal(sessionManager.snapshot().portPath, "COM7");
  await sessionManager.disconnect({ force: true });
});

test("SimulatedDevice honors brushPickerRemembersSelection (true & false), handles UP/DOWN/LEFT/RIGHT in any order, tracks official slotColors on BC, and applies fastPalette timing", () => {
  // 1. Default real-Switch mode (brushPickerRemembersSelection: true)
  const memoryDevice = new SimulatedDevice({ canvasWidth: 64, canvasHeight: 64 });
  assert.deepEqual(
    memoryDevice.getSnapshot().slotColors,
    DEFAULT_PALETTE_SLOT_CELLS.map((cell) => cell.colorHex),
  );

  const targetSizes = [27, 13, 3, 1] as const;
  let prevBrush: { brushSize: 1 | 3 | 7 | 13 | 19 | 27; brushShape: "square" | "round" } | null =
    null;
  for (const size of targetSizes) {
    const switchCmds = serializeCommands(
      buildBrushSwitchCommands(
        { brushSize: size, brushShape: "square" },
        {
          from: prevBrush,
          exitSettleMs: 100,
          assumePickerResetsToDefault: false,
        },
      ),
    );
    for (const cmd of switchCmds) {
      const res = memoryDevice.executeRawCommand(cmd);
      assert.equal(res.ok, true, `Failed command: ${cmd}`);
    }
    const snap = memoryDevice.getSnapshot();
    assert.equal(snap.brushSize, size);
    assert.equal(snap.brushShape, "square");
    prevBrush = { brushSize: size, brushShape: "square" };
  }

  // Discrete UP/DOWN/LEFT/RIGHT button taps inside brush picker work cleanly in any order
  for (const cmd of ["BTN X", "BTN X", "BTN RIGHT", "BTN RIGHT", "BTN UP", "BTN A", "BTN A", "BTN A"]) {
    assert.equal(memoryDevice.executeRawCommand(cmd).ok, true);
  }
  assert.equal(memoryDevice.getSnapshot().brushSize, 7);
  assert.equal(memoryDevice.getSnapshot().brushShape, "round");

  // 2. Legacy reset-to-(0,2) mode (brushPickerRemembersSelection: false)
  const resetDevice = new SimulatedDevice({
    canvasWidth: 64,
    canvasHeight: 64,
    brushPickerRemembersSelection: false,
  });
  for (const size of targetSizes) {
    const switchCmds = serializeCommands(
      buildBrushSwitchCommands(
        { brushSize: size, brushShape: "square" },
        { exitSettleMs: 100, assumePickerResetsToDefault: true },
      ),
    );
    for (const cmd of switchCmds) {
      assert.equal(resetDevice.executeRawCommand(cmd).ok, true);
    }
    assert.equal(resetDevice.getSnapshot().brushSize, size);
    assert.equal(resetDevice.getSnapshot().brushShape, "square");
  }

  // 3. BC updates slotColors from OFFICIAL_COLOR_GRID and matches fastPalette: true duration exactly
  const expectedFastMs = estimateBasicPaletteConfigDurationMs(2, 0, 11, DEFAULT_SAFE_INPUT_TIMING, {
    fastPalette: true,
  });
  const slowMs = estimateBasicPaletteConfigDurationMs(2, 0, 11, DEFAULT_SAFE_INPUT_TIMING, {
    fastPalette: false,
  });
  const bcRes = memoryDevice.executeRawCommand("BC 2 0 11");
  assert.equal(bcRes.ok, true);
  assert.equal(memoryDevice.getSnapshot().slotColors[2], OFFICIAL_COLOR_GRID[0]?.[11]);
  assert.equal(bcRes.simulatedDurationMs, expectedFastMs);
  assert.ok(bcRes.simulatedDurationMs < slowMs);

  // BC RESET restores initial slot colors
  assert.equal(memoryDevice.executeRawCommand("BC RESET").ok, true);
  assert.equal(memoryDevice.getSnapshot().slotColors[2], DEFAULT_PALETTE_SLOT_CELLS[2]?.colorHex);
});

test("FILL ACK timeout, HELLO FILL capability negotiation, and /api/generate contourFill passthrough", async (t) => {
  // 1. FILL ACK timeout calculation covers default & custom settle parameters + margin
  const defaultFillTimeout = getAckTimeoutForCommand("FILL", 2_000, DEFAULT_SAFE_INPUT_TIMING);
  const customFillTimeout = getAckTimeoutForCommand(
    "FILL 2000 3500 2000 1",
    2_000,
    DEFAULT_SAFE_INPUT_TIMING,
  );
  assert.ok(defaultFillTimeout >= 6_000, `Expected default FILL timeout >= 6000ms, got ${defaultFillTimeout}`);
  assert.ok(customFillTimeout > defaultFillTimeout + 5_000);
  assert.equal(getAckTimeoutForCommand("FILL bad args", 2_000, DEFAULT_SAFE_INPUT_TIMING), 10_000);

  // 2. VirtualEsp32Firmware advertises FILL in HELLO CAPS and SerialCommandSession parses it
  const fw = new VirtualEsp32Firmware({ canvasWidth: 32, canvasHeight: 32 }, { commandExecDelayMs: 0 });
  const hub = new VirtualUsbHub(fw, "COM12");
  const session = new SerialCommandSession("COM12", 115200, {
    portFactory: hub.createPortFactory(),
    controlLineSettleMs: 1,
    resetDetectWindowMs: 5,
    postBootSettleMs: 1,
    baudSwitchSettleMs: 5,
  });
  await session.open();
  assert.equal(session.hasCapability("FILL"), true);
  assert.equal(session.hasCapability("POLY"), true);
  await session.close();

  // 3. Web server /api/generate merges contourFill & brushPickerRemembersSelection into profile.turbo and returns fill stats
  const server = await startWebServer({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await server.close();
  });

  // Solid red 256x256 opaque image in official mode triggers Tier 1 global background pre-fill
  const redPng = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 212, g: 39, b: 0, alpha: 255 } },
  })
    .png()
    .toBuffer();
  const resp = await fetch(`${server.url}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      imageDataUrl: `data:image/png;base64,${redPng.toString("base64")}`,
      size: 256,
      brushSize: 1,
      mode: "official",
      contourFill: "hybrid",
      brushPickerRemembersSelection: false,
      compact: true,
    }),
  });
  assert.equal(resp.status, 200);
  const payload = (await resp.json()) as {
    profile: {
      contourFill?: string;
      brushPickerRemembersSelection?: boolean;
      turbo?: { contourFill?: string; brushPickerRemembersSelection?: boolean };
    };
    stats: {
      fillCount?: number;
      backgroundPreFilled?: boolean;
      contourFillLayers?: number;
    };
  };
  assert.equal(payload.profile.contourFill, "hybrid");
  assert.equal(payload.profile.turbo?.contourFill, "hybrid");
  assert.equal(payload.profile.brushPickerRemembersSelection, false);
  assert.equal(payload.profile.turbo?.brushPickerRemembersSelection, false);
  assert.equal(typeof payload.stats.fillCount, "number");
  assert.equal(typeof payload.stats.backgroundPreFilled, "boolean");
  assert.equal(typeof payload.stats.contourFillLayers, "number");
});
