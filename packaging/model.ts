import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import { packagingConfig, type Format, type Intent, type Mode, type Toolchain } from "./config.ts";
import { assertHostArch, toNodeArch, toPackageArch, type PackageArch } from "./core/arch.ts";
import { artifactDir } from "./core/artifact.ts";
import type { ToolOverrides } from "./tools/source.ts";
import type { PackageMeta } from "./core/types.ts";
import { BINARYEN_VERSION, NODE_VERSION, RUST_VERSION } from "../tools/config/toolchain.ts";

export interface ToolchainPins {
  node: string;
  rust: string;
  wasmBindgen: string;
  binaryen: string;
  pnpm: string;
  electron: string;
}

export interface PackageJsonShape {
  name: string;
  version: string;
  description?: string;
  license?: string;
  author?: string | { name?: string; email?: string };
  packageManager?: string;
  devDependencies?: Record<string, string>;
}

export interface Job {
  format: Format;
  intent: Intent;
  mode: Mode;
  toolchain?: Toolchain;
  arch?: PackageArch;
  arches: PackageArch[];
  projectRoot: string;
  workDir: string;
  outDir: string;
  prebuilt?: string;
  meta: PackageMeta;
  pins: ToolchainPins;
  /** Per-tool overrides on top of the `toolchain` preset. */
  tools?: ToolOverrides;
  /** The verbatim `packageManager` field, the integrity authority for pnpm. */
  packageManager?: string;
  /** Ubuntu series a source package is uploaded for, e.g. `noble`. */
  series?: string;
  /** Debian revision for that upload, e.g. `1~jammy1`. */
  revision?: string;
  /** GPG key id for signing the `.dsc` and `.changes`; unsigned when absent. */
  sign?: string;
  devDependencies?: Record<string, string>;
}

export interface JobRequest {
  format: Format;
  intent: Intent;
  mode: Mode;
  toolchain?: Toolchain;
  arch?: string;
  /** The packaged app directory; defaults to Forge's `out/<name>-linux-<arch>`. */
  prebuilt?: string;
  projectRoot?: string;
  outDir?: string;
  /** Override where individual tools come from. */
  tools?: ToolOverrides;
  /** Changelog distribution for a source package, e.g. `noble`. */
  series?: string;
  /** Debian revision for the changelog, e.g. `1~jammy1`. */
  revision?: string;
  /** GPG key id for signing the source package; unsigned when absent. */
  sign?: string;
}

export const PROJECT_ROOT = resolve(import.meta.dirname, "..");

async function readPackageJson(projectRoot: string): Promise<PackageJsonShape> {
  return JSON.parse(
    await readFile(resolve(projectRoot, "package.json"), "utf-8")
  ) as PackageJsonShape;
}

function maintainerOf(author: PackageJsonShape["author"]): string | undefined {
  if (typeof author === "string") return author;
  if (author?.email) return `${author.name ?? ""} <${author.email}>`.trim();
  return author?.name;
}

async function resolvePins(projectRoot: string, pkg: PackageJsonShape): Promise<ToolchainPins> {
  const cargoToml = await readFile(resolve(projectRoot, "Cargo.toml"), "utf-8");
  const wasmBindgen = cargoToml.match(/^\s*wasm-bindgen\s*=\s*["']([^"']+)["']/m)?.[1];
  if (!wasmBindgen) throw new Error("Cannot find wasm-bindgen in Cargo.toml");
  const pnpm = pkg.packageManager?.match(/^pnpm@([^+]+)/)?.[1];
  if (!pnpm) throw new Error("Cannot determine pnpm version from packageManager");
  // The Electron runtime an offline build unpacks is pinned by the dependency
  // Forge itself resolves, so the two can never disagree.
  const electron = pkg.devDependencies?.electron;
  if (electron === undefined || !/^\d+\.\d+\.\d+$/.test(electron)) {
    throw new Error(
      `devDependencies.electron must be an exact version, got: ${electron ?? "(missing)"}`
    );
  }
  return {
    node: NODE_VERSION,
    rust: RUST_VERSION,
    wasmBindgen,
    binaryen: BINARYEN_VERSION,
    pnpm,
    electron,
  };
}

function packageMeta(pkg: PackageJsonShape): PackageMeta {
  return {
    name: pkg.name,
    version: pkg.version,
    appId: packagingConfig.app.id,
    license: pkg.license ?? "MIT",
    homepage: packagingConfig.app.homepage,
    summary: packagingConfig.app.summary,
    description: pkg.description ?? packagingConfig.app.description,
    maintainer: maintainerOf(pkg.author),
  };
}

