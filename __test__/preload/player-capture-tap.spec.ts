import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), send: vi.fn() },
}));

import Player from "../../src/preload/Player";

const proto = Player.prototype as unknown as {
  stop: (this: FakePlayer) => void;
  setAudioDataEnabled: (this: FakePlayer, enabled: boolean) => Promise<void>;
  connectTap: (this: FakePlayer, backend: { sourceNode: AudioNode }) => void;
  updateTapMatrix: (
    this: FakePlayer,
    backend: { captureFormat: unknown; sourceNode: AudioNode }
  ) => void;
};

type FakePlayer = {
  _audioDataEnabled: boolean;
  _tapConnectedSource: AudioNode | null;
  _honeyPotNode: AudioWorkletNode | null;
  _honeyPotPromise: Promise<AudioWorkletNode>;
  _backend: { stop: () => void; sourceNode: AudioNode; captureFormat: unknown };
  _currentPlan: null;
  _coordinator: { currentPlan: null };
  loadRequestSeq: number;
  _playInfo: { playId: string } | null;
  claimPlaybackIntent: (playing: boolean) => void;
  stop: () => void;
  setAudioDataEnabled: (enabled: boolean) => Promise<void>;
};

function fakePlayer() {
  const source = {
    connect: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as AudioNode;
  const port = { postMessage: vi.fn() };
  const node = { port } as unknown as AudioWorkletNode;
  const player: FakePlayer = {
    _audioDataEnabled: false,
    _tapConnectedSource: null,
    _honeyPotNode: node,
    _honeyPotPromise: Promise.resolve(node),
    _backend: { stop: vi.fn(), sourceNode: source, captureFormat: null },
    _currentPlan: null,
    _coordinator: { currentPlan: null },
    loadRequestSeq: 0,
    _playInfo: { playId: "p" },
    claimPlaybackIntent: vi.fn(),
    stop: proto.stop,
    setAudioDataEnabled: proto.setAudioDataEnabled,
  };
  (player as unknown as { connectTap: typeof proto.connectTap }).connectTap = proto.connectTap;
  (player as unknown as { updateTapMatrix: typeof proto.updateTapMatrix }).updateTapMatrix =
    proto.updateTapMatrix;
  return { player, source, port };
}

describe("Player capture tap lifecycle", () => {
  it("disconnects the tap when capture is disabled after a stop", async () => {
    const { player, source } = fakePlayer();

    await player.setAudioDataEnabled(true);
    expect(source.connect).toHaveBeenCalledOnce();

    // stop() keeps the connection record; the backend's source node survives.
    player.stop();

    await player.setAudioDataEnabled(false);
    expect(source.disconnect).toHaveBeenCalledOnce();
  });
});
