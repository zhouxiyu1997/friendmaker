import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  formatMissingSelectedUploadPortMessage,
  formatSelectedUploadPortFailureMessage,
  isEspIdfPythonDependencyFailure,
  isUploadPortFailure,
  refreshFirmwareRootForFlash,
  startWebServer,
  summarizePlatformIoFailure,
} from "../src/web/server.js";

test("summarizePlatformIoFailure prefers the actionable esptool line over the echoed command", () => {
  const summary = summarizePlatformIoFailure(
    [
      "$ /Users/demo/.platformio/penv/bin/pio run -e esp32dev_wireless -t upload --upload-port /dev/cu.usbserial-0001",
      "Configuring upload protocol...",
      "AVAILABLE: esptool",
      "CURRENT: upload_protocol = esptool",
      "Looking for upload port...",
      "A fatal error occurred: Failed to connect to ESP32: Timed out waiting for packet header",
    ].join("\n"),
    1,
  );

  assert.equal(
    summary,
    "A fatal error occurred: Failed to connect to ESP32: Timed out waiting for packet header",
  );
});

test("summarizePlatformIoFailure surfaces ESP-IDF linker parsing failures", () => {
  const summary = summarizePlatformIoFailure(
    [
      "$ /Users/demo/.friend-maker/tooling/platformio/penv/bin/pio run -e esp32dev_wireless -t upload",
      "Linking .pio/build/esp32dev_wireless/firmware.elf",
      "linker script generation failed for /Users/demo/.friend-maker/tooling/platformio/packages/framework-espidf/components/esp_system/ld/esp32/sections.ld.in",
      "ERROR: failed to parse /Users/demo/.friend-maker/tooling/platformio/packages/framework-espidf/components/esp_phy/linker.lf",
      "Expected end of text, found 'i'  (at char 0), (line:1, col:1)",
      "*** [.pio/build/esp32dev_wireless/sections.ld] Error 1",
    ].join("\n"),
    1,
  );

  assert.equal(
    summary,
    "linker script generation failed for /Users/demo/.friend-maker/tooling/platformio/packages/framework-espidf/components/esp_system/ld/esp32/sections.ld.in",
  );
});

test("isUploadPortFailure recognizes upload-port-specific serial failures", () => {
  assert.equal(
    isUploadPortFailure("could not open port 'COM7': FileNotFoundError(2, 'The system cannot find the file specified.', None, 2)"),
    true,
  );
  assert.equal(
    isUploadPortFailure("Compiling .pio/build/esp32dev_wireless/src/main.cpp.o"),
    false,
  );
});

test("isEspIdfPythonDependencyFailure recognizes missing modules and pyparsing linker parsing failures", () => {
  assert.equal(
    isEspIdfPythonDependencyFailure("ModuleNotFoundError: No module named 'idf_component_manager'"),
    true,
  );
  assert.equal(
    isEspIdfPythonDependencyFailure("ERROR: failed to parse /tmp/framework-espidf/components/esp_phy/linker.lf"),
    true,
  );
  assert.equal(
    isEspIdfPythonDependencyFailure("A fatal error occurred: Failed to connect to ESP32"),
    false,
  );
});

test("firmware flash keeps the user on the selected upload port when that port disappears", () => {
  assert.equal(
    formatMissingSelectedUploadPortMessage("COM7"),
    "Selected port COM7 is no longer detected. Reconnect the board or choose a different port and retry.",
  );
});

test("firmware flash reports port-specific upload failures without switching to auto-detect", () => {
  assert.equal(
    formatSelectedUploadPortFailureMessage(
      "COM7",
      "could not open port 'COM7': Permission denied",
    ),
    "Upload failed on the selected port COM7. could not open port 'COM7': Permission denied Reconnect the board, make sure no other app is using the port, or choose a different port and retry.",
  );
});

