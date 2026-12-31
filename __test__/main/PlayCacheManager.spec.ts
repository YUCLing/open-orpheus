import { beforeEach, describe, expect, it, vi } from "vitest";

// memfs-backed, see `__mocks__/fs/promises.cts`.
vi.mock("node:fs/promises");

const hoisted = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("../../src/main/window", () => ({
  mainWindow: {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: hoisted.send },
  },
}));

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { vol } from "memfs";

import PlayCacheManager, { type CacheTrackMeta } from "../../src/main/cache/PlayCacheManager";

const CACHE_PATH = resolve("cache", "play");
const MiB = 1024 * 1024;

function manager() {
  return new PlayCacheManager(CACHE_PATH);
}

function meta(songId: string, fileSize = MiB): CacheTrackMeta {
  return {
    bitrate: 320000,
    cached: 100,
    dfsId: "",
    format: "mp3",
    lastAccessTime: 1,
    lastModifyTime: 1,
    md5: "md5",
    playInfoExist: true,
    playInfoStr: "{}",
    songId,
    volumeGain: 0,
    fileSize,
  };
}

const trackInfo = {
  md5: "md5",
  bitrate: 320000,
  playInfoStr: '{"id":1}',
  volumeGain: -2.5,
  fileSize: MiB,
};

/** The update type the manager reports: 1 = cached, 2 = removed. */
function notifications() {
  return hoisted.send.mock.calls
    .filter(
      ([channel, command]) => channel === "channel.call" && command === "storage.onPlayCacheUpdate"
    )
    .map(([, , payload]) => payload as { songId: string; playCacheUpdateType: number });
}

beforeEach(() => {
  vol.reset();
  hoisted.send.mockReset();
});

describe("PlayCacheManager index", () => {
  it("starts empty", async () => {
    const cache = manager();

    await expect(cache.queryCacheTracks()).resolves.toEqual([]);
  });

  it("indexes the cache directories found on disk", async () => {
    vol.fromJSON({
      [join(CACHE_PATH, "123", "meta.json")]: JSON.stringify(meta("123")),
      [join(CACHE_PATH, "456", "meta.json")]: JSON.stringify(meta("456", 2 * MiB)),
      [join(CACHE_PATH, "loose.txt")]: "not a directory",
    });

    const tracks = await manager().queryCacheTracks();

    expect(tracks.map((t) => t.songId).sort()).toEqual(["123", "456"]);
  });

  it("skips corrupt metadata", async () => {
    vol.fromJSON({
      [join(CACHE_PATH, "123", "meta.json")]: JSON.stringify(meta("123")),
      [join(CACHE_PATH, "999", "meta.json")]: "{ not json",
      [join(CACHE_PATH, "888", "audio")]: "no meta at all",
    });

    await expect(manager().queryCacheTracks()).resolves.toEqual([meta("123")]);
  });
});

describe("PlayCacheManager partial cleanup", () => {
  it("removes leftover .part files on startup and leaves valid audio alone", async () => {
    vol.fromJSON({
      [join(CACHE_PATH, "123", "meta.json")]: JSON.stringify(meta("123")),
      [join(CACHE_PATH, "123", "audio")]: "complete-audio",
      [join(CACHE_PATH, "123", "audio.99999.1.part")]: "stale-partial",
      // An interrupted write can also be the only file in a directory.
      [join(CACHE_PATH, "456", "audio.99999.2.part")]: "stale-only-partial",
    });

    await manager().queryCacheTracks();

    expect(vol.existsSync(join(CACHE_PATH, "123", "audio"))).toBe(true);
    expect(vol.existsSync(join(CACHE_PATH, "123", "audio.99999.1.part"))).toBe(false);
    expect(vol.existsSync(join(CACHE_PATH, "456", "audio.99999.2.part"))).toBe(false);
    // The directory with no meta was not indexed either.
    await expect(manager().queryCacheTracks()).resolves.toHaveLength(1);
  });

  it("does not remove partial files while a cache write is in flight", async () => {
    // First manager has finished initialization, so its write can run.
    const writer = manager();
    await writer.queryCacheTracks();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let chunkWritten!: () => void;
    const entered = new Promise<void>((resolve) => {
      chunkWritten = resolve;
    });
    async function* slowChunks() {
      yield Buffer.from("live-partial");
      chunkWritten();
      await gate;
      yield Buffer.from("-done");
    }

    const writing = writer.cacheTrackFromStream("789", slowChunks(), trackInfo);
    await entered;

    // A second manager scanning the same directory must keep the live file.
    const entries = (await readdir(join(CACHE_PATH, "789"))).filter((name) =>
      name.endsWith(".part")
    );
    expect(entries).toHaveLength(1);
    await manager().queryCacheTracks();
    expect(vol.existsSync(join(CACHE_PATH, "789", entries[0]))).toBe(true);

    release();
    await writing;
    await expect(readFile(join(CACHE_PATH, "789", "audio"), "utf-8")).resolves.toBe(
      "live-partial-done"
    );
    expect(
      (await readdir(join(CACHE_PATH, "789"))).filter((name) => name.endsWith(".part"))
    ).toEqual([]);
  });
});

