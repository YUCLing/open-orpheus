import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  currentTime: 0,
  options: [] as Array<{
    onBuffering?: (buffering: boolean) => void;
    onOpened?: (info: unknown) => void;
  }>,
  outputReady: true,
  outputFormat: { sampleRate: 48000, channels: 2, layout: "stereo", sampleSize: 32 },
  configureOutputGate: null as (() => Promise<void>) | null,
  appliedPlans: [] as unknown[],
  instances: [] as Array<{
    configureOutput: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("../../src/preload/av3a/Av3aPcmRenderer", () => ({
  Av3aPcmRenderer: class {
    constructor(
      _ctx: unknown,
      options: {
        onBuffering?: (buffering: boolean) => void;
        onOpened?: (info: unknown) => void;
        onError?: (message: string) => void;
      }
    ) {
      hoisted.options.push(options);
      hoisted.instances.push(this as never);
    }
    get currentTime() {
      return hoisted.currentTime;
    }
    get duration() {
      return 180;
    }
    get isPlaying() {
      return true;
    }
    get sourceNode() {
      return null;
    }
    get sourceFormat() {
      return { sampleRate: 48000, channels: 2, layout: "stereo", sampleSize: 16 };
    }
    get outputFormat() {
      return hoisted.outputFormat;
    }
    configureOutput = vi.fn(async () => {
      await hoisted.configureOutputGate?.();
    });
    applyRenderPlan = vi.fn(async (plan: unknown) => {
      hoisted.appliedPlans.push(plan);
    });
    play = vi.fn(async () => {});
    pause = vi.fn();
    stop = vi.fn(async () => {});
    attach = vi.fn(async () => {});
    seekTo = vi.fn(async () => {});
    setPlaybackRate = vi.fn();
    start = vi.fn(async () => {});
  },
}));

import { Av3aPlaybackBackend } from "../../src/preload/backends/Av3aPlaybackBackend";

function createBackend() {
  const events: string[] = [];
  const backend = new Av3aPlaybackBackend(
    {} as AudioContext,
    {} as AudioNode,
    (name) => events.push(name),
    async () => ({
      source: { sampleRate: 48_000, channels: 2, layout: "stereo", sampleSize: 16 },
      output: { layout: "stereo", channels: 2, interpretation: "speakers" },
      conversion: "identity",
      matrix: [
        [1, 0],
        [0, 1],
      ],
      workletChannels: 2,
      effects: "normal",
    })
  );
  const timeupdates = () => events.filter((name) => name === "timeupdate").length;
  return { backend, events, timeupdates };
}

beforeEach(() => {
  vi.useFakeTimers();
  hoisted.currentTime = 0;
  hoisted.options.length = 0;
  hoisted.outputFormat = { sampleRate: 48000, channels: 2, layout: "stereo", sampleSize: 32 };
  hoisted.configureOutputGate = null;
  hoisted.appliedPlans.length = 0;
  hoisted.instances.length = 0;
  // The backend drives its 250ms clock through `window`.
  vi.stubGlobal("window", {
    setInterval: (callback: () => void, delay: number) => setInterval(callback, delay),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Av3aPlaybackBackend timeupdate clock", () => {
  it("reports a frozen position once instead of on every tick", async () => {
    const { backend, timeupdates } = createBackend();
    await backend.play();

    vi.advanceTimersByTime(250);
    expect(timeupdates()).toBe(1);

    // Buffering: the clock keeps ticking while `currentTime` stays put.
    vi.advanceTimersByTime(750);
    expect(timeupdates()).toBe(1);

    hoisted.currentTime = 0.25;
    vi.advanceTimersByTime(250);
    expect(timeupdates()).toBe(2);
  });

  it("stops reporting once paused", async () => {
    const { backend, timeupdates } = createBackend();
    await backend.play();
    vi.advanceTimersByTime(250);

    backend.pause();
    hoisted.currentTime = 5;
    vi.advanceTimersByTime(1000);

    expect(timeupdates()).toBe(1);
  });

  it("reports the current position as soon as playback restarts", async () => {
    const { backend, timeupdates } = createBackend();
    await backend.play();
    vi.advanceTimersByTime(250);
    backend.pause();

    hoisted.currentTime = 5;
    await backend.play();
    vi.advanceTimersByTime(250);

    expect(timeupdates()).toBe(2);
  });
});

describe("Av3aPlaybackBackend play cancellation", () => {
  it("cancels a play that is waiting for load readiness when pause arrives first", async () => {
    let resolvePlan!: (plan: never) => void;
    const planGate = new Promise<never>((resolve) => {
      resolvePlan = resolve;
    });
    const events: string[] = [];
    const backend = new Av3aPlaybackBackend(
      {} as AudioContext,
      {} as AudioNode,
      (name) => events.push(name),
      () => planGate
    );

    const loadPromise = backend.load({ songId: "s" } as never);
    const playPromise = backend.play();
    backend.pause();
    // The real renderer reports `opened`; the mock renderer's options carry it.
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 2,
      channelConfig: "stereo",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    resolvePlan({
      source: { sampleRate: 48_000, channels: 2, layout: "stereo", sampleSize: 16 },
      output: { layout: "stereo", channels: 2, interpretation: "speakers" },
      conversion: "identity",
      matrix: [
        [1, 0],
        [0, 1],
      ],
      workletChannels: 2,
      effects: "normal",
    } as never);

    await Promise.all([loadPromise, playPromise]);
    expect(events).not.toContain("playing");
    expect(events).toContain("load");
  });

  it("cancels a pending play when stop arrives first", async () => {
    let resolvePlan!: (plan: never) => void;
    const planGate = new Promise<never>((resolve) => {
      resolvePlan = resolve;
    });
    const events: string[] = [];
    const backend = new Av3aPlaybackBackend(
      {} as AudioContext,
      {} as AudioNode,
      (name) => events.push(name),
      () => planGate
    );

    const loadPromise = backend.load({ songId: "s" } as never);
    const playPromise = backend.play();
    backend.stop();
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 2,
      channelConfig: "stereo",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    resolvePlan({
      source: { sampleRate: 48_000, channels: 2, layout: "stereo", sampleSize: 16 },
      output: { layout: "stereo", channels: 2, interpretation: "speakers" },
      conversion: "identity",
      matrix: [
        [1, 0],
        [0, 1],
      ],
      workletChannels: 2,
      effects: "normal",
    } as never);

    await Promise.all([loadPromise, playPromise]);
    expect(events).not.toContain("playing");
  });
});

describe("Av3aPlaybackBackend capture format", () => {
  it("reports the post-conversion output format, not the raw source layout", async () => {
    hoisted.outputFormat = { sampleRate: 48000, channels: 8, layout: "7.1", sampleSize: 32 };
    const { backend } = createBackend();
    const loading = backend.load({ songId: "s" } as never);
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 12,
      channelConfig: "7.1.4",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    await loading;
    expect(backend.sourceFormat).toMatchObject({ channels: 12, layout: "7.1.4" });
    expect(backend.captureFormat).toMatchObject({ channels: 8, layout: "7.1" });
  });
});

describe("Av3aPlaybackBackend load cancellation", () => {
  it("does not report load completion when stop arrives during configureOutput", async () => {
    let releaseConfigure!: () => void;
    hoisted.configureOutputGate = () =>
      new Promise<void>((resolve) => {
        releaseConfigure = resolve;
      });
    const { backend, events } = createBackend();

    const loading = backend.load({ songId: "s" } as never);
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 2,
      channelConfig: "stereo",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    // Let resolvePlan and configureOutput start, then cancel the load.
    await vi.waitFor(() => expect(releaseConfigure).toBeTypeOf("function"));
    backend.stop();
    releaseConfigure();
    await loading;

    expect(events).not.toContain("load");
    expect(backend.captureFormat).toBeNull();
  });
});

describe("Av3aPlaybackBackend pending plan", () => {
  it("applies a plan that arrives while configureOutput is waiting on the worklet module", async () => {
    let releaseConfigure!: () => void;
    hoisted.configureOutputGate = () =>
      new Promise<void>((resolve) => {
        releaseConfigure = resolve;
      });
    const events: string[] = [];
    const firstPlan = {
      source: { sampleRate: 48_000, channels: 8, layout: "7.1", sampleSize: 16 },
      output: { layout: "7.1", channels: 8, interpretation: "speakers" },
      conversion: "identity",
      matrix: Array.from({ length: 8 }, (_, r) =>
        Array.from({ length: 8 }, (_, c) => (r === c ? 1 : 0))
      ),
      workletChannels: 8,
      effects: "bypass",
    };
    const secondPlan = {
      ...firstPlan,
      output: { layout: "5.1", channels: 6, interpretation: "speakers" },
      conversion: "downmix",
      matrix: Array.from({ length: 6 }, () => [1, 0, 0, 0, 0, 0, 0, 0]),
      workletChannels: 6,
    };
    const backend = new Av3aPlaybackBackend(
      {} as AudioContext,
      {} as AudioNode,
      (name) => events.push(name),
      async () => firstPlan as never
    );

    const loading = backend.load({ songId: "s" } as never);
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 8,
      channelConfig: "7.1",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    // Wait until configureOutput has started and is blocked on the module.
    await vi.waitFor(() => expect(releaseConfigure).toBeTypeOf("function"));

    // Device switch: a new plan arrives while outputReady is still false.
    await backend.applyRenderPlan(secondPlan as never);
    expect(hoisted.appliedPlans).toEqual([]);

    releaseConfigure();
    await loading;

    // doLoad applies the latest plan after the graph exists, not the stale one.
    expect(hoisted.appliedPlans).toEqual([secondPlan]);
    expect(events).toContain("load");
  });
});

describe("Av3aPlaybackBackend open timeout", () => {
  it("reports an error and aborts when the track never opens", async () => {
    const { backend, events } = createBackend();
    const loading = backend.load({ songId: "s" } as never);

    await vi.advanceTimersByTimeAsync(15_000);
    await loading;

    expect(events).toContain("error");
    expect(events).not.toContain("load");
    expect(hoisted.instances.at(-1)?.stop).toHaveBeenCalled();
    expect(backend.captureFormat).toBeNull();
    expect(backend.sourceFormat).toBeNull();

    // A late open after the timeout must not configure the old load.
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 6,
      channelConfig: "5.1",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    await Promise.resolve();
    expect(events).not.toContain("load");
    expect(backend.captureFormat).toBeNull();
  });

  it("can load successfully after a timed-out load", async () => {
    const { backend, events } = createBackend();
    const first = backend.load({ songId: "s1" } as never);
    await vi.advanceTimersByTimeAsync(15_000);
    await first;
    expect(events).toContain("error");

    events.length = 0;
    const second = backend.load({ songId: "s2" } as never);
    hoisted.options.at(-1)?.onOpened?.({
      sampleRate: 48_000,
      channels: 2,
      channelConfig: "stereo",
      frameCount: 1,
      durationSeconds: 1,
      mediaStart: 0,
      mediaEnd: 1,
    } as never);
    await second;
    expect(events).toContain("load");
    expect(backend.sourceFormat).toMatchObject({ channels: 2, layout: "stereo" });
  });

  it("does not report the timeout after the load was cancelled", async () => {
    const { backend, events } = createBackend();
    const loading = backend.load({ songId: "s" } as never);
    backend.stop();
    await vi.advanceTimersByTimeAsync(15_000);
    await loading;

    expect(events).not.toContain("error");
    expect(events).not.toContain("load");
  });
});