test("firmware flash refreshes the writable firmware root before compiling", async (t) => {
  const initialRoot = await mkdtemp(path.join(os.tmpdir(), "friend-maker-firmware-initial-"));
  const refreshedRoot = await mkdtemp(path.join(os.tmpdir(), "friend-maker-firmware-refreshed-"));
  const recoverySessionsRoot = await mkdtemp(path.join(os.tmpdir(), "friend-maker-firmware-recovery-"));
  const server = await startWebServer({
    port: 0,
    firmwareRoot: initialRoot,
    refreshFirmwareRoot: async () => refreshedRoot,
    recoverySessionsRoot,
  });

  t.after(async () => {
    await server.close();
    await rm(initialRoot, { recursive: true, force: true });
    await rm(refreshedRoot, { recursive: true, force: true });
    await rm(recoverySessionsRoot, { recursive: true, force: true });
  });

  assert.equal(await refreshFirmwareRootForFlash(), refreshedRoot);
});

test("esp32 wireless firmware keeps a 2MB-compatible upload header for generic boards", async () => {
  const platformioSource = await readFile(
    new URL("../../../firmware/esp32/platformio.ini", import.meta.url),
    "utf8",
  );

  const hasDirectSettingsInWirelessEnv =
    /\[env:esp32dev_wireless\][\s\S]*board_build\.esp-idf\.sdkconfig_path\s*=\s*sdkconfig\.esp32dev_wireless[\s\S]*board_upload\.flash_size\s*=\s*2MB/u.test(
      platformioSource,
    );
  const hasInherited2MbSettings =
    /\[env:esp32dev_wireless_base\][\s\S]*board_build\.esp-idf\.sdkconfig_path\s*=\s*sdkconfig\.esp32dev_wireless[\s\S]*board_upload\.flash_size\s*=\s*2MB[\s\S]*\[env:esp32dev_wireless\][\s\S]*extends\s*=\s*env:esp32dev_wireless_base/u.test(
      platformioSource,
    );

  assert.equal(
    hasDirectSettingsInWirelessEnv || hasInherited2MbSettings,
    true,
  );
  assert.match(
    platformioSource,
    /\[env:esp32dev_wireless_switch2\][\s\S]*-DSWITCH_2=1/u,
  );
  assert.match(
    platformioSource,
    /\[env:esp32dev_wireless_switch_lite\][\s\S]*-DSWITCH_LITE=1/u,
  );
});