/** Resolve and validate a packaging request. */
export async function resolveJob(request: JobRequest): Promise<Job> {
  assertRequest(request);
  const projectRoot = request.projectRoot ?? PROJECT_ROOT;
  const pkg = await readPackageJson(projectRoot);
  const pins = await resolvePins(projectRoot, pkg);
  // A binary package belongs to the machine that produces it unless another
  // one is named: there is no cross-architecture prebuilt tree to build from.
  const arch =
    request.arch !== undefined
      ? toPackageArch(request.arch)
      : request.mode === "release"
        ? toPackageArch(undefined)
        : undefined;

  if (request.mode === "release") {
    if (request.intent !== "binary") throw new Error("release mode only produces binary packages");
    // Before the prebuilt path is derived: on the wrong architecture it names a
    // tree that cannot exist, and that error would hide the real one.
    assertHostArch(arch);
  }

  if (request.mode === "source") {
    if (request.intent !== "source") throw new Error("source mode requires --intent source");
    if (request.prebuilt !== undefined) throw new Error("source mode cannot use --prebuilt");
  }

  if (request.mode === "flathub") {
    if (request.intent !== "source")
      throw new Error("flathub mode only produces a source manifest");
    if (request.format !== "flatpak")
      throw new Error("flathub mode only supports the flatpak format");
  }

  const toolchain = request.mode === "source" ? (request.toolchain ?? "vendor") : undefined;

  // A binary package belongs to one machine; a source package or a manifest is
  // built by someone else and therefore carries every architecture.
  const arches: PackageArch[] = request.mode === "release" ? [arch!] : [...packagingConfig.arches];

  // A release stages a packaged app. Naming it is optional: the default is
  // Forge's output, which is what `pnpm package` just wrote.
  const prebuilt =
    request.mode === "release"
      ? (request.prebuilt ?? resolve(projectRoot, "out", `${pkg.name}-linux-${toNodeArch(arch!)}`))
      : undefined;
  if (prebuilt !== undefined) await requirePrebuilt(prebuilt);

  return {
    format: request.format,
    intent: request.intent,
    mode: request.mode,
    toolchain,
    arch: request.mode === "source" ? undefined : arch,
    arches,
    projectRoot,
    workDir: resolve(projectRoot, packagingConfig.workRoot),
    outDir: request.outDir ?? defaultOutDir(projectRoot, request, arch),
    prebuilt,
    meta: packageMeta(pkg),
    pins,
    tools: request.tools,
    packageManager: pkg.packageManager,
    series: request.series,
    revision: request.revision,
    sign: request.sign,
  };
}

const TOOL_SOURCES = new Set(["vendor", "network", "system", "none"]);
const FORMATS: readonly Format[] = ["deb", "rpm", "appimage", "flatpak"];
const TOOLCHAINS: readonly Toolchain[] = ["vendor", "network", "system"];

/**
 * Reject a request the types cannot express but the CLI's casts still deliver.
 *
 * `--format deb-bogus` reaches the dispatcher as a string matching no case, and
 * its failure ("artifacts is not iterable") names neither the flag nor the fix.
 */
function assertRequest(request: JobRequest): void {
  if (!(FORMATS as readonly string[]).includes(request.format)) {
    throw new Error(`unknown format: ${String(request.format)} (expected ${FORMATS.join(", ")})`);
  }
  if (
    request.toolchain !== undefined &&
    !(TOOLCHAINS as readonly string[]).includes(request.toolchain)
  ) {
    throw new Error(
      `unknown toolchain: ${String(request.toolchain)} (expected ${TOOLCHAINS.join(", ")})`
    );
  }
  if (request.tools !== undefined) assertToolSources(request.tools);
  // These reach a changelog file and a gpg command line, so keep them to the
  // shapes those accept.
  if (request.series !== undefined && !/^[a-z][a-z0-9-]*$/.test(request.series)) {
    throw new Error(`unknown series: ${request.series}`);
  }
  if (request.revision !== undefined && !/^[A-Za-z0-9.+~]+$/.test(request.revision)) {
    throw new Error(`unknown revision: ${request.revision}`);
  }
  if (request.sign !== undefined && !/^[A-Fa-f0-9]{8,40}$/.test(request.sign)) {
    throw new Error(`unknown signing key: ${request.sign}`);
  }
}

/** Reject an unknown tool source before it reaches the plan. */
function assertToolSources(tools: ToolOverrides): void {
  for (const [tool, source] of Object.entries(tools)) {
    if (!TOOL_SOURCES.has(source as string)) {
      throw new Error(
        `unknown source for ${tool}: ${String(source)} (expected vendor, network, system, or none)`
      );
    }
  }
}

/**
 * Fail before any work starts when the packaged app is missing.
 *
 * Every release format stages that directory, and without it the build dies
 * inside format-specific code with a bare `ENOENT: access '…'`.
 */
async function requirePrebuilt(prebuilt: string): Promise<string> {
  const found = await stat(prebuilt).catch(() => undefined);
  if (found === undefined || !found.isDirectory()) {
    throw new Error(
      `packaged app not found: ${prebuilt}\n  release builds start from \`pnpm package\` output; run that first, or pass --prebuilt <dir>`
    );
  }
  return prebuilt;
}

/** Where a job's artifacts go when the caller does not name a directory. */
function defaultOutDir(projectRoot: string, request: JobRequest, arch?: PackageArch): string {
  if (request.mode === "source") {
    return resolve(projectRoot, request.format === "deb" ? "out/make/deb-src" : "out/make/srpm");
  }
  if (request.mode === "flathub") {
    return resolve(projectRoot, "out/make/flatpak-builder");
  }
  return artifactDir(resolve(projectRoot, "out/make"), request.format, arch ?? "amd64");
}
