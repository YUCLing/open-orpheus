import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { PackageArch } from "../core/arch.ts";
import { packagingConfig } from "../config.ts";
import { describeError } from "../core/errors.ts";
import { sha256 } from "../core/hash.ts";
import { run } from "../executor.ts";
import { PROJECT_ROOT, type Job } from "../model.ts";
import { at, canonical, origins } from "./endpoints.ts";
import { fetchJson, fetchText, type FetchTarget } from "./http.ts";
import { electronArchive, electronCacheDir, parseElectronDigests } from "./electron.ts";
import { toolchainPlan, type ToolchainPlan } from "../plan.ts";
import type { ToolAxis } from "../tools/types.ts";
import { archTarget, type PlannedSource } from "./model.ts";

/** Guidance appended when a host is unreachable, not merely slow. */
function proxyHint(host: string): string {
  return `check connectivity to ${host}; behind a proxy, run with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY set (Node 24+)`;
}

function sourceId(source: Omit<PlannedSource, "id">): string {
  return sha256(
    [
      source.kind,
      source.url ?? "",
      source.commit ?? "",
      source.filename ?? "",
      source.dest ?? "",
      ...source.declaredDigests.map((d) => `${d.algorithm}:${d.value}`).sort(),
    ].join("\0")
  );
}

function withId(source: Omit<PlannedSource, "id">): PlannedSource {
  return { ...source, id: sourceId(source) };
}

/** The parts of a planned source that locate it: canonical URL plus mirrors. */
function located(target: FetchTarget): Pick<PlannedSource, "url" | "mirrors"> {
  return { url: target.url, mirrors: target.mirrors };
}

async function nodeSources(job: Job): Promise<PlannedSource[]> {
  const version = job.pins.node;
  const checksums = await fetchText(at(origins.node, `/v${version}/SHASUMS256.txt`), {
    what: `node ${version} checksums`,
    hint: proxyHint("nodejs.org"),
  });
  const digests = new Map<string, string>();
  for (const line of checksums.split("\n")) {
    const [digest, filename] = line.trim().split(/\s+/);
    if (digest && filename && /^[a-f0-9]{64}$/i.test(digest))
      digests.set(filename, digest.toLowerCase());
  }
  return packagingConfig.arches.map((arch) => {
    const file = archTarget(job.pins, arch).files.node;
    const digest = digests.get(file);
    if (!digest) throw new Error(`No SHA256 for ${file} in node ${version} SHASUMS256.txt`);
    return withId({
      kind: "file",
      tool: "node",
      origins: [`nodejs.org v${version}`],
      ...located(at(origins.node, `/v${version}/${file}`)),
      filename: file,
      onlyArches: [arch],
      declaredDigests: [{ algorithm: "sha256", value: digest }],
    });
  });
}

/** Read a `<hex>  <filename>` checksum sidecar and reject anything else. */
function parseSha256Sidecar(text: string, what: string): string {
  const digest = (text.trim().split(/\s+/)[0] ?? "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`${what} is not a SHA-256 sum: ${JSON.stringify(text.trim().slice(0, 80))}`);
  }
  return digest;
}

async function rustSources(job: Job): Promise<PlannedSource[]> {
  const sources: PlannedSource[] = [];
  for (const arch of packagingConfig.arches) {
    const file = archTarget(job.pins, arch).files.rust;
    const digest = parseSha256Sidecar(
      await fetchText(at(origins.rust, `/${file}.sha256`), {
        what: `${file} checksum`,
        hint: proxyHint("static.rust-lang.org"),
      }),
      `${file}.sha256`
    );
    sources.push(
      withId({
        kind: "file",
        tool: "rust",
        origins: [`rust-lang.org ${job.pins.rust}`],
        ...located(at(origins.rust, `/${file}`)),
        filename: file,
        onlyArches: [arch],
        declaredDigests: [{ algorithm: "sha256", value: digest }],
      })
    );
  }
  const std = archTarget(job.pins, "amd64").files.rustStd;
  const digest = parseSha256Sidecar(
    await fetchText(at(origins.rust, `/${std}.sha256`), {
      what: `${std} checksum`,
      hint: proxyHint("static.rust-lang.org"),
    }),
    `${std}.sha256`
  );
  sources.push(
    withId({
      kind: "file",
      tool: "rust",
      origins: ["rust-lang.org wasm32 std"],
      ...located(at(origins.rust, `/${std}`)),
      filename: std,
      declaredDigests: [{ algorithm: "sha256", value: digest }],
    })
  );
  return sources;
}