test("controller firmware keeps deterministic BT identity, SDP PnP ID, NVS peer persistence, and single-owner HID engine", async () => {
  const firmwareSource = await readFile(
    new URL("../../../firmware/esp32/src/classic_bt_controller_transport.cpp", import.meta.url),
    "utf8",
  );

  assert.match(firmwareSource, /deriveDeterministicBaseMac/u);
  assert.match(firmwareSource, /BTA_DmSetLocalDiRecord/u);
  assert.match(firmwareSource, /nvs_get_blob\(handle,\s*"peer_addr"/u);
  assert.match(firmwareSource, /nvs_set_blob\(handle,\s*"peer_addr"/u);
  assert.match(firmwareSource, /esp_bt_sleep_disable\(\)/u);
  assert.match(firmwareSource, /esp_bt_gap_set_qos\(param->open\.bd_addr,\s*kGapQosTPollSlots\)/u);
  assert.match(firmwareSource, /void ClassicBtControllerTransport::hidEngineLoop\(\)/u);
  assert.match(firmwareSource, /bool ClassicBtControllerTransport::setHeldState\(/u);
  assert.match(
    firmwareSource,
    /Fast bond-preserving reconnect path: disconnect HID WITHOUT vc_unplug/u,
  );
});

test("controller firmware routes button and stick inputs through single-owner setHeldState with opt-in debug logging", async () => {
  const classicTransportSource = await readFile(
    new URL("../../../firmware/esp32/src/classic_bt_controller_transport.cpp", import.meta.url),
    "utf8",
  );

  assert.match(classicTransportSource, /void ClassicBtControllerTransport::logInputReportIfEnabled\(/u);
  assert.match(
    classicTransportSource,
    /logInputReportIfEnabled\("button", "press"[\s\S]*setHeldState\(buttonsMask, 0, 0, holdMs, false\)[\s\S]*logInputReportIfEnabled\("button", "release"/u,
  );
  assert.match(
    classicTransportSource,
    /logInputReportIfEnabled\("button-reliable", "press"[\s\S]*setHeldState\(buttonsMask, 0, 0, holdMs, true\)[\s\S]*logInputReportIfEnabled\("button-reliable", "release"/u,
  );
  assert.match(
    classicTransportSource,
    /logInputReportIfEnabled\("stick", "press"[\s\S]*setHeldState\(0, sx, sy, holdMs, false\)[\s\S]*logInputReportIfEnabled\("stick", "release"/u,
  );
});

test("controller firmware uses reliable palette navigation and continuous held-A drawing primitives", async () => {
  const controllerSource = await readFile(
    new URL("../../../firmware/esp32/src/controller.cpp", import.meta.url),
    "utf8",
  );
  const configSource = await readFile(
    new URL("../../../firmware/esp32/src/config.h", import.meta.url),
    "utf8",
  );
  const senderSource = await readFile(
    new URL("../src/serial/sender.ts", import.meta.url),
    "utf8",
  );
  const paletteBody = /bool SwitchController::configurePaletteSlot[\s\S]*?(?=bool SwitchController::configureBasicPaletteSlot)/u
    .exec(controllerSource)?.[0] ?? "";

  assert.match(configSource, /COLOR_PALETTE_MENU_INPUT_DELAY_MS = 150/u);
  assert.match(senderSource, /from "\.\.\/protocol\/paletteTiming\.js"/u);
  assert.match(controllerSource, /bool SwitchController::openPaletteSlot\(int slotIndex\)/u);
  assert.match(paletteBody, /openPaletteSlot\(slotIndex\)/u);
  assert.match(
    paletteBody,
    /for \(uint16_t step = 0; step < valueDropSteps; step \+= 1\)[\s\S]*ControllerButton::DpadDown/u,
  );
  assert.match(controllerSource, /transport_\.setHeldState\(comboMask, 0, 0, buttonPressMs_\)/u);
});

test("controller firmware logs and auto-accepts bluetooth pairing prompts", async () => {
  const firmwareSource = await readFile(
    new URL("../../../firmware/esp32/src/classic_bt_controller_transport.cpp", import.meta.url),
    "utf8",
  );

  assert.match(
    firmwareSource,
    /ESP_BT_GAP_PIN_REQ_EVT[\s\S]*INFO bt pin-request[\s\S]*esp_bt_gap_pin_reply[\s\S]*INFO bt pin-reply/u,
  );
  assert.match(
    firmwareSource,
    /ESP_BT_GAP_CFM_REQ_EVT[\s\S]*INFO bt confirm-request[\s\S]*esp_bt_gap_ssp_confirm_reply[\s\S]*INFO bt confirm-reply/u,
  );
  assert.match(
    firmwareSource,
    /ESP_BT_GAP_KEY_NOTIF_EVT[\s\S]*INFO bt passkey-notify/u,
  );
  assert.match(
    firmwareSource,
    /ESP_BT_GAP_KEY_REQ_EVT[\s\S]*INFO bt passkey-request/u,
  );
  assert.match(
    firmwareSource,
    /ESP_BT_GAP_AUTH_CMPL_EVT[\s\S]*INFO bt auth status=%d peer=%s device=\\"%s\\"/u,
  );
});

test("firmware flasher hides legacy Switch firmware and exposes Switch1/Lite plus Switch 2", async () => {
  const pageSource = await readFile(
    new URL("../src/web/static/index.html", import.meta.url),
    "utf8",
  );
  const appSource = await readFile(
    new URL("../src/web/static/app.js", import.meta.url),
    "utf8",
  );
  const serverSource = await readFile(
    new URL("../src/web/server.ts", import.meta.url),
    "utf8",
  );

  assert.match(pageSource, /固件版本/u);
  assert.match(pageSource, /zhouxiyu1997\.github\.io\/friendmaker\//u);
  assert.match(pageSource, /前往手柄测试/u);
  assert.match(appSource, /switchModelId:\s*"switch_lite"/u);
  assert.match(appSource, /firmwareWebFlasherHint/u);
  assert.match(appSource, /若改用网页端，请刷入与当前选择的 .* 对应的版本/u);
  assert.match(
    appSource,
    /state\.firmwareSwitchModels = Array\.isArray\(payload\.switchModels\) \? payload\.switchModels : \[\]/u,
  );
  assert.match(serverSource, /switchModels:\s*VISIBLE_SWITCH_MODELS/u);
  assert.match(serverSource, /id:\s*"switch"[\s\S]*label:\s*"老版固件"[\s\S]*hidden:\s*true/u);
  assert.match(serverSource, /id:\s*"switch_lite"[\s\S]*label:\s*"Switch1 和 Lite 固件"[\s\S]*recommended:\s*true/u);
  assert.doesNotMatch(serverSource, /label:\s*"Switch \/ OLED \/ V2"/u);
  assert.match(serverSource, /id:\s*"switch2"[\s\S]*label:\s*"Switch 2"/u);
  assert.match(
    serverSource,
    /const DEFAULT_SWITCH_MODEL_ID: SwitchModelId = "switch_lite"/u,
  );
  assert.match(
    serverSource,
    /const switchModelId = body\.switchModelId[\s\S]*getSwitchModel\(body\.switchModelId\)\.id[\s\S]*: DEFAULT_SWITCH_MODEL_ID/u,
  );
  assert.match(
    serverSource,
    /case "switch2":[\s\S]*SWITCH_2_UPLOAD_ENVIRONMENT_ID[\s\S]*case "switch_lite":[\s\S]*SWITCH_LITE_UPLOAD_ENVIRONMENT_ID/u,
  );
  assert.match(
    serverSource,
    /function getFirmwareUploadEnvironmentLabel[\s\S]*SWITCH_2_UPLOAD_ENVIRONMENT_ID[\s\S]*Switch 2[\s\S]*SWITCH_LITE_UPLOAD_ENVIRONMENT_ID[\s\S]*Switch1 和 Lite/u,
  );
});

test("controller firmware can clear the stored bluetooth peer", async () => {
  const firmwareSource = await readFile(
    new URL("../../../firmware/esp32/src/classic_bt_controller_transport.cpp", import.meta.url),
    "utf8",
  );
  const protocolSource = await readFile(
    new URL("../../../firmware/esp32/src/protocol.cpp", import.meta.url),
    "utf8",
  );
  const parserSource = await readFile(
    new URL("../../../firmware/esp32/src/protocol_parser.cpp", import.meta.url),
    "utf8",
  );

  assert.match(
    firmwareSource,
    /clearStoredPeer\(\)[\s\S]*clearBondedPeerDevices\(\)[\s\S]*clearPersistedPeerAddress\(\)/u,
  );
  assert.match(
    firmwareSource,
    /clearBondedPeerDevices\(\)[\s\S]*esp_bt_gap_get_bond_device_num\(\)[\s\S]*esp_bt_gap_get_bond_device_list[\s\S]*esp_bt_gap_remove_bond_device/u,
  );
  assert.match(
    firmwareSource,
    /clearPersistedPeerAddress\(\)[\s\S]*nvs_erase_key\(handle, "peer_addr"\)/u,
  );
  assert.match(
    parserSource,
    /tok\[1\]\.equals\("CLEAR-PEER"\)[\s\S]*CommandKind::BtClearPeer/u,
  );
  assert.match(
    protocolSource,
    /case CommandKind::BtClearPeer:[\s\S]*controller\.clearBluetoothPeer\(\)[\s\S]*INFO action=bt-clear-peer/u,
  );
});
