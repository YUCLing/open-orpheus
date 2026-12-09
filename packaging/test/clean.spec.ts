import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cleanOutDir, shouldCleanOutDir } from "../core/fs.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oo-out-"));
  roots.push(root);
  return root;
}

describe("output directory cleaning", () => {
  it("empties a directory under out/ by default", async () => {
    const root = await project();
    const dir = join(root, "out", "make", "flatpak-builder");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "stale-build.sh"), "#!/bin/sh\n");

    expect(shouldCleanOutDir([], dir, root)).toBe(true);
    await cleanOutDir(dir);
    await mkdir(dir, { recursive: true });

    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps artifacts under out/ when --no-clean is given", async () => {
    const root = await project();
    const dir = join(root, "out", "make", "flatpak-builder");

    expect(shouldCleanOutDir(["--no-clean"], dir, root)).toBe(false);
  });

  it("does not touch a --out directory outside the project without --clean", () => {
    const root = "/home/someone/project";

    expect(shouldCleanOutDir([], "/srv/packages", root)).toBe(false);
    expect(shouldCleanOutDir(["--clean"], "/srv/packages", root)).toBe(true);
    // The opt-out wins over the opt-in.
    expect(shouldCleanOutDir(["--clean", "--no-clean"], "/srv/packages", root)).toBe(false);
  });

  it("never empties out/ itself, which holds the source cache", () => {
    const root = "/home/someone/project";

    expect(shouldCleanOutDir([], "/home/someone/project/out", root)).toBe(false);
    // `--out out --clean` would otherwise delete the source cache and the
    // packaged app the release is about to stage.
    expect(shouldCleanOutDir(["--clean"], "/home/someone/project/out", root)).toBe(false);
  });

  it("never empties the checkout itself", () => {
    expect(shouldCleanOutDir(["--clean"], "/home/someone/project", "/home/someone/project")).toBe(
      false
    );
  });
});
