import { beforeEach, describe, expect, it, vi } from "vitest";

import { installLoggerStub } from "../helpers/globals";

const hoisted = vi.hoisted(() => {
  class FakeTrack {
    path = "/tmp/fake.audio";
    totalLength = 100;
    mimeType = "audio/mp4";
    destroyed = false;
    disposeCalls = 0;
    private disposePromise: Promise<void> | null = null;
    private releaseDispose: (() => void) | null = null;

    constructor(readonly options: { url: string }) {
      instances.push(this);
    }

    whenReady() {
      return Promise.resolve();
    }

    prefixEnd() {
      return this.totalLength;
    }

    ensureRange() {
      return Promise.resolve();
    }

    async *readRange() {
      // The host tests do not serve byte ranges.
    }

    dispose(): Promise<void> {
      this.disposeCalls += 1;
      this.destroyed = true;
      if (!this.disposePromise) {
        this.disposePromise = new Promise<void>((resolve) => {
          this.releaseDispose = resolve;
        });
      }
      return this.disposePromise;
    }

    release(): void {
      this.releaseDispose?.();
    }
  }

  const instances: FakeTrack[] = [];
  return { FakeTrack, instances };
});

vi.mock("../../src/main/audio/StreamedTrack", () => ({
  StreamedTrack: hoisted.FakeTrack,
}));

vi.mock("../../src/main/av3a/Av3aPlaybackProcess", () => ({
  Av3aPlaybackProcess: class {
    async start() {}
    async stop() {}
  },
}));

vi.mock("../../src/main/av3a/detect", () => ({
  isAv3aFile: vi.fn(async () => true),
}));

vi.mock("../../src/main/window", () => ({
  mainWindow: {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: vi.fn() },
  },
}));

vi.mock("../../src/main/util/path", () => ({
  normalizePath: (value: string) => value,
}));

vi.mock("../../src/main/cache", () => ({ playCacheManager: null }));

const logger = installLoggerStub();

import { Av3aPlaybackHost } from "../../src/main/av3a/Av3aPlaybackHost";

function urlAv3aPlay(url: string): Parameters<Av3aPlaybackHost["start"]>[0] {
  return {
    playId: url,
    songId: url,
    type: 4,
    audioFormat: "av3a",
    musicurl: url,
  } as never;
}

beforeEach(() => {
  hoisted.instances.length = 0;
  logger.error.mockClear();
});

describe("Av3aPlaybackHost track lifetime", () => {
  it("does not wait for a retired track's cache copy when switching songs", async () => {
    const host = new Av3aPlaybackHost();
    await host.start(urlAv3aPlay("url-a"));
    const track = hoisted.instances[0]!;

    // The track's disposal stays pending, like an in-flight cache copy.
    await host.stop();

    expect(track.disposeCalls).toBe(1);

    track.release();
  });

  it("waits for retired tracks when disposed", async () => {
    const host = new Av3aPlaybackHost();
    await host.start(urlAv3aPlay("url-a"));
    const track = hoisted.instances[0]!;

    await host.stop();

    let disposed = false;
    const disposal = host.dispose().then(() => {
      disposed = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(disposed).toBe(false);

    track.release();
    await disposal;
    expect(disposed).toBe(true);
  });
});