describe("PlayCacheManager.cacheTrack", () => {
  it("writes the audio and metadata, then indexes the track", async () => {
    const cache = manager();

    await cache.cacheTrack("123", Buffer.from("audio-bytes"), trackInfo);

    await expect(readFile(join(CACHE_PATH, "123", "audio"), "utf-8")).resolves.toBe("audio-bytes");
    const stored = JSON.parse(await readFile(join(CACHE_PATH, "123", "meta.json"), "utf-8"));
    expect(stored).toMatchObject({
      songId: "123",
      md5: "md5",
      bitrate: 320000,
      playInfoStr: '{"id":1}',
      volumeGain: -2.5,
      fileSize: MiB,
      cached: 100,
      playInfoExist: true,
    });
    expect(stored.lastAccessTime).toEqual(expect.any(Number));

    await expect(cache.queryCacheTracks()).resolves.toEqual([
      expect.objectContaining({ songId: "123" }),
    ]);
  });

  it("notifies the frontend with an update of type 1", async () => {
    await manager().cacheTrack("123", Buffer.from("audio"), trackInfo);

    expect(notifications()).toEqual([
      expect.objectContaining({ songId: "123", playCacheUpdateType: 1 }),
    ]);
    expect(hoisted.send).toHaveBeenCalledWith(
      "channel.call",
      "storage.onPlayCacheUpdate",
      expect.objectContaining({ songId: "123" })
    );
  });
});

it("caches a track from a stream without buffering the whole file", async () => {
  const cache = manager();
  async function* chunks() {
    yield Buffer.from("audio-");
    yield Buffer.from("bytes");
  }

  await cache.cacheTrackFromStream("123", chunks(), trackInfo);

  await expect(readFile(join(CACHE_PATH, "123", "audio"), "utf-8")).resolves.toBe("audio-bytes");
  expect((await readdir(join(CACHE_PATH, "123"))).filter((name) => name.endsWith(".part"))).toEqual(
    []
  );
  await expect(cache.queryCacheTracks()).resolves.toEqual([
    expect.objectContaining({ songId: "123" }),
  ]);
});

it("leaves no partial file or index entry when the stream fails", async () => {
  const cache = manager();
  async function* failing() {
    yield Buffer.from("partial");
    throw new Error("stream broke");
  }

  await expect(cache.cacheTrackFromStream("123", failing(), trackInfo)).rejects.toThrow(
    "stream broke"
  );

  expect(vol.existsSync(join(CACHE_PATH, "123", "audio"))).toBe(false);
  expect((await readdir(join(CACHE_PATH, "123"))).filter((name) => name.endsWith(".part"))).toEqual(
    []
  );
  await expect(cache.queryCacheTracks()).resolves.toEqual([]);
});

describe("PlayCacheManager.getCachedTrack", () => {
  it("returns the metadata and the audio path", async () => {
    const cache = manager();
    await cache.cacheTrack("123", Buffer.from("audio"), trackInfo);

    const cached = await cache.getCachedTrack("123");

    expect(cached?.audioPath).toBe(resolve(CACHE_PATH, "123", "audio"));
    expect(cached?.meta).toMatchObject({ songId: "123", md5: "md5" });
  });

  it("refreshes the access time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      const cache = manager();
      await cache.cacheTrack("123", Buffer.from("audio"), trackInfo);
      const cachedAt = (await cache.getCachedTrack("123"))!.meta.lastAccessTime;

      vi.setSystemTime(new Date("2026-01-01T00:01:00Z"));
      const later = await cache.getCachedTrack("123");

      expect(later!.meta.lastAccessTime).toBe(cachedAt + 60);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns null for a song that is not cached", async () => {
    await expect(manager().getCachedTrack("nope")).resolves.toBeNull();
  });

  it("forgets a track whose audio file disappeared", async () => {
    const cache = manager();
    await cache.cacheTrack("123", Buffer.from("audio"), trackInfo);
    vol.rmSync(join(CACHE_PATH, "123"), { recursive: true, force: true });

    await expect(cache.getCachedTrack("123")).resolves.toBeNull();
    await expect(cache.queryCacheTracks()).resolves.toEqual([]);
  });
});

