import { describe, expect, it, vi } from "vitest";

import type { AudioFormatInfo, RenderPlan } from "@shared/audio/types";
import { AudioOutputCoordinator } from "../../../src/preload/audio/AudioOutputCoordinator";
import type { PlaybackBackend } from "../../../src/preload/PlaybackBackend";

function fakeContext(maxChannels: number, sampleRate = 48_000) {
  const destination = {
    channelCount: 2,
    channelCountMode: "explicit" as ChannelCountMode,
    channelInterpretation: "speakers" as ChannelInterpretation,
    maxChannelCount: maxChannels,
  };
  return {
    destination,
    sampleRate,
    state: "running",
    resume: vi.fn(async () => {}),
    suspend: vi.fn(async () => {}),
    setSinkId: vi.fn(async () => {}),
  } as unknown as AudioContext & { destination: typeof destination };
}

function fakeEffects() {
  const effects = { applyRenderPlan: vi.fn() };
  return effects as unknown as ConstructorParameters<typeof AudioOutputCoordinator>[1] & {
    applyRenderPlan: ReturnType<typeof vi.fn>;
  };
}

function fakeBackend(format: AudioFormatInfo | null = null) {
  let applied: RenderPlan | null = null;
  return {
    sourceFormat: format,
    applyRenderPlan: vi.fn(async (plan: RenderPlan) => {
      applied = plan;
    }),
    get applied() {
      return applied;
    },
  } as unknown as PlaybackBackend & { applied: RenderPlan | null };
}

const source5_1: AudioFormatInfo = {
  sampleRate: 48_000,
  channels: 6,
  layout: "5.1",
  sampleSize: 16,
};

describe("AudioOutputCoordinator", () => {
  it("sets destination channelCount/interpretation and bypasses effects for surround", async () => {
    const ctx = fakeContext(8);
    const effects = fakeEffects();
    const backend = fakeBackend(source5_1);
    const coordinator = new AudioOutputCoordinator(ctx, effects);

    const plan = coordinator.prepare(source5_1);
    expect(plan.output.channels).toBe(6);
    expect(ctx.destination.channelCount).toBe(6);
    expect(ctx.destination.channelInterpretation).toBe("speakers");
    expect(effects.applyRenderPlan).toHaveBeenLastCalledWith(plan);

    await coordinator.apply(plan, backend);
    expect(backend.applied?.output.channels).toBe(6);
  });

  it("uses discrete interpretation above six channels", () => {
    const ctx = fakeContext(12);
    const coordinator = new AudioOutputCoordinator(ctx, fakeEffects());
    const source71_4: AudioFormatInfo = {
      sampleRate: 48_000,
      channels: 12,
      layout: "7.1.4",
      sampleSize: 16,
    };
    coordinator.prepare(source71_4);
    expect(ctx.destination.channelCount).toBe(12);
    expect(ctx.destination.channelInterpretation).toBe("discrete");
  });

  it("falls back to stereo when the destination rejects the requested count", async () => {
    const ctx = fakeContext(8);
    let rejectOnce = true;
    Object.defineProperty(ctx.destination, "channelCount", {
      get() {
        return this._count ?? 2;
      },
      set(value: number) {
        if (rejectOnce && value > 2) {
          rejectOnce = false;
          throw new RangeError("unsupported channel count");
        }
        this._count = value;
      },
    });
    const coordinator = new AudioOutputCoordinator(ctx, fakeEffects());
    const plan = coordinator.prepare(source5_1);
    // prepare swallowed the rejection and returned stereo fallback
    expect(plan.output.channels).toBe(2);
    expect(ctx.destination.channelCount).toBe(2);
  });

  it("reports immersive support from maxChannelCount and notifies on change", () => {
    const ctx = fakeContext(2);
    const coordinator = new AudioOutputCoordinator(ctx, fakeEffects());
    const changes: boolean[] = [];
    coordinator.onSupportChange((v) => changes.push(v));
    expect(coordinator.immersiveSupported).toBe(false);
    coordinator.notifyCapability();

    (ctx.destination as { maxChannelCount: number }).maxChannelCount = 6;
    expect(coordinator.immersiveSupported).toBe(true);
    coordinator.notifyCapability();
    expect(changes).toEqual([false, true]);
  });

  it("refreshes the plan against changed capability after a sink switch", async () => {
    const ctx = fakeContext(8);
    const backend = fakeBackend(source5_1);
    const coordinator = new AudioOutputCoordinator(ctx, fakeEffects());
    const first = await coordinator.refresh(backend);
    expect(first?.output.channels).toBe(6);

    (ctx.destination as { maxChannelCount: number }).maxChannelCount = 2;
    const second = await coordinator.refresh(backend);
    expect(second?.output.channels).toBe(2);
    expect(ctx.destination.channelCount).toBe(2);
    expect(backend.applied?.output.channels).toBe(2);
  });

  it("no-ops when there is no active source format", async () => {
    const coordinator = new AudioOutputCoordinator(fakeContext(8), fakeEffects());
    await expect(coordinator.refresh(fakeBackend(null))).resolves.toBeNull();
  });

  it("terminates when the destination reports a mono-only capability", () => {
    const ctx = fakeContext(1);
    const coordinator = new AudioOutputCoordinator(ctx, fakeEffects());
    for (const source of [
      { sampleRate: 48_000, channels: 1, layout: "mono", sampleSize: 16 } as AudioFormatInfo,
      { sampleRate: 48_000, channels: 2, layout: "stereo", sampleSize: 16 } as AudioFormatInfo,
      source5_1,
    ]) {
      const plan = coordinator.prepare(source);
      // Mono devices cannot carry a stereo plan; destination is left at a
      // safe count instead of recursing.
      expect(plan.output.channels).toBeLessThanOrEqual(2);
    }
    expect(ctx.destination.channelCount).toBe(1);
  });
});
