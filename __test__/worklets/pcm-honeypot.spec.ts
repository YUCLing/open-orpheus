import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeProcessor {
  port = {
    onmessage: null as ((e: { data: unknown }) => void) | null,
    postMessage: vi.fn(),
  };
}

let ProcessorClass:
  | (new () => {
      port: FakeProcessor["port"];
      process(inputs: Float32Array[][], outputs?: Float32Array[][]): boolean;
    })
  | null = null;

beforeEach(() => {
  vi.resetModules();
  ProcessorClass = null;
  vi.stubGlobal("AudioWorkletProcessor", FakeProcessor);
  vi.stubGlobal("registerProcessor", (_name: string, cls: typeof ProcessorClass) => {
    ProcessorClass = cls;
  });
  vi.stubGlobal("sampleRate", 48_000);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function loadProcessor() {
  await import("../../src/worklets/pcm-honeypot");
  if (!ProcessorClass) throw new Error("pcm-honeypot did not register");
  return new ProcessorClass();
}

function channels(count: number, frames: number, value: number): Float32Array[][] {
  return [Array.from({ length: count }, () => new Float32Array(frames).fill(value))];
}

describe("pcm-honeypot", () => {
  it("clamps summed multichannel samples instead of wrapping int16", async () => {
    const processor = await loadProcessor();
    // 5.1 legacy stereo matrix: L/C/LFE all feed left at 0.85, so 0.8 on each
    // produces a left sum well above 1.
    processor.port.onmessage?.({
      data: {
        type: "setMatrix",
        matrix: [
          [0.85, 0, 0.85, 0.85, 0.601, -0.601],
          [0, 0.85, 0.85, 0.85, -0.601, 0.601],
        ],
      },
    });
    processor.process(channels(6, 3200, 0.8));
    expect(processor.port.postMessage).toHaveBeenCalledTimes(1);
    const packet = processor.port.postMessage.mock.calls[0][0] as {
      data: ArrayBuffer;
      pts: number;
    };
    expect(packet.pts).toBe(0);
    const samples = new Int16Array(packet.data);
    // Clamped, not wrapped: positive full scale for left, positive for right.
    expect(samples[0]).toBe(32767);
    expect(samples[1]).toBeGreaterThan(0);
  });

  it("keeps stereo pass-through identity when no matrix is set", async () => {
    const processor = await loadProcessor();
    processor.process(channels(2, 3200, 0.5));
    const packet = processor.port.postMessage.mock.calls[0][0] as { data: ArrayBuffer };
    const samples = new Int16Array(packet.data);
    expect(samples[0]).toBe(Math.trunc(0.5 * 0x7fff));
    expect(samples[1]).toBe(Math.trunc(0.5 * 0x7fff));
  });
});
