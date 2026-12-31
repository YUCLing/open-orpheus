import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  opened: null as ((info: any) => void) | null,
  pcm: null as ((frame: any) => void) | null,
  done: null as (() => void) | null,
  error: null as ((message: string) => void) | null,
  bridgeStart: null as ((playInfo: any) => Promise<void>) | null,
  channelPause: null as (() => void) | null,
  channelResume: null as (() => void) | null,
  channelSeek: null as ((frameIndex: number) => void) | null,
  nodes: [] as any[],
  workletMessages: [] as any[][],
}));

vi.mock("../../src/preload/av3a/channel", () => ({
  av3aChannel: {
    onOpened: (cb: (info: any) => void) => {
      hoisted.opened = cb;
    },
    onPcm: (cb: (frame: any) => void) => {
      hoisted.pcm = cb;
    },
    onDone: (cb: () => void) => {
      hoisted.done = cb;
    },
    onError: (cb: (message: string) => void) => {
      hoisted.error = cb;
    },
    pause: () => hoisted.channelPause?.(),
    resume: () => hoisted.channelResume?.(),
    seek: (frameIndex: number) => hoisted.channelSeek?.(frameIndex),
  },
}));

vi.mock("../../src/preload/av3a/bridge", () => ({
  av3aBridge: {
    start: (playInfo: any) => hoisted.bridgeStart?.(playInfo) ?? Promise.resolve(),
    stop: vi.fn(async () => {}),
    onError: vi.fn(),
  },
}));

class FakeWorkletNode {
  port = {
    onmessage: null as ((e: { data: unknown }) => void) | null,
    postMessage: vi.fn((msg: any) => {
      hoisted.workletMessages.push([msg]);
    }),
    close: vi.fn(),
  };
  connect = vi.fn();
  disconnect = vi.fn();
  constructor(
    public ctx: unknown,
    public name: string,
    public options: { outputChannelCount?: number[] }
  ) {
    hoisted.nodes.push(this);
  }
}

function fakeContext(sampleRate = 48_000) {
  return {
    sampleRate,
    state: "running",
    resume: vi.fn(async () => {}),
    audioWorklet: {
      addModule: vi.fn(async () => {}),
    },
    destination: {},
  } as unknown as AudioContext;
}

