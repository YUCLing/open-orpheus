import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AudioFormatInfo } from "@shared/audio/types";

const hoisted = vi.hoisted(() => ({
  nodes: [] as Array<{ name: string; options: any; port: { postMessage: any; onmessage: any } }>,
  events: [] as string[],
}));

class FakeWorkletNode {
  connect = vi.fn();
  disconnect = vi.fn();
  port = {
    postMessage: vi.fn(),
    onmessage: null as ((e: { data: unknown }) => void) | null,
  };
  constructor(
    public ctx: unknown,
    public name: string,
    public options: any
  ) {
    hoisted.nodes.push(this);
  }
}

class FakeAudio extends EventTarget {
  crossOrigin = "";
  volume = 1;
  src = "";
  currentTime = 0;
  paused = true;
  ended = false;
  playbackRate = 1;
  duration = 0;
  load = vi.fn();
  play = vi.fn(async () => {});
  pause = vi.fn();
  removeAttribute = vi.fn();
}

function fakeNode() {
  return {
    connect: vi.fn(),
    disconnect: vi.fn(),
    gain: { value: 1 },
    channelCount: 0,
    channelCountMode: "max",
    channelInterpretation: "speakers",
  };
}

function fakeContext(sampleRate = 48_000) {
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const splitter = { connect: vi.fn(), disconnect: vi.fn() };
  const merger = { connect: vi.fn(), disconnect: vi.fn() };
  const gains: ReturnType<typeof fakeNode>[] = [];
  return {
    ctx: {
      sampleRate,
      state: "running",
      destination: { maxChannelCount: 8 },
      audioWorklet: { addModule: vi.fn(async () => {}) },
      createMediaElementSource: vi.fn(() => source),
      createGain: vi.fn(() => {
        const g = fakeNode();
        gains.push(g);
        return g;
      }),
      createChannelSplitter: vi.fn(() => splitter),
      createChannelMerger: vi.fn(() => merger),
    } as unknown as AudioContext,
    source,
    splitter,
    merger,
    gains,
  };
}

