import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  currentTime: 0,
  options: [] as Array<{ onBuffering?: (buffering: boolean) => void }>,
}));

vi.mock("../../src/preload/av3a/Av3aPcmPlayer", () => ({
  Av3aPcmPlayer: class {
    constructor(_ctx: unknown, options: { onBuffering?: (buffering: boolean) => void }) {
      hoisted.options.push(options);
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
  const backend = new Av3aPlaybackBackend({} as AudioContext, {} as AudioNode, (name) =>
    events.push(name)
  );
  const timeupdates = () => events.filter((name) => name === "timeupdate").length;
  return { backend, events, timeupdates };
}

beforeEach(() => {
  vi.useFakeTimers();
  hoisted.currentTime = 0;
  hoisted.options.length = 0;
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
