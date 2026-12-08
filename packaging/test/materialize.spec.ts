import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fetchAll } from "../sources/fetch.ts";
import { materialize } from "../sources/materialize.ts";
import type { PlannedSource } from "../sources/model.ts";

const execFile = promisify(execFileCb);

describe.runIf(process.platform === "linux")("vendor materialization", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "oo-packaging-test-"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("places files, extracts archives and records what the vendor tree holds", async () => {
    const payload = join(root, "payload", "dependency");
    await mkdir(payload, { recursive: true });
    await writeFile(join(payload, "hello.txt"), "hello\n");
    const archive = join(root, "archive.tar.gz");
    await execFile("tar", ["czf", archive, "-C", join(root, "payload"), "dependency"]);

    const loose = join(root, "loose.txt");
    await writeFile(loose, "loose\n");

    const sources: PlannedSource[] = [
      {
        id: "archive",
        kind: "archive",
        origins: ["test archive"],
        localPath: archive,
        filename: "archive.tar.gz",
        stripComponents: 1,
        onlyArches: ["amd64", "arm64"],
        declaredDigests: [],
      },
      {
        id: "file",
        kind: "file",
        origins: ["test file"],
        localPath: loose,
        filename: "loose.txt",
        declaredDigests: [],
      },
    ];
    const cacheDir = join(root, "cache");
    const locked = await fetchAll(sources, { cacheDir });
    const vendorDir = join(root, "vendor");
    await materialize(locked, { cacheDir, vendorDir, arches: ["amd64", "arm64"] });

    expect(await readFile(join(vendorDir, "hello.txt"), "utf-8")).toBe("hello\n");
    expect(await readFile(join(vendorDir, "loose.txt"), "utf-8")).toBe("loose\n");

    const manifest = JSON.parse(await readFile(join(vendorDir, ".sources.json"), "utf-8")) as {
      entries: unknown[];
    };
    expect(manifest.entries).toHaveLength(2);
    // The vendor tree is data the build unpacks; nothing in it is a script.
    expect(await readdir(vendorDir)).not.toContain("prepare.sh");
  });

  it("rejects a source dest that escapes the vendor tree", async () => {
    const cacheDir = join(root, "cache-escape");
    const loose = join(root, "escape-source.txt");
    await writeFile(loose, "nope\n");
    const sources: PlannedSource[] = [
      {
        id: "escape",
        kind: "file",
        origins: ["escape"],
        localPath: loose,
        filename: "escape.txt",
        dest: "../escape",
        declaredDigests: [],
      },
    ];
    const locked = await fetchAll(sources, { cacheDir });
    await expect(
      materialize(locked, {
        cacheDir,
        vendorDir: join(root, "vendor-escape"),
        arches: ["amd64"],
      })
    ).rejects.toThrow(/escapes the vendor tree/);
  });
});
