import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { linkTree } from "../sources/link.ts";

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("vendor tree linking", () => {
  it("replaces a target left behind by a failed hardlink attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "oo-link-"));
    created.push(root);
    const from = join(root, "from");
    const to = join(root, "to");
    await mkdir(join(from, "v11"), { recursive: true });
    await writeFile(join(from, "v11", "file"), "content\n");
    // What `cp -al` leaves when the hardlink cannot cross a filesystem.
    await mkdir(join(to, "v11"), { recursive: true });
    await writeFile(join(to, "v11", "leftover"), "partial\n");

    await linkTree(from, to);

    // Copying a directory into an existing one would nest it: `v11/v11/file`.
    expect(await readdir(join(to, "v11"))).toEqual(["file"]);
  });
});
