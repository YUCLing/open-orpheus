import { describe, expect, it, vi } from "vitest";

import { Av3aM4aSession } from "../../src/main/av3a/Av3aM4aSession";
import type {
  Av3aDecodeExecutor,
  Av3aDecodedFrame,
  Av3aTrackInfo,
} from "../../src/main/av3a/types";

const info: Av3aTrackInfo = {
  sampleRate: 48_000,
  channels: 2,
  frameCount: 4,
  durationSeconds: 0.085,
  mediaStart: 44,
  mediaEnd: 100,
};

function frame(
  frameIndex: number,
  channels: number,
  channelConfig: string | null
): Av3aDecodedFrame {
  return {
    done: false,
    frameIndex,
    sampleRate: 48_000,
    channels,
    channelConfig,
    data: new ArrayBuffer(channels * 1024 * 2),
  };
}

function executor(frames: Av3aDecodedFrame[]): Av3aDecodeExecutor {
  let index = 0;
  return {
    open: vi.fn(async () => {}),
    info: vi.fn(async () => info),
    seekToFrame: vi.fn(async () => {}),
    nextSampleRange: vi.fn(async () => ({
      done: index >= frames.length,
      start: 44,
      end: 100,
    })),
    decodeWindowRange: vi.fn(async () => ({ done: true, start: 0, end: 0 })),
    decodeNext: vi.fn(
      async () =>
        frames[index++] ?? { done: true, frameIndex: 4, sampleRate: 0, channels: 0, data: null }
    ),
    close: vi.fn(async () => {}),
  };
}

const source = {
  path: "/tmp/fake.m4a",
  totalLength: 100,
  prefixEnd: () => 100,
  ensureRange: async () => {},
};

describe("Av3aM4aSession opened semantics", () => {
  it("emits opened with the first frame's layout before the first pcm frame", async () => {
    const events: string[] = [];
    const session = new Av3aM4aSession(executor([frame(0, 6, "5.1"), frame(1, 6, "5.1")]), source, {
      onOpened: (opened) => {
        events.push(`opened:${opened.channelConfig}:${opened.channels}`);
      },
      onPcm: (pcm) => {
        events.push(`pcm:${pcm.frameIndex}`);
      },
    });

    await session.run();

    expect(events).toEqual(["opened:5.1:6", "pcm:0", "pcm:1"]);
  });

  it("rejects a channel configuration change mid-track", async () => {
    const onError = vi.fn();
    const session = new Av3aM4aSession(executor([frame(0, 6, "5.1"), frame(1, 8, "7.1")]), source, {
      onPcm: () => {},
      onError,
    });

    await session.run();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toMatch(/channel configuration changed/);
  });
});
