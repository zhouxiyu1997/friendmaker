import assert from "node:assert/strict";
import test from "node:test";

import { SerialCommandSession } from "../src/serial/sender.js";
import { TransportSupervisor } from "../src/serial/transportSupervisor.js";
import { SimulatedDevice } from "../src/simulator/device.js";
import { SimulatedAckSender } from "../src/simulator/sender.js";
import { VirtualEsp32Firmware, VirtualUsbHub } from "../src/simulator/virtualTransport.js";

function buildDeterministicTestDrawing(): {
  commands: string[];
  cursorAfterCommand: Array<{ x: number; y: number }>;
} {
  const commands: string[] = [
    "T 24 21 40 45",
    "C 0",
    "M 4 4",
    "POLY R8 D4 L8 U4",
  ];
  for (let row = 0; row < 10; row += 1) {
    commands.push("M 0 2");
    commands.push(row % 2 === 0 ? "L 12 0" : "L -12 0");
    commands.push("P");
  }
  commands.push("BC RESET");
  commands.push("BC 1 2 5");
  commands.push("M 2 -10");
  commands.push("POLY DR5 R4 UL3");
  for (let i = 0; i < 20; i += 1) {
    commands.push("M 1 0");
    commands.push("P");
  }

  // Run through a golden reference device to record exact post-command cursor positions for atomic rehome!
  const ref = new SimulatedDevice({
    canvasWidth: 64,
    canvasHeight: 64,
    enableCanvasBounds: true,
    initialCursor: { x: 0, y: 0 },
    initialBrushSize: 1,
    initialBrushShape: "square",
  });
  const cursorAfterCommand: Array<{ x: number; y: number }> = [];
  for (const cmd of commands) {
    const res = ref.executeRawCommand(cmd);
    assert.equal(res.ok, true, `Golden command failed: ${cmd} -> ${res.error}`);
    const snap = ref.getSnapshot();
    cursorAfterCommand.push({ x: snap.x, y: snap.y });
  }

  return { commands, cursorAfterCommand };
}

test("SimulatedAckSender supports full command parity (PC, BC, BC RESET, POLY, M D, T, HOLD, TAP, BT PROFILE) with physics timing", async () => {
  const sender = new SimulatedAckSender({
    canvasWidth: 64,
    canvasHeight: 64,
    enableCanvasBounds: true,
    initialCursor: { x: 32, y: 32 },
    initialBrushSize: 1,
    initialBrushShape: "square",
  });

  const commands = [
    "BT PROFILE lite",
    "T 24 21 40 45",
    "BC RESET",
    "BC 8 3 4",
    "PC 7 #FF4020",
    "C 7",
    "M -10 -10 D",
    "POLY R6 D4 L6 U4",
    "L 8 0 2",
    "HOLD A 120",
    "TAP B 3",
    "STICK -1 0 1500",
    "BT RESET LAST-PEER",
    "I",
  ];

  await sender.send(commands, {
    ackTimeoutMs: 5_000,
    retries: 1,
    ackDelayMs: 0,
  });

  const snap = sender.getDeviceSnapshot();
  assert.equal(snap.btProfile, "lite");
  assert.equal(snap.colorIndex, 7);
  assert.equal(snap.slotColors[7], "#FF4020");
  assert.equal(snap.x, 0, "STICK -1 0 1500 must clamp cursor to left canvas edge");
  assert.ok(snap.drawCount > 20);
  assert.ok(snap.simulatedTimeMs > 10_000, "Physics timing model must accumulate realistic duration");
});