beforeEach(() => {
  hoisted.nodes.length = 0;
  hoisted.events.length = 0;
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("LOGGER", {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

import { ElementPlaybackBackend } from "../../src/preload/backends/ElementPlaybackBackend";

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("ElementPlaybackBackend channel probe", () => {
  it("attaches a parallel channel-probe worklet with max channel mode", async () => {
    const { ctx, source } = fakeContext(48_000);
    new ElementPlaybackBackend(ctx, () => {});
    await flush();

    const probe = hoisted.nodes.find((n) => n.name === "channel-probe");
    expect(probe).toBeTruthy();
    expect(probe?.options.channelCountMode).toBe("max");
    expect(probe?.options.numberOfOutputs).toBe(0);
    expect(source.connect).toHaveBeenCalledWith(probe);
  });

  it("updates sourceFormat and fires source changes when the probe reports channels", async () => {
    const { ctx } = fakeContext(48_000);
    const changes: AudioFormatInfo[] = [];
    const backend = new ElementPlaybackBackend(
      ctx,
      () => {},
      (format) => changes.push(format)
    );
    await flush();

    const probe = hoisted.nodes.find((n) => n.name === "channel-probe");
    probe?.port.onmessage?.({ data: { type: "channels", channels: 2 } });
    expect(backend.sourceFormat).toMatchObject({ channels: 2, layout: "stereo" });

    probe?.port.onmessage?.({ data: { type: "channels", channels: 6 } });
    expect(backend.sourceFormat).toMatchObject({ channels: 6, layout: "5.1" });
    expect(changes.at(-1)).toMatchObject({ channels: 6, layout: "5.1" });

    // Duplicate counts do not fire again.
    const count = changes.length;
    probe?.port.onmessage?.({ data: { type: "channels", channels: 6 } });
    expect(changes.length).toBe(count);
  });

  it("ignores invalid channel counts", async () => {
    const { ctx } = fakeContext(48_000);
    const changes: AudioFormatInfo[] = [];
    new ElementPlaybackBackend(
      ctx,
      () => {},
      (format) => changes.push(format)
    );
    await flush();
    const probe = hoisted.nodes.find((n) => n.name === "channel-probe");
    probe?.port.onmessage?.({ data: { type: "channels", channels: 0 } });
    probe?.port.onmessage?.({ data: { type: "channels", channels: -3 } });
    expect(changes).toHaveLength(0);
  });

  it("stays stereo when the probe module fails to load", async () => {
    const { ctx } = fakeContext(48_000);
    vi.mocked(ctx.audioWorklet.addModule).mockRejectedValue(new Error("no worklet"));
    const backend = new ElementPlaybackBackend(ctx, () => {});
    await flush();
    expect(backend.sourceFormat).toMatchObject({ channels: 2, layout: "stereo" });
  });
});

describe("ElementPlaybackBackend channel matrix", () => {
  it("realizes a 7.1→5.1 matrix with splitter/gain/merger nodes", async () => {
    const { ctx, source, splitter, merger, gains } = fakeContext(48_000);
    const backend = new ElementPlaybackBackend(ctx, () => {});
    await flush();

    const source71: AudioFormatInfo = {
      sampleRate: 48_000,
      channels: 8,
      layout: "7.1",
      sampleSize: 16,
    };
    const plan = {
      source: source71,
      output: { layout: "5.1" as const, channels: 6, interpretation: "speakers" as const },
      conversion: "downmix" as const,
      matrix: [
        [1, 0, 0, 0, 0, 0, 0.707, 0],
        [0, 1, 0, 0, 0, 0, 0, 0.707],
        [0, 0, 1, 0, 0, 0, 0, 0],
        [0, 0, 0, 1, 0, 0, 0, 0],
        [0, 0, 0, 0, 1, 0, 0.707, 0],
        [0, 0, 0, 0, 0, 1, 0, 0.707],
      ],
      workletChannels: 6,
      effects: "bypass" as const,
    };

    await backend.applyRenderPlan(plan);

    expect(ctx.createChannelSplitter).toHaveBeenCalledWith(8);
    expect(ctx.createChannelMerger).toHaveBeenCalledWith(6);
    // Only non-zero matrix entries create gain nodes (10 terms), plus the
    // backend's own output gain created in the constructor.
    expect(gains.length).toBe(11);
    expect(gains.some((g) => g.gain.value === 0.707)).toBe(true);
    expect(splitter.connect).toHaveBeenCalledTimes(10);
    expect(merger.connect).toHaveBeenCalledWith(backend.sourceNode);
    // The direct raw→output path was replaced.
    expect(source.disconnect).toHaveBeenCalled();
    expect(backend.captureFormat).toMatchObject({ channels: 6, layout: "5.1" });
  });

  it("passes through for identity plans and tears the matrix down when returning to stereo", async () => {
    const { ctx, source, merger } = fakeContext(48_000);
    const backend = new ElementPlaybackBackend(ctx, () => {});
    await flush();

    const stereo: AudioFormatInfo = {
      sampleRate: 48_000,
      channels: 2,
      layout: "stereo",
      sampleSize: 16,
    };
    const identityPlan = {
      source: stereo,
      output: { layout: "stereo" as const, channels: 2, interpretation: "speakers" as const },
      conversion: "identity" as const,
      matrix: [
        [1, 0],
        [0, 1],
      ],
      workletChannels: 2,
      effects: "normal" as const,
    };
    await backend.applyRenderPlan(identityPlan);
    expect(ctx.createChannelSplitter).not.toHaveBeenCalled();
    expect(source.connect).toHaveBeenCalled();

    const source71: AudioFormatInfo = {
      sampleRate: 48_000,
      channels: 8,
      layout: "7.1",
      sampleSize: 16,
    };
    const downmixPlan = {
      ...identityPlan,
      source: source71,
      output: { layout: "stereo" as const, channels: 2, interpretation: "speakers" as const },
      conversion: "legacy-stereo" as const,
      matrix: [
        [0.85, 0, 0.85, 0, 0, 0, 0.6, 0.6],
        [0, 0.85, 0.85, 0, 0, 0, 0.6, 0.6],
      ],
    };
    await backend.applyRenderPlan(downmixPlan);
    expect(ctx.createChannelSplitter).toHaveBeenCalledWith(8);
    expect(merger.connect).toHaveBeenCalledWith(backend.sourceNode);

    // Back to an identity plan: the matrix graph is disconnected and the
    // raw source is reconnected directly.
    source.connect.mockClear();
    await backend.applyRenderPlan(identityPlan);
    expect(source.connect).toHaveBeenCalledWith((backend as any).outputGain);
  });
});