/**
 * Read a published `.sha256sum` sidecar.
 *
 * GitHub serves release assets from a separate host that some networks block
 * even when the API is reachable, so a cached copy of the archive is accepted
 * as the digest authority instead of failing the whole resolution.
 */
async function fetchDigest(url: string, filename: string, size?: number): Promise<string> {
  try {
    return await fetchText(url, {
      what: `${filename}.sha256sum`,
      hint: "GitHub serves release assets from a separate host that some networks block; behind a proxy run with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY set, or keep a copy of the archive in out/.cache/packaging/sha256 so its digest can be reused",
    });
  } catch (error) {
    if (size === undefined) throw error;
    const digest = await findCachedBySize(size);
    if (digest !== undefined) return digest;
    throw new Error(
      `${describeError(error)}\n  no copy of ${filename} (${size} bytes) is cached in out/.cache/packaging/sha256 either`
    );
  }
}

/**
 * Find an already-cached copy of a GitHub release asset.
 *
 * The cache is content-addressed, so the name is not stored; GitHub's API
 * exposes each asset's size, which is enough to pick the candidate and hash it.
 */
async function findCachedBySize(size: number): Promise<string | undefined> {
  const root = resolve(PROJECT_ROOT, "out/.cache/packaging/sha256");
  for (const shard of await readdir(root).catch(() => [] as string[])) {
    for (const name of await readdir(join(root, shard)).catch(() => [] as string[])) {
      const path = join(root, shard, name);
      const info = await stat(path).catch(() => undefined);
      if (info?.size !== size) continue;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
      return hash.digest("hex");
    }
  }
  return undefined;
}

/**
 * The Electron runtime Forge unpacks, pinned per architecture.
 *
 * `pnpm fetch` only fills a package store; it never carries the runtime the
 * electron package downloads separately. An offline deb-src/SRPM build has no
 * user cache to fall back on, so the archive travels with the source package,
 * staged where `@electron/get` looks under `$XDG_CACHE_HOME`.
 */
async function electronSources(job: Job): Promise<PlannedSource[]> {
  const pinned = job.pins.electron;
  const checksums = await fetchText(
    at(origins.github, `/electron/electron/releases/download/v${pinned}/SHASUMS256.txt`),
    { what: `electron ${pinned} checksums`, hint: proxyHint("github.com") }
  );
  const digests = parseElectronDigests(checksums);
  return packagingConfig.arches.map((arch: PackageArch) => {
    const file = electronArchive(pinned, arch);
    const digest = digests.get(file);
    if (digest === undefined) {
      throw new Error(`No SHA256 for ${file} in electron ${pinned} SHASUMS256.txt`);
    }
    return withId({
      kind: "file",
      origins: [`electron ${pinned}`],
      url: canonical(origins.github, `/electron/electron/releases/download/v${pinned}/${file}`),
      filename: file,
      // `$XDG_CACHE_HOME/electron/<hash>/`, where `@electron/get` looks: the
      // install script and Forge both resolve the runtime from there.
      dest: join("cache", "electron", electronCacheDir(pinned)),
      onlyArches: [arch],
      declaredDigests: [{ algorithm: "sha256", value: digest }],
    });
  });
}

