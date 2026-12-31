import { beforeEach, describe, expect, it, vi } from "vitest";

// memfs-backed, see `__mocks__/fs/promises.cts` and `__mocks__/fs.cts`.
vi.mock("node:fs/promises");
vi.mock("node:fs", async () => (await import("memfs")).fs);

import { vol } from "memfs";

import LocalByteRangeSource from "../../src/main/audio/LocalByteRangeSource";

async function collect(iterable: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("LocalByteRangeSource", () => {
  beforeEach(() => {
    vol.reset();
    vol.mkdirSync("/music", { recursive: true });
  });

  it("reports the whole file as available", async () => {
    vol.writeFileSync("/music/song.m4a", Buffer.alloc(1234));

    const source = new LocalByteRangeSource("/music/song.m4a");
    await source.whenReady();

    expect(source.path).toBe("/music/song.m4a");
    expect(source.totalLength).toBe(1234);
    expect(source.prefixEnd()).toBe(1234);
    expect(source.mimeType).toContain("audio");
  });

  it("never needs to download anything", async () => {
    vol.writeFileSync("/music/song.m4a", Buffer.alloc(8));
    const source = new LocalByteRangeSource("/music/song.m4a");

    await expect(source.ensureRange(0, 8)).resolves.toBeUndefined();
  });

  it("streams a requested byte range", async () => {
    vol.writeFileSync("/music/song.m4a", Buffer.from("0123456789"));

    const source = new LocalByteRangeSource("/music/song.m4a");

    await expect(collect(source.readRange(2, 5))).resolves.toEqual(Buffer.from("234"));
    await expect(collect(source.readRange(5, 100))).resolves.toEqual(Buffer.from("56789"));
    await expect(collect(source.readRange(20, 30))).resolves.toEqual(Buffer.alloc(0));
  });

  it("rejects when the file is missing", async () => {
    const source = new LocalByteRangeSource("/music/missing.m4a");

    await expect(source.whenReady()).rejects.toThrow();
  });
});
