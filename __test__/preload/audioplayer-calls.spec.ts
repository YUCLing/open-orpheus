import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  fireNativeCall: vi.fn(),
  supportListener: null as ((supported: boolean) => void) | null,
  player: {
    currentId: "play-1",
    audioContext: {
      sampleRate: 48_000,
      destination: { channelCount: 6 },
    },
    currentSourceFormat: {
      sampleRate: 48_000,
      channels: 6,
      layout: "5.1",
      sampleSize: 16,
    },
    currentRenderPlan: {
      output: { channels: 6, layout: "5.1", interpretation: "speakers" },
    },
    immersedSurroundSupported: true,
    onImmersiveSupportChange: vi.fn((cb: (supported: boolean) => void) => {
      hoisted.supportListener = cb;
      return () => {};
    }),
    load: vi.fn(),
    setAudioDataEnabled: vi.fn(),
    setSinkId: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), send: vi.fn() },
}));

vi.mock("../../src/preload/audioplayer", () => ({
  player: hoisted.player,
  PLAYING_EVENTS: ["play", "playing"],
  HALTED_EVENTS: ["pause", "stalled", "ended", "error"],
}));

vi.mock("../../src/preload/calls", () => ({
  registerCallHandler: (command: string, handler: (...args: unknown[]) => unknown) => {
    hoisted.handlers.set(command, handler);
  },
}));

vi.mock("../../src/preload/channel", () => ({
  fireNativeCall: hoisted.fireNativeCall,
}));

beforeAll(async () => {
  await import("../../src/preload/calls/audioplayer");
});

beforeEach(() => {
  hoisted.fireNativeCall.mockClear();
});

function call(command: string, ...args: unknown[]) {
  const handler = hoisted.handlers.get(command);
  if (!handler) throw new Error(`unregistered ${command}`);
  return handler(...args);
}

describe("audioplayer immersive support and playback info handlers", () => {
  it("reports immersive support from the active player", () => {
    expect(
      call("audioplayer.immerseSurroundSupport", { device: "", use_play_device: true })
    ).toEqual([{ result: true }]);
  });

  it("emits a native watch callback only while watching and only on changes", () => {
    expect(hoisted.supportListener).toBeTruthy();

    // Not enabled yet: no callback.
    hoisted.supportListener?.(false);
    expect(hoisted.fireNativeCall).not.toHaveBeenCalled();

    call("audioplayer.immerseSurroundSupportWatch", {
      device: "",
      use_play_device: true,
      enable: true,
    });
    hoisted.supportListener?.(false);
    expect(hoisted.fireNativeCall).toHaveBeenCalledWith(
      "audioplayer.onImmerseSurroundSupportWatchChange",
      { result: false }
    );

    hoisted.fireNativeCall.mockClear();
    call("audioplayer.immerseSurroundSupportWatch", {
      device: "",
      use_play_device: true,
      enable: false,
    });
    hoisted.supportListener?.(true);
    expect(hoisted.fireNativeCall).not.toHaveBeenCalled();
  });

  it("reports real source/play/device formats from the active plan", () => {
    const [info] = call("audioplayer.getPlaybackInfo", { playId: "abc" }) as [Record<string, any>];
    expect(info.playId).toBe("abc");
    expect(info.result).toBe(true);
    expect(info.sourceAudioFormat).toEqual({ channels: 6, samplerate: 48_000, samplesize: 16 });
    expect(info.playAudioFormat).toEqual({ channels: 6, samplerate: 48_000, samplesize: 32 });
    expect(info.deviceAudioFormat).toEqual({ channels: 6, samplerate: 48_000, samplesize: 32 });
  });

  it("returns failed info when there is no current play item", () => {
    const savedId = hoisted.player.currentId;
    hoisted.player.currentId = "";
    try {
      const [info] = call("audioplayer.getPlaybackInfo", { playId: "abc" }) as [
        Record<string, any>,
      ];
      expect(info.result).toBe(false);
      expect(info.sourceAudioFormat).toEqual({ channels: 0, samplerate: 0, samplesize: 0 });
    } finally {
      hoisted.player.currentId = savedId;
    }
  });

  it("returns the failed-info template with zeroed formats when nothing is active", () => {
    const savedSource = hoisted.player.currentSourceFormat;
    const savedPlan = hoisted.player.currentRenderPlan;
    hoisted.player.currentSourceFormat = null as never;
    hoisted.player.currentRenderPlan = null as never;
    try {
      const [info] = call("audioplayer.getPlaybackInfo", { playId: "abc" }) as [
        Record<string, any>,
      ];
      expect(info.result).toBe(false);
      expect(info.sourceAudioFormat).toEqual({ channels: 0, samplerate: 0, samplesize: 0 });
    } finally {
      hoisted.player.currentSourceFormat = savedSource;
      hoisted.player.currentRenderPlan = savedPlan;
    }
  });
});
