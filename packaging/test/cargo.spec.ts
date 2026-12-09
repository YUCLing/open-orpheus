import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { stripVendorChecksums } from "../sources/cargo.ts";

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("vendored crate checksums", () => {
  it("drops the per-file map but keeps the crate checksum", async () => {
    const root = await mkdtemp(join(tmpdir(), "oo-vendor-"));
    created.push(root);
    const crate = join(root, "freetype-sys-0.23.0");
    await mkdir(crate, { recursive: true });
    await writeFile(
      join(crate, ".cargo-checksum.json"),
      JSON.stringify({ files: { "libpng/config.sub": "abc" }, package: "def" })
    );

    await stripVendorChecksums(root);

    // Build scripts legitimately rewrite files such as config.sub; cargo
    // refuses the directory unless the per-file map is gone.
    expect(JSON.parse(await readFile(join(crate, ".cargo-checksum.json"), "utf-8"))).toEqual({
      files: {},
      package: "def",
    });
  });
});