test("Protocol v2 + TransportSupervisor achieves 0-pixel-diff under continuous CRC bit flips and dropped ACK/EXEC packets", async () => {
  const { commands } = buildDeterministicTestDrawing();

  // 1. Fault-free golden framebuffer
  const goldenDevice = new SimulatedDevice({
    canvasWidth: 64,
    canvasHeight: 64,
    enableCanvasBounds: true,
    initialCursor: { x: 0, y: 0 },
    initialBrushSize: 1,
    initialBrushShape: "square",
  });
  for (const cmd of commands) {
    goldenDevice.executeRawCommand(cmd);
  }
  const goldenFb = goldenDevice.getFramebuffer();

  // 2. Heavy continuous fault injection: 8% TX bit flips, 8% RX bit flips, 12% dropped ACKs, 12% dropped EXECs
  const faultyFw = new VirtualEsp32Firmware(
    {
      canvasWidth: 64,
      canvasHeight: 64,
      enableCanvasBounds: true,
      initialCursor: { x: 0, y: 0 },
      initialBrushSize: 1,
      initialBrushShape: "square",
    },
    {
      seed: 20261218,
      txBitFlipRate: 0.08,
      rxBitFlipRate: 0.08,
      dropAckRate: 0.12,
      dropExecRate: 0.12,
      latencyJitterMs: 4,
      commandExecDelayMs: 2,
    },
  );
  const hub = new VirtualUsbHub(faultyFw, "COM4");

  const supervisor = new TransportSupervisor({
    listPorts: hub.listPorts,
    reconnectGraceMs: 10_000,
    reconnectBackoffBaseMs: 20,
    sessionOptions: {
      portFactory: hub.createPortFactory(),
      controlLineSettleMs: 5,
      resetDetectWindowMs: 10,
      postBootSettleMs: 10,
      baudSwitchSettleMs: 15,
      ackResendMs: 60,
      heartbeatIntervalMs: 80,
      livenessTimeoutMs: 1_200,
    },
  });

  let completed = 0;
  await supervisor.send(commands, {
    path: "COM4",
    baudRate: 115200,
    ackTimeoutMs: 5_000,
    retries: 6,
    onProgress: ({ index }) => {
      completed = index;
    },
  });
  await supervisor.close();

  assert.equal(completed, commands.length);
  assert.ok(
    faultyFw.stats.injectedTxBitFlips + faultyFw.stats.injectedRxBitFlips > 0,
    "Test must actually inject bit flips",
  );
  assert.ok(
    faultyFw.stats.injectedDroppedAcks + faultyFw.stats.injectedDroppedExecs > 0,
    "Test must actually drop ACK/EXEC packets",
  );

  const diff = faultyFw.device.compareFramebuffer(goldenFb);
  assert.equal(diff.mismatchedPixels, 0, `Expected 0 pixel diff under fault injection, got ${diff.mismatchedPixels}`);
});

test("TransportSupervisor hot-resumes across mid-draw USB unplug + port path re-enumeration (COM4 -> COM7) with 0 duplicates and 0 pixel diff", async () => {
  const { commands } = buildDeterministicTestDrawing();

  const goldenDevice = new SimulatedDevice({
    canvasWidth: 64,
    canvasHeight: 64,
    enableCanvasBounds: true,
    initialCursor: { x: 0, y: 0 },
    initialBrushSize: 1,
    initialBrushShape: "square",
  });
  for (const cmd of commands) {
    goldenDevice.executeRawCommand(cmd);
  }
  const goldenFb = goldenDevice.getFramebuffer();

  const fw = new VirtualEsp32Firmware(
    {
      canvasWidth: 64,
      canvasHeight: 64,
      enableCanvasBounds: true,
      initialCursor: { x: 0, y: 0 },
      initialBrushSize: 1,
      initialBrushShape: "square",
    },
    {
      seed: 99,
      commandExecDelayMs: 3,
      disconnectAtExecCounts: [20],
      reenumeratePathOnDisconnect: "COM7",
    },
  );
  const hub = new VirtualUsbHub(fw, "COM4");

  const statesObserved: string[] = [];
  const supervisor = new TransportSupervisor({
    listPorts: hub.listPorts,
    reconnectGraceMs: 10_000,
    reconnectBackoffBaseMs: 25,
    onStateChange: (snap) => statesObserved.push(snap.state),
    sessionOptions: {
      portFactory: hub.createPortFactory(),
      controlLineSettleMs: 5,
      resetDetectWindowMs: 10,
      postBootSettleMs: 10,
      baudSwitchSettleMs: 15,
      hotPingTimeoutMs: 200,
    },
  });

  const executedProgressIndexes: number[] = [];
  await supervisor.send(commands, {
    path: "COM4",
    baudRate: 115200,
    ackTimeoutMs: 5_000,
    retries: 2,
    onProgress: ({ index }) => {
      executedProgressIndexes.push(index);
    },
  });

  assert.equal(supervisor.snapshot().portPath, "COM7", "Supervisor must rebind to COM7 via USB serialNumber");
  assert.equal(supervisor.snapshot().totalReconnects, 1);
  assert.ok(statesObserved.includes("RECONNECTING"));
  assert.ok(statesObserved.includes("RESYNCING"));
  assert.equal(fw.stats.resets, 0, "Hot resume must not reset ESP32");
  assert.equal(executedProgressIndexes.length, commands.length, "Every command must report progress once");
  assert.equal(
    fw.device.getSnapshot().totalCommandsExecuted,
    commands.length,
    "Zero duplicate commands executed on ESP32",
  );

  const diff = fw.device.compareFramebuffer(goldenFb);
  assert.equal(diff.mismatchedPixels, 0);
  await supervisor.close();
});

