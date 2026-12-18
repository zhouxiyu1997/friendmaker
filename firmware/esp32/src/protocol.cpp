#include "protocol.h"

namespace {

bool failControllerInput(const char *&errorOut) {
  errorOut = "controller input report failed";
  return false;
}

}  // namespace

bool executeParsedCommand(
    const ParsedCommand &cmd,
    SwitchController &controller,
    Print *infoOutput,
    const char *&errorOut) {
  errorOut = nullptr;

  switch (cmd.kind) {
    case CommandKind::Noop:
      return true;

    case CommandKind::Info:
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO transport=%s\n", controller.transportName());
        controller.printTransportStatus(*infoOutput);
      }
      return true;

    case CommandKind::Hello:
      if (infoOutput != nullptr) {
        infoOutput->println(
            "INFO proto=2 max_baud=921600 window=16 queue=64 "
            "caps=COBS,CRC16,POLY,FILL,FAST_PALETTE,QUIET,OOB_CTRL,DIAG,HOLD_STEP,BT_PROFILE");
      }
      return true;

    case CommandKind::ProtoV2:
      return true;

    case CommandKind::BtReset:
      if (!controller.resetBluetooth(cmd.flag)) {
        errorOut = "bt reset failed";
        return false;
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=bt-reset requested_reconnect_last_peer=%s\n",
            cmd.flag ? "true" : "false");
      }
      return true;

    case CommandKind::BtClearPeer:
      if (!controller.clearBluetoothPeer()) {
        errorOut = "bt clear-peer failed";
        return false;
      }
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=bt-clear-peer");
      }
      return true;

    case CommandKind::BtProfile:
      if (!controller.setBluetoothProfile(cmd.btProfile)) {
        errorOut = "bt profile failed";
        return false;
      }
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO action=bt-profile mode=%s\n", btProfileModeName(cmd.btProfile));
      }
      return true;

    case CommandKind::BtDebug:
      controller.setVerboseInputLogging(cmd.flag);
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO action=bt-debug enabled=%s\n", cmd.flag ? "true" : "false");
      }
      return true;

    case CommandKind::CfgInput:
      controller.configureInputTiming(
          static_cast<uint16_t>(cmd.a),
          static_cast<uint16_t>(cmd.b),
          static_cast<uint16_t>(cmd.c));
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=input-config button=%ld delay=%ld home=%ld\n",
            static_cast<long>(cmd.a),
            static_cast<long>(cmd.b),
            static_cast<long>(cmd.c));
      }
      return true;

    case CommandKind::Timing:
      controller.configureTiming(
          static_cast<uint16_t>(cmd.a),
          static_cast<uint16_t>(cmd.b),
          cmd.flag,
          static_cast<uint16_t>(cmd.c),
          static_cast<uint16_t>(cmd.d));
      if (infoOutput != nullptr) {
        if (cmd.flag) {
          infoOutput->printf(
              "INFO action=timing press=%ld delay=%ld menu_press=%ld menu_delay=%ld\n",
              static_cast<long>(cmd.a),
              static_cast<long>(cmd.b),
              static_cast<long>(cmd.c),
              static_cast<long>(cmd.d));
        } else {
          infoOutput->printf(
              "INFO action=timing press=%ld delay=%ld\n",
              static_cast<long>(cmd.a),
              static_cast<long>(cmd.b));
        }
      }
      return true;

    case CommandKind::Home:
      if (!controller.moveHome()) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=home");
      }
      return true;

    case CommandKind::DrawPoint:
      if (!controller.drawStroke()) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=draw button=A");
      }
      return true;

    case CommandKind::ComboLR:
      if (!controller.pressButtons(controllerButtonMask(ControllerButton::L) |
                                   controllerButtonMask(ControllerButton::R))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=combo name=L+R");
      }
      return true;

    case CommandKind::PressButton:
      if (!controller.pressButton(cmd.button)) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO action=button name=%s\n", controllerButtonName(cmd.button));
      }
      return true;

    case CommandKind::Pause:
      controller.pause();
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=pause");
      }
      return true;

    case CommandKind::Resume:
      controller.resume();
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=resume");
      }
      return true;

    case CommandKind::End:
      controller.end();
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=end");
      }
      return true;

    case CommandKind::MoveCursor:
      if (!controller.moveCursor(static_cast<int>(cmd.a), static_cast<int>(cmd.b), cmd.moveMode)) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=move dx=%ld dy=%ld\n",
            static_cast<long>(cmd.a),
            static_cast<long>(cmd.b));
      }
      return true;

    case CommandKind::Stick:
      if (!controller.moveStick(
              static_cast<int>(cmd.a), static_cast<int>(cmd.b), static_cast<uint16_t>(cmd.c))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=stick x=%ld y=%ld ms=%ld\n",
            static_cast<long>(cmd.a),
            static_cast<long>(cmd.b),
            static_cast<long>(cmd.c));
      }
      return true;

    case CommandKind::DrawLine:
      if (!controller.drawLine(
              static_cast<int>(cmd.a), static_cast<int>(cmd.b), static_cast<uint8_t>(cmd.c))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=line dx=%ld dy=%ld stride=%ld\n",
            static_cast<long>(cmd.a),
            static_cast<long>(cmd.b),
            static_cast<long>(cmd.c));
      }
      return true;

    case CommandKind::DrawPoly:
      if (!controller.drawPolyline(cmd.poly, cmd.polyCount)) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO action=poly segments=%u\n", static_cast<unsigned>(cmd.polyCount));
      }
      return true;

    case CommandKind::Fill:
      if (!controller.executeBucketFill(
              static_cast<uint16_t>(cmd.a),
              static_cast<uint16_t>(cmd.b),
              static_cast<uint16_t>(cmd.c),
              cmd.flag)) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=fill switch=%ld fill=%ld return=%ld submenu=%u\n",
            static_cast<long>(cmd.a),
            static_cast<long>(cmd.b),
            static_cast<long>(cmd.c),
            cmd.flag ? 1u : 0u);
      }
      return true;

    case CommandKind::HoldButton:
      if (!controller.holdButton(cmd.button, static_cast<uint16_t>(cmd.a))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=hold button=%s ms=%ld\n",
            controllerButtonName(cmd.button),
            static_cast<long>(cmd.a));
      }
      return true;

    case CommandKind::TapButton:
      if (!controller.tapButton(cmd.button, static_cast<uint16_t>(cmd.a))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=tap button=%s count=%ld\n",
            controllerButtonName(cmd.button),
            static_cast<long>(cmd.a));
      }
      return true;

    case CommandKind::PaletteConfig:
      if (!controller.configurePaletteSlot(static_cast<int>(cmd.a), cmd.r, cmd.g, cmd.blue)) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=palette-config slot=%ld hex=#%02X%02X%02X\n",
            static_cast<long>(cmd.a),
            cmd.r,
            cmd.g,
            cmd.blue);
      }
      return true;

    case CommandKind::BasicColorReset:
      controller.resetBasicPaletteTracking();
      if (infoOutput != nullptr) {
        infoOutput->println("INFO action=basic-color-reset anchor=default-initial-slots");
      }
      return true;

    case CommandKind::BasicColorConfig:
      if (!controller.configureBasicPaletteSlot(
              static_cast<int>(cmd.a),
              static_cast<uint8_t>(cmd.b),
              static_cast<uint8_t>(cmd.c))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf(
            "INFO action=basic-color-config slot=%ld row=%ld col=%ld\n",
            static_cast<long>(cmd.a),
            static_cast<long>(cmd.b),
            static_cast<long>(cmd.c));
      }
      return true;

    case CommandKind::SelectColor:
      if (!controller.selectColor(static_cast<int>(cmd.a))) {
        return failControllerInput(errorOut);
      }
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO action=color slot=%ld\n", static_cast<long>(cmd.a));
      }
      return true;

    case CommandKind::Wait:
      if (!controller.waitMs(static_cast<uint16_t>(cmd.a))) {
        errorOut = "aborted";
        return false;
      }
      if (infoOutput != nullptr) {
        infoOutput->printf("INFO action=wait ms=%ld\n", static_cast<long>(cmd.a));
      }
      return true;

    default:
      errorOut = "unknown command";
      return false;
  }
}

bool executeCommand(const String &line, SwitchController &controller, String &error) {
  ParsedCommand cmd;
  const char *errStr = nullptr;
  if (!parseCanonicalCommand(line.c_str(), line.length(), cmd, errStr)) {
    error = errStr != nullptr ? errStr : "unknown command";
    return false;
  }
  const bool ok = executeParsedCommand(cmd, controller, &Serial, errStr);
  if (!ok) {
    error = errStr != nullptr ? errStr : "unknown error";
  }
  return ok;
}
