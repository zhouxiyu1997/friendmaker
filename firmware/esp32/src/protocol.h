#pragma once

#include <Arduino.h>

#include "controller.h"
#include "protocol_parser.h"

bool executeParsedCommand(
    const ParsedCommand &cmd,
    SwitchController &controller,
    Print *infoOutput,
    const char *&errorOut);

// Legacy String wrapper retained for compatibility.
bool executeCommand(const String &line, SwitchController &controller, String &error);
