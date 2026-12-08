import { execFile as execFileCb } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFile = promisify(execFileCb);

import { electronCacheDir, parseElectronDigests } from "../sources/electron.ts";
import {
  assertSubmodulesClean,
  createPinnedSubmoduleSources,
  parseFlatpakSource,
} from "../sources/project.ts";
import { PROJECT_ROOT } from "../model.ts";

describe("flathub project source", () => {
  it("is absent when the release URL is not provided", () => {
    expect(parseFlatpakSource(undefined)).toBeUndefined();
    expect(parseFlatpakSource("")).toBeUndefined();
  });

  it("splits the published release into url and digest", () => {
    const digest = "a".repeat(64);
    expect(
      parseFlatpakSource(`https://example.invalid/open-orpheus-0.22.0.tar.gz+${digest}`)
    ).toEqual({
      type: "archive",
      url: "https://example.invalid/open-orpheus-0.22.0.tar.gz",
      sha256: digest,
    });
  });

  it("lower-cases a digest the release notes spelled in upper case", () => {
    expect(parseFlatpakSource(`https://example.invalid/x.tar.gz+${"A".repeat(64)}`)).toEqual({
      type: "archive",
      url: "https://example.invalid/x.tar.gz",
      sha256: "a".repeat(64),
    });
  });

  it("rejects a value that is not url+sha256hex", () => {
    expect(() => parseFlatpakSource("https://example.invalid/x.tar.gz")).toThrow(
      /must be "url\+sha256hex"/
    );
    expect(() => parseFlatpakSource("https://example.invalid/x.tar.gz+deadbeef")).toThrow(
      /must be "url\+sha256hex"/
    );
  });

  it("picks the remote source over a local tarball", async () => {
    const { resolveProjectSource } = await import("../sources/project.ts");
    const source = await resolveProjectSource(
      "/nonexistent",
      { name: "open-orpheus", version: "0.0.0" },
      "/nonexistent",
      `https://example.invalid/project.tar.gz+${"b".repeat(64)}`
    );
    // No tarball is built and no git tree is read when a URL is given.
    expect(source).toEqual({
      type: "archive",
      url: "https://example.invalid/project.tar.gz",
      sha256: "b".repeat(64),
    });
  });

  it("pins each submodule at the commit the parent tree records", async () => {
    const sources = await createPinnedSubmoduleSources(PROJECT_ROOT);

    // A GitHub tag archive has no submodule contents, so the manifest has to
    // name one git source per submodule, at the recorded commit.
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) {
      expect(source.type).toBe("git");
      expect(source.commit).toMatch(/^[a-f0-9]{40}$/);
      expect(source.dest).toMatch(/^packages\//);
      expect(source.url).toMatch(/^https?:\/\//);
    }
  });

  it("names @electron/get's cache directory from the download URL", () => {
    // Pinned to the value flatpak-node-generator writes for the same release:
    // both sides must agree or the install script misses the cache.
    expect(electronCacheDir("45.6.1")).toBe(
      "f99b0d5148739f499cd150742d05d943b7049eaef6568de0f2f58c95fcc97bce"
    );
  });

  it("refuses a submodule that is not checked out at the recorded commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "oo-submodule-"));
    try {
      await execFile("git", ["init", "-q", root]);
      await writeFile(join(root, "file.txt"), "x\n");
      await execFile("git", ["-C", root, "add", "."]);
      await execFile("git", [
        "-C",
        root,
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "user.name=test",
        "commit",
        "-qm",
        "init",
      ]);
      // A gitlink with no checkout behind it: `git submodule status` marks it "-".
      const head = (await execFile("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
      await execFile("git", [
        "-C",
        root,
        "update-index",
        "--add",
        "--cacheinfo",
        "160000",
        head,
        "packages/plugin",
      ]);
      await writeFile(
        join(root, ".gitmodules"),
        '[submodule "packages/plugin"]\n\tpath = packages/plugin\n\turl = https://example.invalid/x.git\n'
      );

      await expect(assertSubmodulesClean(root)).rejects.toThrow(
        /uninitialized or mismatched submodule/
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads Electron's binary-mode checksum lines", () => {
    const digest = "c0970f342bf3d1483195437015f1bb0d319478f6c3d210d538ed21e4222f6a3c";
    const digests = parseElectronDigests(
      `1943c907c218ad10579a0cab7b2a0e19c4ad3c3c0206f571de58b1cdba536213 *electron-v45.6.1-linux-arm64.zip\n` +
        `${digest} *electron-v45.6.1-linux-x64.zip\n`
    );

    // The leading `*` (binary mode) is part of the line, not of the name.
    expect(digests.get("electron-v45.6.1-linux-x64.zip")).toBe(digest);
  });
});