describe("PlayCacheManager.getInfo", () => {
  it("falls back to the documented defaults", async () => {
    const info = await manager().getInfo();

    expect(info).toMatchObject({
      ABName: "PH-PC-Cache-Switch",
      groupName: "t1",
      autoCacheSize: 1,
      autoCacheSizeReal: 1,
      clearLimitMax: 10,
      clearToLimit: 8,
      settingLowLimit: 10,
      settingUpLimit: 50,
      userSettingSize: 10,
      userSettingSizeReal: 10,
      manuSetting: false,
      configJson: "",
      cachePath: CACHE_PATH,
      currentCachedSize: 0,
    });
    expect(info.diskFreeSize).toBeGreaterThanOrEqual(0);
  });

  it("reflects the configured limits and flags", async () => {
    const cache = manager();
    cache.setConfig({
      ABName: "Custom-AB",
      autoCacheSize: "3",
      configJson: '{"a":1}',
      groupName: "group",
      manuSetting: "true",
      settingLowLimit: "5",
      settingUpLimit: "40",
      userSettingSize: "20",
    });

    await expect(cache.getInfo()).resolves.toMatchObject({
      ABName: "Custom-AB",
      groupName: "group",
      autoCacheSize: 3,
      clearLimitMax: 20,
      clearToLimit: 16,
      settingLowLimit: 5,
      settingUpLimit: 40,
      userSettingSize: 20,
      userSettingSizeReal: 20,
      manuSetting: true,
      configJson: '{"a":1}',
    });
  });

  it("reports the cached size from the index", async () => {
    const cache = manager();
    await cache.cacheTrack("1", Buffer.from("a"), {
      ...trackInfo,
      fileSize: MiB,
    });
    await cache.cacheTrack("2", Buffer.from("b"), {
      ...trackInfo,
      fileSize: MiB,
    });

    const info = await cache.getInfo();

    expect(info.currentCachedSize).toBeCloseTo((2 * MiB) / 1024 ** 3, 10);
  });
});

describe("PlayCacheManager eviction", () => {
  it("removes the oldest tracks when the cache is over the limit", async () => {
    const cache = manager();
    cache.setConfig({
      ABName: "AB",
      autoCacheSize: "1",
      configJson: "{}",
      groupName: "g",
      manuSetting: false,
      settingLowLimit: "0",
      settingUpLimit: "0",
      userSettingSize: "0",
    });

    await cache.cacheTrack("old", Buffer.from("a"), trackInfo);
    await cache.cacheTrack("new", Buffer.from("b"), trackInfo);

    await expect(cache.queryCacheTracks()).resolves.toEqual([]);
    expect(vol.existsSync(join(CACHE_PATH, "old"))).toBe(false);
    expect(notifications().filter((n) => n.playCacheUpdateType === 2)).toEqual([
      expect.objectContaining({ songId: "old" }),
      expect.objectContaining({ songId: "new" }),
    ]);
  });

  it("keeps everything while under the limit", async () => {
    const cache = manager();
    cache.setConfig({
      ABName: "AB",
      autoCacheSize: "1",
      configJson: "{}",
      groupName: "g",
      manuSetting: false,
      settingLowLimit: "10",
      settingUpLimit: "50",
      userSettingSize: "10",
    });

    await cache.cacheTrack("1", Buffer.from("a"), trackInfo);

    await expect(cache.queryCacheTracks()).resolves.toHaveLength(1);
    expect(notifications().some((n) => n.playCacheUpdateType === 2)).toBe(false);
  });
});

describe("PlayCacheManager.clearAll", () => {
  it("removes the cache directory and notifies the removal of every track", async () => {
    const cache = manager();
    await cache.cacheTrack("1", Buffer.from("a"), trackInfo);
    await cache.cacheTrack("2", Buffer.from("b"), trackInfo);
    hoisted.send.mockClear();

    await cache.clearAll();

    expect(vol.existsSync(CACHE_PATH)).toBe(false);
    await expect(cache.queryCacheTracks()).resolves.toEqual([]);
    expect(notifications()).toEqual([
      expect.objectContaining({ songId: "1", playCacheUpdateType: 2 }),
      expect.objectContaining({ songId: "2", playCacheUpdateType: 2 }),
    ]);
  });

  it("tolerates an already empty cache", async () => {
    const cache = manager();

    await expect(cache.clearAll()).resolves.toBeUndefined();
    await expect(cache.queryCacheTracks()).resolves.toEqual([]);
  });
});
