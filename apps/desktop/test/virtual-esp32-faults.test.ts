import assert from "node:assert/strict";
import test from "node:test";

import { SerialCommandSession } from "../src/serial/sender.js";
import { TransportSupervisor } from "../src/serial/transportSupervisor.js";
import { SimulatedDevice } from "../src/simulator/device.js";
import { SimulatedAckSender } from "../src/simulator/sender.js";
import { VirtualEsp32Firmware, VirtualUsbHub } from "../src/simulator/virtualTransport.js";

function buildDeterministicTestDrawing(): {
  commands: string[];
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

  return { commands };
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

test("Hot reconnect drains a long accepted queue exactly once before dispatching the rest", async (t) => {
  const fw = new VirtualEsp32Firmware({ initialCursor: { x: 1, y: 1 } }, {
    commandExecDelayMs: 35,
    disconnectAtExecCounts: [2],
    reenumeratePathOnDisconnect: "COM7",
  });
  const hub = new VirtualUsbHub(fw, "COM4");
  const supervisor = new TransportSupervisor({
    listPorts: hub.listPorts,
    reconnectBackoffBaseMs: 10,
    reconnectGraceMs: 2000,
    drainWaitTimeoutMs: 100,
    sessionOptions: {
      portFactory: hub.createPortFactory(), controlLineSettleMs: 1, resetDetectWindowMs: 5, baudSwitchSettleMs: 5,
    },
  });
  t.after(() => supervisor.close());
  const commands = [...Array(18).fill("M 1 0"), "POLY R1 D1", "P"];
  const progress: number[] = [];
  await supervisor.send(commands, {
    path: "COM4", baudRate: 115200, ackTimeoutMs: 500, retries: 1,
    onProgress: ({ index }) => { progress.push(index); },
  });
  assert.deepEqual(progress, commands.map((_, i) => i + 1));
  assert.equal(fw.device.getSnapshot().x, 20);
  assert.equal(fw.device.getSnapshot().totalCommandsExecuted, commands.length);
  assert.equal(fw.queueDepth, 0);
  assert.equal(supervisor.snapshot().totalReconnects, 1);
});

test("A reused path and USB model alone cannot authorize a reconnect", async (t) => {
  const fw = new VirtualEsp32Firmware({}, { commandExecDelayMs: 5, disconnectAtExecCounts: [1] });
  const hub = new VirtualUsbHub(fw, "COM4");
  const supervisor = new TransportSupervisor({
    listPorts: async () => [{ path: "COM4", label: "USB", vendorId: "10c4", productId: "ea60" }],
    reconnectGraceMs: 400,
    sessionOptions: {
      portFactory: hub.createPortFactory(), controlLineSettleMs: 1, resetDetectWindowMs: 5, baudSwitchSettleMs: 5,
    },
  });
  t.after(() => supervisor.close());
  await assert.rejects(
    supervisor.send(["P", "P"], { path: "COM4", baudRate: 115200, ackTimeoutMs: 500, retries: 1 }),
    /重新选择串口/u,
  );
  assert.equal(supervisor.snapshot().reconnectAttempts, 0);
  assert.equal(supervisor.state, "FAILED");
});

test("A reboot or BT failure requires manual canvas re-entry before any replay", async () => {
  for (const faults of [{ rebootAtExecCounts: [2] }, { btDropAtExecCounts: [3] }]) {
    const fw = new VirtualEsp32Firmware({}, { commandExecDelayMs: 5, ...faults });
    const hub = new VirtualUsbHub(fw, "COM4");
    const supervisor = new TransportSupervisor({
      listPorts: hub.listPorts,
      reconnectGraceMs: 3000,
      reconnectBackoffBaseMs: 20,
      sessionOptions: {
        portFactory: hub.createPortFactory(),
        controlLineSettleMs: 1,
        resetDetectWindowMs: 5,
        baudSwitchSettleMs: 5,
        hotPingTimeoutMs: 80,
      },
    });
    const progress: number[] = [];
    try {
      await assert.rejects(
        supervisor.send(["P", "M 1 0", "FILL", "P"], {
          path: "COM4",
          baudRate: 115200,
          ackTimeoutMs: 1000,
          retries: 1,
          onProgress: ({ index }) => { progress.push(index); },
        }),
        /重新进入绘图页/u,
      );
      assert.equal(supervisor.state, "FAILED");
      assert.ok(fw.stats.injectedReboots + fw.stats.injectedBtDrops === 1);
      assert.ok(progress.length <= 2);
      assert.equal(fw.queueDepth, 0);
    } finally {
      await supervisor.close();
    }
  }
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

test("Protocol v2 + TransportSupervisor executes atomic FILL 4-connected BFS flood fill (including Slot 8 BC/PC reuse) with 0 pixel diff under injected CRC/drop faults", async () => {
  // 1. Pre-fill full 32x32 canvas with Red via Slot 8 (BC 8 0 11 = #fe2500),
  //    then REUSE Slot 8 for Blue (BC 8 3 2 = #004ac0) to draw a closed 10x10 contour and FILL inside Red,
  //    then REUSE Slot 7 (PC 7 #12ab34) to draw a nested 4x4 contour and FILL inside Blue!
  const commands = [
    "T 24 21 40 45",
    "BC 8 0 11",
    "FILL",
    "BC 8 3 2",
    "M 6 6",
    "POLY R9 D9 L9 U9",
    "M 4 4",
    "FILL 650 600 650 1",
    "PC 7 #12AB34",
    "M -1 -1",
    "POLY R3 D3 L3 U3",
    "M 1 1",
    "FILL",
  ];

  const golden = new SimulatedDevice({
    canvasWidth: 32,
    canvasHeight: 32,
    enableCanvasBounds: true,
    initialCursor: { x: 0, y: 0 },
    initialBrushSize: 1,
    initialBrushShape: "square",
  });
  for (const cmd of commands) {
    assert.equal(golden.executeRawCommand(cmd).ok, true, `Golden failed on ${cmd}`);
  }
  const goldenColorFb = golden.getColorFramebuffer();
  let redCount = 0;
  let blueCount = 0;
  let greenCount = 0;
  for (const hex of goldenColorFb) {
    if (hex === "#fe2500") redCount += 1;
    else if (hex === "#004ac0") blueCount += 1;
    else if (hex === "#12ab34") greenCount += 1;
  }
  // Nested 4x4 green = 16 px inside 10x10 blue (100 - 16 = 84 px) inside 32x32 red (1024 - 100 = 924 px)
  assert.equal(greenCount, 16);
  assert.equal(blueCount, 84);
  assert.equal(redCount, 32 * 32 - 100);
  assert.equal(golden.getSnapshot().fillCount, 3);

  // 2. Run the exact same Slot-8/Slot-7 reuse FILL sequence through VirtualEsp32Firmware v2 under heavy faults!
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
      seed: 424242,
      txBitFlipRate: 0.1,
      rxBitFlipRate: 0.1,
      dropAckRate: 0.15,
      dropExecRate: 0.1,
      commandExecDelayMs: 2,
    },
  );
  const hub = new VirtualUsbHub(fw, "COM15");
  const supervisor = new TransportSupervisor({
    listPorts: hub.listPorts,
    reconnectGraceMs: 8_000,
    reconnectBackoffBaseMs: 20,
    sessionOptions: {
      portFactory: hub.createPortFactory(),
      controlLineSettleMs: 1,
      resetDetectWindowMs: 5,
      postBootSettleMs: 1,
      baudSwitchSettleMs: 5,
      ackResendMs: 40,
      heartbeatIntervalMs: 80,
      livenessTimeoutMs: 1_200,
    },
  });

  await supervisor.send(commands, {
    path: "COM15",
    baudRate: 115200,
    ackTimeoutMs: 5_000,
    retries: 6,
  });
  await supervisor.close();

  assert.equal(fw.device.getSnapshot().fillCount, 3);
  const diff = fw.device.compareColorFramebuffer(goldenColorFb);
  assert.equal(diff.mismatchedPixels, 0, "Fault-injected v2 Slot-8 reuse FILL must achieve 0 pixel diff");
});