async function wasmSources(job: Job): Promise<PlannedSource[]> {
  const version = job.pins.wasmBindgen;
  // An unauthenticated API request is limited to 60 calls per hour per
  // address, which a shared build machine can exhaust on its own.
  const token = process.env.GITHUB_TOKEN;
  const release = await fetchJson<{
    assets: Array<{ name: string; browser_download_url: string; size: number }>;
  }>(`https://api.github.com/repos/wasm-bindgen/wasm-bindgen/releases/tags/${version}`, {
    what: `wasm-bindgen ${version} release metadata`,
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    hint: proxyHint("api.github.com"),
  });
  const sources: PlannedSource[] = [];
  for (const arch of packagingConfig.arches) {
    const file = archTarget(job.pins, arch).files.wasm;
    const asset = release.assets.find((a) => a.name === `${file}.sha256sum`);
    if (!asset) throw new Error(`wasm-bindgen ${version} publishes no ${file}.sha256sum`);
    // The fallback looks the archive up in the cache by size, so it needs the
    // archive's, not the sidecar's.
    const archive = release.assets.find((a) => a.name === file);
    if (!archive) throw new Error(`wasm-bindgen ${version} publishes no ${file}`);
    const digest = parseSha256Sidecar(
      await fetchDigest(asset.browser_download_url, file, archive.size),
      `${file}.sha256sum`
    );
    sources.push(
      withId({
        kind: "file",
        tool: "wasm",
        origins: [`wasm-bindgen ${version}`],
        url: canonical(
          origins.github,
          `/wasm-bindgen/wasm-bindgen/releases/download/${version}/${file}`
        ),
        filename: file,
        onlyArches: [arch],
        declaredDigests: [{ algorithm: "sha256", value: digest }],
      })
    );
  }
  return sources;
}

/**
 * The Binaryen release providing `wasm-opt`.
 *
 * Unlike wasm-bindgen this needs no API round-trip: Binaryen's tag and asset
 * names follow the pin, and a `.sha256` sidecar sits next to each archive.
 */
async function binaryenSources(job: Job): Promise<PlannedSource[]> {
  const version = job.pins.binaryen;
  const tag = `version_${version}`;
  const sources: PlannedSource[] = [];
  for (const arch of packagingConfig.arches) {
    const file = archTarget(job.pins, arch).files.binaryen;
    const url = canonical(origins.github, `/WebAssembly/binaryen/releases/download/${tag}/${file}`);
    const digest = parseSha256Sidecar(
      await fetchText(`${url}.sha256`, {
        what: `binaryen ${version} ${file} checksum`,
        hint: proxyHint("github.com"),
      }),
      `${file}.sha256`
    );
    sources.push(
      withId({
        kind: "file",
        tool: "wasm",
        origins: [`binaryen ${version}`],
        url,
        filename: file,
        onlyArches: [arch],
        declaredDigests: [{ algorithm: "sha256", value: digest }],
      })
    );
  }
  return sources;
}

async function pnpmSources(job: Job): Promise<PlannedSource[]> {
  const version = job.pins.pnpm;
  // package.json's packageManager field is the integrity authority for the
  // wrapper: "+sha512.<hex>" is the exact digest npm publishes for that tarball.
  const manager = job.packageManager ?? "";
  const integrity = /^pnpm@[^+]+\+sha512\.([a-f0-9]{128})$/.exec(manager)?.[1];
  if (integrity === undefined) {
    throw new Error(
      `package.json packageManager must pin pnpm with a sha512 integrity, got: ${manager || "(missing)"}`
    );
  }
  const sources: PlannedSource[] = [
    withId({
      kind: "file",
      tool: "pnpm",
      origins: ["pnpm wrapper"],
      ...located(at(origins.npm, `/pnpm/-/pnpm-${version}.tgz`)),
      filename: `pnpm-${version}.tgz`,
      declaredDigests: [{ algorithm: "sha512", value: integrity }],
    }),
  ];
  for (const arch of packagingConfig.arches) {
    const target = archTarget(job.pins, arch);
    const pkg = target.pnpmPackage;
    const meta = await fetchJson<{ dist?: { integrity?: string } }>(
      at(origins.npm, `/${pkg}/${version}`),
      { what: `${pkg} ${version} metadata`, hint: proxyHint("registry.npmjs.org") }
    );
    const published = meta.dist?.integrity;
    if (!published) throw new Error(`npm publishes no integrity for ${pkg}@${version}`);
    const hex = Buffer.from(published.replace(/^sha512-/, ""), "base64").toString("hex");
    const tarball = `/${pkg}/-/${pkg.split("/")[1]}-${version}.tgz`;
    sources.push(
      withId({
        kind: "file",
        tool: "pnpm",
        origins: [`pnpm native ${arch}`],
        ...located(at(origins.npm, tarball)),
        filename: target.files.pnpmNative,
        onlyArches: [arch],
        declaredDigests: [{ algorithm: "sha512", value: hex }],
      })
    );
  }
  return sources;
}