test("TransportSupervisor recovers from ESP32 brownout reboot + Switch BT drop via BT RESET LAST-PEER and atomic cursor rehome with 0 pixel diff", async () => {
  const { commands, cursorAfterCommand } = buildDeterministicTestDrawing();

  const goldenDevice = new SimulatedDevice({
    canvasWidth: 64,
    canvasHeight: 64,
    enableCanvasBounds: true,
    initialCursor: { x: 0, y: 0 },
    initialBrushSize: 1,
    initialBrushShape: "square",
  });
  for (const cmd of commands) {
    goldenDevice.executeRawCommand(cmd);
  }
  const goldenFb = goldenDevice.getFramebuffer();

  const fw = new VirtualEsp32Firmware(
    {
      canvasWidth: 64,
      canvasHeight: 64,
      enableCanvasBounds: true,
      initialCursor: { x: 0, y: 0 },
      initialBrushSize: 1,
      initialBrushShape: "square",
    },
    {
      seed: 42,
      commandExecDelayMs: 2,
      rebootAtExecCounts: [18],
      btDropAtExecCounts: [45],
    },
  );
  const hub = new VirtualUsbHub(fw, "COM4");

  const supervisor = new TransportSupervisor({
    listPorts: hub.listPorts,
    reconnectGraceMs: 10_000,
    reconnectBackoffBaseMs: 20,
    btReconnectTimeoutMs: 5_000,
    btPollIntervalMs: 20,
    sessionOptions: {
      portFactory: hub.createPortFactory(),
      controlLineSettleMs: 5,
      resetDetectWindowMs: 15,
      postBootSettleMs: 15,
      baudSwitchSettleMs: 15,
      hotPingTimeoutMs: 120,
    },
  });

  let recoveryPrefixCalls = 0;
  await supervisor.send(commands, {
    path: "COM4",
    baudRate: 115200,
    ackTimeoutMs: 5_000,
    retries: 2,
    buildRecoveryPrefix: (completedCount) => {
      recoveryPrefixCalls += 1;
      // Atomic cursor-rehome to (0,0) then jump directly to the exact checkpointed cursor position!
      const pos = completedCount > 0 ? cursorAfterCommand[completedCount - 1]! : { x: 0, y: 0 };
      const prefixCommands = ["T 24 21 40 45", "H"];
      if (completedCount >= 35) {
        prefixCommands.push("C 1");
      } else {
        prefixCommands.push("C 0");
      }
      if (pos.x !== 0 || pos.y !== 0) {
        prefixCommands.push(`M ${pos.x} ${pos.y}`);
      }
      return { prefixCommands, resumeCommandIndex: completedCount };
    },
  });
  await supervisor.close();

  assert.ok(fw.stats.injectedReboots >= 1);
  assert.ok(fw.stats.injectedBtDrops >= 1);
  assert.ok(recoveryPrefixCalls >= 2, `Expected recovery prefix for both reboot & BT drop, got ${recoveryPrefixCalls}`);
  const diff = fw.device.compareFramebuffer(goldenFb);
  assert.equal(diff.mismatchedPixels, 0, "Atomic cursor-rehome recovery must achieve 0 pixel diff");
});

test("Legacy v1 serial link survives 50% interleaved ANSI ESP-IDF logs glued to ACKs", async () => {
  const fw = new VirtualEsp32Firmware(
    {
      canvasWidth: 32,
      canvasHeight: 32,
      enableCanvasBounds: true,
      initialCursor: { x: 0, y: 0 },
      initialBrushSize: 1,
      initialBrushShape: "square",
    },
    {
      seed: 777,
      legacyV1Only: true,
      interleaveIdfLogRate: 0.5,
    },
  );
  const hub = new VirtualUsbHub(fw, "COM6");
  const session = new SerialCommandSession("COM6", 115200, {
    portFactory: hub.createPortFactory(),
    controlLineSettleMs: 5,
    resetDetectWindowMs: 10,
    postBootSettleMs: 10,
  });

  const logs: string[] = [];
  const cmds = ["M 2 2", "P", "L 5 0", "M 0 2", "L -5 0", "P"];
  await session.send(cmds, {
    ackTimeoutMs: 5_000,
    retries: 2,
    onDeviceLine: (line) => logs.push(line),
  });
  await session.close();

  assert.equal(fw.device.getSnapshot().drawCount, 14);
  assert.ok(logs.some((line) => line.includes("BT_HCI")));
});