function fakeDestination() {
  return { connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode;
}

beforeEach(() => {
  hoisted.channelPause = vi.fn();
  hoisted.channelResume = vi.fn();
  hoisted.channelSeek = vi.fn();
  hoisted.nodes.length = 0;
  hoisted.workletMessages.length = 0;
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  vi.stubGlobal("LOGGER", {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() }),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

import { Av3aPcmRenderer } from "../../src/preload/av3a/Av3aPcmRenderer";
import { negotiateRenderPlan } from "@shared/audio/negotiate";
import type { AudioFormatInfo } from "@shared/audio/types";

function plan(layout: AudioFormatInfo["layout"], channels: number, max: number) {
  return negotiateRenderPlan(
    { sampleRate: 48_000, channels, layout, sampleSize: 16 },
    { maxChannels: max, sampleRate: 48_000 }
  );
}

describe("Av3aPcmRenderer N-channel output", () => {
  it("creates a 6-channel worklet for a 5.1 plan and releases the decode hold", async () => {
    const renderer = new Av3aPcmRenderer(fakeContext());
    const destination = fakeDestination();
    await renderer.attach(destination);
    await renderer.start({ songId: "s", playId: "p" } as never);

    hoisted.opened?.({
      sampleRate: 48_000,
      channels: 6,
      channelConfig: "5.1",
      frameCount: 10,
      durationSeconds: 1,
    });
    await renderer.configureOutput(plan("5.1", 6, 8));

    const node = hoisted.nodes.at(-1);
    expect(node.options.outputChannelCount).toEqual([6]);
    expect(renderer.outputChannels).toBe(6);
    expect(renderer.isOutputReady).toBe(true);
    expect(hoisted.channelPause).toHaveBeenCalled();
    expect(hoisted.channelResume).toHaveBeenCalled();
  });

  it("buffers frames decoded before output is configured, then flushes them", async () => {
    const renderer = new Av3aPcmRenderer(fakeContext());
    await renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);
    hoisted.opened?.({
      sampleRate: 48_000,
      channels: 6,
      channelConfig: "5.1",
      frameCount: 10,
      durationSeconds: 1,
    });
    const frame = {
      data: new Int16Array(6 * 1024).buffer,
      channels: 6,
      frameIndex: 0,
      sampleRate: 48_000,
      pts: 0,
    };
    hoisted.pcm?.(frame);
    expect(hoisted.workletMessages.filter(([m]) => m.type === "pcm")).toHaveLength(0);

    await renderer.configureOutput(plan("5.1", 6, 6));
    const pcmMessages = hoisted.workletMessages.filter(([m]) => m.type === "pcm");
    expect(pcmMessages).toHaveLength(1);
    expect(pcmMessages[0][0].channels).toBe(6);
    expect(pcmMessages[0][0].data.length).toBe(6 * 1024);
  });

  it("recreates the worklet when the output plan changes and preserves time/playing", async () => {
    const renderer = new Av3aPcmRenderer(fakeContext());
    await renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);
    hoisted.opened?.({
      sampleRate: 48_000,
      channels: 6,
      channelConfig: "5.1",
      frameCount: 10,
      durationSeconds: 1,
    });
    await renderer.configureOutput(plan("5.1", 6, 6));
    await renderer.play();
    const first = hoisted.nodes.at(-1);
    const seekCalls: number[] = [];
    hoisted.channelSeek = (frameIndex: number) => seekCalls.push(frameIndex);

    await renderer.applyRenderPlan(plan("5.1", 6, 2));
    const second = hoisted.nodes.at(-1);
    expect(hoisted.nodes.length).toBe(2);
    expect(second.options.outputChannelCount).toEqual([2]);
    expect(first.disconnect).toHaveBeenCalled();
    expect(seekCalls).toEqual([0]);
  });

  it("uses the legacy stereo path for a stereo source", async () => {
    const renderer = new Av3aPcmRenderer(fakeContext());
    await renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);
    hoisted.opened?.({
      sampleRate: 48_000,
      channels: 2,
      channelConfig: "stereo",
      frameCount: 10,
      durationSeconds: 1,
    });
    await renderer.configureOutput(plan("stereo", 2, 12));
    const node = hoisted.nodes.at(-1);
    expect(node.options.outputChannelCount).toEqual([2]);
  });

  it("does not resume playing when pause races an async AudioContext resume", async () => {
    let releaseResume!: () => void;
    const ctx = fakeContext();
    const resumePromise = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    (ctx as unknown as { state: string }).state = "suspended";
    (ctx as unknown as { resume: () => Promise<void> }).resume = vi.fn(() => resumePromise);
    const renderer = new Av3aPcmRenderer(ctx);
    await renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);

    const playing = renderer.play();
    renderer.pause();
    releaseResume();
    await playing;
    expect(renderer.isPlaying).toBe(false);
  });

  it("does not create an output node when stopped while the worklet module loads", async () => {
    let releaseModule!: () => void;
    const ctx = fakeContext();
    (ctx.audioWorklet as unknown as { addModule: () => Promise<void> }).addModule = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseModule = resolve;
        })
    );
    const renderer = new Av3aPcmRenderer(ctx);
    const attaching = renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);

    // configureOutput is now waiting on the shared module-load promise.
    const configuring = renderer.configureOutput(plan("5.1", 6, 6));
    const stopping = renderer.stop();
    releaseModule();
    await Promise.all([attaching, configuring, stopping]);

    expect(hoisted.nodes.length).toBe(0);
    expect(renderer.isOutputReady).toBe(false);
  });

  it("clears the ended flag when applyRenderPlan repositions near the track end", async () => {
    const ended = vi.fn();
    const renderer = new Av3aPcmRenderer(fakeContext(), { onEnded: ended });
    await renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);
    hoisted.opened?.({
      sampleRate: 48_000,
      channels: 6,
      channelConfig: "5.1",
      frameCount: 10,
      durationSeconds: 1,
    });
    await renderer.configureOutput(plan("5.1", 6, 6));
    await renderer.play();
    hoisted.pcm?.({
      data: new Int16Array(6 * 1024).buffer,
      channels: 6,
      frameIndex: 0,
      sampleRate: 48_000,
      pts: 0,
    });
    // Decode reached EOF but the queued audio is still draining, so ended has
    // not been emitted yet.
    hoisted.done?.();

    await renderer.applyRenderPlan(plan("stereo", 2, 2));
    // The queued audio was flushed; a worklet consumed report arrives before
    // the re-decoded block. It must not look like end-of-track.
    const node = hoisted.nodes.at(-1);
    node.port.onmessage?.({ data: { type: "consumed", frames: 0 } });
    expect(ended).not.toHaveBeenCalled();

    const before = hoisted.workletMessages.filter(([m]) => m.type === "pcm").length;
    hoisted.pcm?.({
      data: new Int16Array(2 * 1024).buffer,
      channels: 2,
      frameIndex: 0,
      sampleRate: 48_000,
      pts: 0,
    });
    const after = hoisted.workletMessages.filter(([m]) => m.type === "pcm").length;
    expect(after).toBeGreaterThan(before);
  });

  it("ignores late consumed reports from a replaced output node", async () => {
    const ended = vi.fn();
    const renderer = new Av3aPcmRenderer(fakeContext(), { onEnded: ended });
    await renderer.attach(fakeDestination());
    await renderer.start({ songId: "s", playId: "p" } as never);
    hoisted.opened?.({
      sampleRate: 48_000,
      channels: 6,
      channelConfig: "5.1",
      frameCount: 10,
      durationSeconds: 1,
    });
    await renderer.configureOutput(plan("5.1", 6, 6));
    const oldNode = hoisted.nodes.at(-1);
    const oldOnMessage = oldNode.port.onmessage as (e: { data: unknown }) => void;
    expect(oldOnMessage).toBeTypeOf("function");

    // Switching output width replaces the worklet and clears the counters.
    await renderer.applyRenderPlan(plan("stereo", 2, 2));
    expect(oldNode.port.onmessage).toBeNull();
    expect(oldNode.port.close).toHaveBeenCalled();
    expect(renderer.currentTime).toBe(0);

    // A report queued by the old node before it was replaced arrives late.
    oldOnMessage({ data: { type: "consumed", frames: 1024 } });
    expect(renderer.currentTime).toBe(0);
    expect(ended).not.toHaveBeenCalled();
  });
});
