import { createBasicPaletteTimingState } from "../protocol/paletteTiming.js";
import {
  createSessionId,
  formatSequencedCommand,
  parseSequencedAck,
} from "../protocol/sequencing.js";
import {
  DEFAULT_SAFE_INPUT_TIMING,
  isControllerInputReportFailure,
  parseInputConfigCommand,
  parseTimingCommand,
} from "../protocol/timing.js";
import { getAckTimeoutForCommand, updateBasicPaletteStateForCommand } from "../serial/sender.js";
import type { ProgressUpdate, SenderControls } from "../types.js";
import { SimulatedDevice, type SimulatedDeviceOptions, type SimulatedDeviceSnapshot } from "./device.js";

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Execution stopped."));
      return;
    }

    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(new Error("Execution stopped."));
    };

    const timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`Timed out waiting for ACK after ${timeoutMs}ms.`));
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class SimulatedAckSender implements SenderControls {
  private readonly device: SimulatedDevice;
  private paused = false;
  private stopped = false;
  private abortController: AbortController | null = null;

  constructor(deviceOptions?: SimulatedDeviceOptions) {
    this.device = new SimulatedDevice(deviceOptions);
  }

  getDeviceSnapshot(): SimulatedDeviceSnapshot {
    return this.device.getSnapshot();
  }

  getFramebuffer(): Int16Array {
    return this.device.getFramebuffer();
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  stop(): void {
    this.stopped = true;
    this.abortController?.abort();
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.paused && !this.stopped) {
      await delay(25);
    }
  }

  async send(
    commands: string[],
    options: {
      ackTimeoutMs: number;
      retries: number;
      ackDelayMs: number;
      errorAtCommand?: number;
      inputReportFailureAtCommand?: number;
      onProgress?: (progress: ProgressUpdate) => Promise<void> | void;
      onDeviceLine?: (line: string) => void;
    },
  ): Promise<void> {
    this.paused = false;
    this.stopped = false;
    this.abortController = new AbortController();

    const sessionId = createSessionId();
    let sequence = 1;
    let inputTiming = { ...DEFAULT_SAFE_INPUT_TIMING };
    const basicPaletteState = createBasicPaletteTimingState();

    try {
      for (const [index, command] of commands.entries()) {
        await this.waitWhilePaused();

        if (this.stopped) {
          break;
        }

        let attempt = 0;
        let sent = false;
        const commandSequence = sequence;
        const framedCommand = formatSequencedCommand(sessionId, commandSequence, command);

        while (!sent) {
          const response = await withTimeout(
            this.device.executeCommand(framedCommand, {
              commandIndex: index + 1,
              ackDelayMs: options.ackDelayMs,
              ...(options.errorAtCommand !== undefined
                ? { errorAtCommand: options.errorAtCommand }
                : {}),
              ...(options.inputReportFailureAtCommand !== undefined
                ? { inputReportFailureAtCommand: options.inputReportFailureAtCommand }
                : {}),
            }),
            getAckTimeoutForCommand(command, options.ackTimeoutMs, inputTiming, basicPaletteState),
            this.abortController.signal,
          );

          for (const line of response.lines) {
            options.onDeviceLine?.(line);
          }

          const ack = parseSequencedAck(response.ack);

          if (!ack || ack.sessionId !== sessionId || ack.sequence !== commandSequence) {
            throw new Error(`Device returned an invalid ACK: ${response.ack}`);
          }

          if (ack.type !== "ok") {
            if (isControllerInputReportFailure(response.ack)) {
              throw new Error(`Device returned ${response.ack}`);
            }

            if (attempt >= options.retries) {
              throw new Error(`Device returned ${response.ack}`);
            }

            options.onDeviceLine?.(
              `WARN retry command=${index + 1} attempt=${attempt + 1} reason=${response.ack}`,
            );
            attempt += 1;
            continue;
          }

          sent = true;
        }

        await options.onProgress?.({
          index: index + 1,
          total: commands.length,
          command,
        });
        inputTiming =
          parseInputConfigCommand(command) ??
          parseTimingCommand(command, inputTiming.homeMs) ??
          inputTiming;
        updateBasicPaletteStateForCommand(command, basicPaletteState);
        sequence += 1;
      }

      if (this.stopped) {
        const response = await this.device.executeCommand(
          formatSequencedCommand(sessionId, sequence, "E"),
          {
            commandIndex: commands.length + 1,
            ackDelayMs: options.ackDelayMs,
          },
        );

        for (const line of response.lines) {
          options.onDeviceLine?.(line);
        }
      }
    } finally {
      this.abortController = null;
    }
  }
}
