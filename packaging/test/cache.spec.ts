import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { publishCache } from "../sources/cache.ts";

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("cache publishing", () => {
  it("keeps the first copy when two builds publish the same digest", async () => {
    const root = await mkdtemp(join(tmpdir(), "oo-cache-"));
    created.push(root);
    const cached = join(root, "pnpm-store", "digest");
    const first = join(root, "tmp", "first");
    const second = join(root, "tmp", "second");
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await writeFile(join(first, "stamp"), "first");
    await writeFile(join(second, "stamp"), "second");

    await publishCache(first, cached);
    // The loser must not remove the winner's directory, nor fail the build.
    await publishCache(second, cached);

    expect(await readFile(join(cached, "stamp"), "utf-8")).toBe("first");
    expect(await readdir(join(root, "tmp"))).toEqual([]);
  });
});
