import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { LockedSource, PlannedSource, SourceDigest } from "./model.ts";
import { describeError } from "../core/errors.ts";
import { sha256 } from "../core/hash.ts";

export interface FetchSourceOptions {
  cacheDir: string;
  offline?: boolean;
  refresh?: boolean;
}

/**
 * A single archive can exceed 200 MB, and a slow uplink serves it at ~1 MB/s;
 * the ceiling must be generous enough that a healthy slow download completes
 * rather than being truncated and retried forever.
 */
const DOWNLOAD_TIMEOUT_MS = 45 * 60 * 1000;
const DOWNLOAD_ATTEMPTS = 3;

function cacheRelative(path: string): string {
  return path.replaceAll("\\", "/");
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function digest(path: string) {
  const h256 = createHash("sha256");
  const h512 = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    h256.update(buffer);
    h512.update(buffer);
  }
  return { sha256: h256.digest("hex"), sha512: h512.digest("hex"), size };
}

function digestPath(cacheDir: string, digest: SourceDigest): string {
  return join(cacheDir, digest.algorithm, digest.value.slice(0, 2), digest.value);
}

function blobPath(cacheDir: string, digest: string): string {
  return join(cacheDir, "sha256", digest.slice(0, 2), digest);
}

async function download(source: PlannedSource, destination: string, expected: SourceDigest[]) {
  await mkdir(dirname(destination), { recursive: true });
  const temp = `${destination}.${randomUUID()}.part`;
  // The canonical URL is tried first; mirrors only see traffic after it fails,
  // which keeps a healthy network on the published host.
  const urls = [source.url, ...(source.mirrors ?? [])].filter((url): url is string => Boolean(url));
  if (urls.length === 0) {
    throw new Error(`${source.origins.join(", ")}: source has no url to download`);
  }
  const failures = new Map<string, string>();
  try {
    let downloaded = false;
    for (const url of urls) {
      for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
        try {
          const response = await fetch(url, {
            headers: { "User-Agent": "open-orpheus-packaging/1.0" },
            signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
          });
          if (!response.ok || response.body === null) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
          }
          await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));
          downloaded = true;
          break;
        } catch (error) {
          await rm(temp, { force: true });
          failures.set(url, describeError(error));
          console.error(
            `warning: download attempt ${attempt} failed for ${source.origins.join(", ")} from ${url}: ${describeError(error)}`
          );
          if (attempt < DOWNLOAD_ATTEMPTS) await new Promise((r) => setTimeout(r, 2000 * attempt));
        }
      }
      if (downloaded) break;
    }
    if (!downloaded) {
      const detail = [...failures].map(([url, error]) => `${url}: ${error}`).join("\n  ");
      throw new Error(
        `cannot download ${source.origins.join(", ")} after ${urls.length} location(s):\n  ${detail}`
      );
    }
    const info = await digest(temp);
    for (const item of expected) {
      const actual = item.algorithm === "sha256" ? info.sha256 : info.sha512;
      if (actual !== item.value) {
        throw new Error(
          `checksum mismatch for ${source.origins.join(", ")} downloaded from ${source.url}: got ${actual} (${item.algorithm}), expected ${item.value}`
        );
      }
    }
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function localFile(
  source: PlannedSource,
  options: FetchSourceOptions
): Promise<LockedSource> {
  if (source.localPath === undefined) throw new Error("local source has no path");
  const temporary = join(options.cacheDir, "tmp", `${randomUUID()}.part`);
  await mkdir(dirname(temporary), { recursive: true });
  try {
    await pipeFile(source.localPath, temporary);
    const info = await digest(temporary);
    const destination = blobPath(options.cacheDir, info.sha256);
    await mkdir(dirname(destination), { recursive: true });
    await rename(temporary, destination);
    return {
      ...source,
      sha256: info.sha256,
      sha512: info.sha512,
      size: info.size,
      cachePath: cacheRelative(relative(options.cacheDir, destination)),
    };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function pipeFile(from: string, to: string) {
  await pipeline(createReadStream(from), createWriteStream(to));
}

export async function fetchSource(
  source: PlannedSource,
  options: FetchSourceOptions
): Promise<LockedSource> {
  if (source.kind === "git") {
    if (source.url === undefined || source.commit === undefined) {
      throw new Error(`${source.origins.join(", ")}: git source needs url and commit`);
    }
    const urlHash = sha256(source.url);
    const cachePath = join("git", urlHash.slice(0, 2), `${urlHash}-${source.commit}.tar.gz`);
    const destination = join(options.cacheDir, cachePath);
    if (!options.refresh && (await exists(destination))) {
      const info = await digest(destination);
      return {
        ...source,
        sha256: info.sha256,
        sha512: info.sha512,
        size: info.size,
        cachePath: cacheRelative(cachePath),
      };
    }
    if (options.offline) throw new Error(`${source.origins.join(", ")}: git source not cached`);
    await mkdir(dirname(destination), { recursive: true });
    const work = join(options.cacheDir, "tmp", `git-${randomUUID()}`);
    try {
      const { execFile } = await import("node:child_process");
      const run = (args: string[]) =>
        new Promise<void>((done, fail) => {
          execFile("git", args, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error) =>
            error ? fail(error) : done()
          );
        });
      await run(["init", "--quiet", work]);
      await run(["-C", work, "remote", "add", "origin", source.url]);
      try {
        await run(["-C", work, "fetch", "--depth", "1", "origin", source.commit]);
      } catch {
        await run(["-C", work, "fetch", "origin"]);
      }
      await run(["-C", work, "checkout", "--quiet", "--detach", source.commit]);
      const tar = join(work, "..", `${randomUUID()}.tar.gz`);
      await new Promise<void>((done, fail) => {
        execFile(
          "tar",
          [
            "--sort=name",
            "--mtime=@0",
            "--owner=0",
            "--group=0",
            "--numeric-owner",
            "--exclude=.git",
            "--exclude=*/.git",
            "-czf",
            tar,
            "-C",
            work,
            ".",
          ],
          (error) => (error ? fail(error) : done())
        );
      });
      await rename(tar, destination);
      const info = await digest(destination);
      return {
        ...source,
        sha256: info.sha256,
        sha512: info.sha512,
        size: info.size,
        cachePath: cacheRelative(cachePath),
      };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  // file / archive
  const declared = source.declaredDigests;
  const primary = declared.find((d) => d.algorithm === "sha256") ?? declared[0];
  if (primary === undefined) {
    if (source.localPath !== undefined) return localFile(source, options);
    throw new Error(`${source.origins.join(", ")}: no checksum declared`);
  }
  const destination = digestPath(options.cacheDir, primary);
  const cachePath = cacheRelative(relative(options.cacheDir, destination));
  const expected = declared;
  let info: Awaited<ReturnType<typeof digest>> | undefined;
  if (!options.refresh && (await exists(destination))) {
    info = await digest(destination);
    if (
      !expected.every((d) => (d.algorithm === "sha256" ? info!.sha256 : info!.sha512) === d.value)
    ) {
      info = undefined;
      await rm(destination, { force: true });
    }
  }
  if (info === undefined) {
    if (options.offline) throw new Error(`${source.origins.join(", ")}: not cached and offline`);
    if (source.localPath !== undefined) {
      await mkdir(dirname(destination), { recursive: true });
      await pipeFile(source.localPath, destination);
    } else {
      await download(source, destination, expected);
    }
    info = await digest(destination);
    if (
      !expected.every((d) => (d.algorithm === "sha256" ? info!.sha256 : info!.sha512) === d.value)
    ) {
      await rm(destination, { force: true });
      throw new Error(`${source.origins.join(", ")}: checksum mismatch`);
    }
  }
  return { ...source, sha256: info.sha256, sha512: info.sha512, size: info.size, cachePath };
}

export async function fetchAll(
  sources: PlannedSource[],
  options: FetchSourceOptions
): Promise<LockedSource[]> {
  const results: LockedSource[] = [];
  // Large archives share one uplink: parallel transfers only split the
  // bandwidth and trip per-request timeouts, so fetch them one at a time.
  for (const source of sources) results.push(await fetchSource(source, options));
  return results;
}