/**
 * Run the two flatpak-builder-tools generators.
 *
 * They write `generated-node-sources.json` and `generated-cargo-sources.json`
 * into the cache; the manifest includes those files by name, so their contents
 * never pass through this module.
 */
async function runFlatpakGenerators(job: Job, cacheDir: string): Promise<void> {
  const node = resolve(cacheDir, `generated-node-sources.json`);
  const cargo = resolve(cacheDir, `generated-cargo-sources.json`);
  // The generators write their output files directly; on a clean checkout the
  // cache directory does not exist yet and they fail on open(), so create it
  // before spawning them.
  await mkdir(cacheDir, { recursive: true });
  // Both are flatpak-builder-tools scripts that must be on PATH. A missing one
  // is a setup problem, and its own stderr (a Python traceback, usually) is the
  // only thing that explains what went wrong.
  await run(
    "flatpak-node-generator",
    ["--pnpm-store-version", "v11", "pnpm", resolve(job.projectRoot, "pnpm-lock.yaml"), "-o", node],
    job.projectRoot
  );
  await run(
    "flatpak-cargo-generator",
    [resolve(job.projectRoot, "Cargo.lock"), "-o", cargo],
    job.projectRoot
  );
}

/** The tool axes whose archives the build unpacks. */
export function archivedAxes(plan: ToolchainPlan | undefined): ToolAxis[] {
  return (["node", "rust", "wasm", "pnpm"] as ToolAxis[]).filter(
    (axis) => plan?.[axis].name === "vendor"
  );
}

export async function generateSources(job: Job): Promise<PlannedSource[]> {
  // Only the archives the build actually unpacks travel in the source package:
  // a `system` or `network` tool contributes nothing to `vendor/`, and resolving
  // its pin would download hundreds of megabytes nobody installs.
  const axes = new Set(archivedAxes(toolchainPlan(job)));

  const sources: PlannedSource[] = [];
  if (axes.has("node")) sources.push(...(await nodeSources(job)));
  if (axes.has("rust")) sources.push(...(await rustSources(job)));
  if (axes.has("wasm")) {
    // The wasm tool axis is two archives: wasm-bindgen and the Binaryen
    // release that provides wasm-opt.
    sources.push(...(await wasmSources(job)), ...(await binaryenSources(job)));
  }
  if (axes.has("pnpm")) sources.push(...(await pnpmSources(job)));
  if (job.mode === "source") {
    // A Flathub manifest gets the same archive from flatpak-node-generator.
    sources.push(...(await electronSources(job)));
  }
  // The Flatpak generators describe Flatpak's module sources; deb-src and SRPM
  // builds never consume them, so they must not be required there. The project
  // tarball is not resolved here: the manifest names it from `sources/project.ts`.
  if (job.mode === "flathub") {
    await runFlatpakGenerators(job, resolve(job.projectRoot, "out/.cache/packaging"));
  }
  return sources;
}
