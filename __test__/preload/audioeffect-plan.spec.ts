import { describe, expect, it, vi } from "vitest";

import { negotiateRenderPlan } from "@shared/audio/negotiate";

vi.stubGlobal("LOGGER", { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

import AudioEffectManager from "../../src/preload/AudioEffectManager";

function fakeContext() {
  const gains: Array<{
    gain: { value: number };
    channelCountMode: string;
    connect: any;
    disconnect: any;
  }> = [];
  const node = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    gain: { value: 0 },
    frequency: { value: 0 },
    Q: { value: 0 },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 0 },
    attack: { value: 0 },
    release: { value: 0 },
    type: "peaking",
    normalize: false,
    buffer: null,
    channelCount: 2,
    channelCountMode: "max",
  });
  const ctx = {
    sampleRate: 48_000,
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createGain: () => {
      const g = node();
      gains.push(g as never);
      return g;
    },
    createBiquadFilter: node,
    createDynamicsCompressor: node,
    createConvolver: node,
    decodeAudioData: vi.fn(),
  } as unknown as AudioContext;
  return { ctx, gains };
}

function plan(channels: number, layout: "stereo" | "5.1") {
  return negotiateRenderPlan(
    { sampleRate: 48_000, channels, layout, sampleSize: 16 },
    { maxChannels: channels, sampleRate: 48_000 }
  );
}

describe("AudioEffectManager render plan policy", () => {
  it("bypasses active effects for multichannel plans and restores them for stereo", () => {
    const { ctx } = fakeContext();
    const manager = new AudioEffectManager(ctx);
    manager.setEnabled(true);
    manager.setEqualizers([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(manager.isBypassed).toBe(false);

    manager.applyRenderPlan(plan(6, "5.1"));
    expect(manager.isBypassed).toBe(true);

    // Bypassed chain: input connects straight to output regardless of slots.
    const inputConnections = (manager.input.connect as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0]
    );
    expect(inputConnections).toContain(manager.output);
    expect(inputConnections).not.toContain(
      manager.output === inputConnections[0] ? null : inputConnections[0]
    );

    manager.applyRenderPlan(plan(2, "stereo"));
    expect(manager.isBypassed).toBe(false);
  });

  it("keeps input/output gains transparent across channel counts", () => {
    const { ctx, gains } = fakeContext();
    const manager = new AudioEffectManager(ctx);
    expect(manager.input.channelCountMode).toBe("max");
    expect(manager.output.channelCountMode).toBe("max");
    expect(gains.length).toBeGreaterThanOrEqual(2);
  });
});
