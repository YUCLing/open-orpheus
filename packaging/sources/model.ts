import type { PackageArch } from "../core/arch.ts";
import { toLinuxArch, toNodeArch } from "../core/arch.ts";
import type { ToolAxis } from "../tools/types.ts";

/** What a source archive is: a loose file, an archive to unpack, or a git tree. */
export type SourceKind = "file" | "archive" | "git";

export type SourceDigest =
  | { algorithm: "sha256"; value: string }
  | { algorithm: "sha512"; value: string };

export interface PlannedSource {
  id: string;
  kind: SourceKind;
  origins: string[];
  /** Which toolchain plan axis this archive belongs to, when it is one. */
  tool?: ToolAxis;
  url?: string;
  /**
   * Byte-identical copies of `url` on another host, fetched only when `url`
   * cannot be reached. Manifests record `url`, never a mirror.
   */
  mirrors?: readonly string[];
  commit?: string;
  filename?: string;
  dest?: string;
  archiveType?: string;
  stripComponents?: number;
  onlyArches?: PackageArch[];
  skipArches?: PackageArch[];
  declaredDigests: SourceDigest[];
  localPath?: string;
}

export interface LockedSource extends PlannedSource {
  sha256?: string;
  sha512?: string;
  size?: number;
  cachePath?: string;
  local?: boolean;
}

export type ToolFile = keyof ToolchainFiles;

export interface ToolchainFiles {
  node: string;
  rust: string;
  wasm: string;
  binaryen: string;
  pnpmWrapper: string;
  pnpmNative: string;
  rustStd: string;
}

/** The pinned tool versions every archive name is derived from. */
export interface Pins {
  node: string;
  rust: string;
  wasmBindgen: string;
  binaryen: string;
  pnpm: string;
}

/** Everything that differs per architecture: target triples and archive names. */
export interface ArchTarget {
  arch: PackageArch;
  nodeArch: "x64" | "arm64";
  rustTriple: string;
  wasmTriple: string;
  /** Binaryen's Linux asset suffix, e.g. `x86_64` or `aarch64`. */
  binaryenArch: "x86_64" | "aarch64";
  /** The npm package carrying pnpm's native binary, e.g. `@pnpm/exe.linux-x64`. */
  pnpmPackage: string;
  files: ToolchainFiles;
}

/**
 * The target triples and pin-derived archive names for one architecture.
 *
 * The resolver (`generate.ts`) builds URLs from this and the build (`render/`)
 * unpacks the names it produced, so neither side re-spells a triple.
 */
export function archTarget(pins: Pins, arch: PackageArch): ArchTarget {
  const nodeArch = toNodeArch(arch);
  const rustTriple = arch === "amd64" ? "x86_64-unknown-linux-gnu" : "aarch64-unknown-linux-gnu";
  const wasmTriple = arch === "amd64" ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-musl";
  const binaryenArch = arch === "amd64" ? "x86_64" : "aarch64";
  return {
    arch,
    nodeArch,
    rustTriple,
    wasmTriple,
    binaryenArch,
    pnpmPackage: arch === "amd64" ? "@pnpm/exe.linux-x64" : "@pnpm/exe.linux-arm64",
    files: {
      node: `node-v${pins.node}-linux-${nodeArch}.tar.xz`,
      rust: `rust-${pins.rust}-${rustTriple}.tar.xz`,
      wasm: `wasm-bindgen-${pins.wasmBindgen}-${wasmTriple}.tar.gz`,
      binaryen: `binaryen-version_${pins.binaryen}-${binaryenArch}-linux.tar.gz`,
      pnpmWrapper: `pnpm-${pins.pnpm}.tgz`,
      pnpmNative: `pnpm-exe-${toLinuxArch(arch)}.tgz`,
      rustStd: `rust-std-${pins.rust}-wasm32-unknown-unknown.tar.xz`,
    },
  };
}

/** The archive names a build unpacks, for one architecture. */
export function toolchainFiles(pins: Pins, arch: PackageArch): ToolchainFiles {
  return archTarget(pins, arch).files;
}

/**
 * The environment a build reads its per-architecture archive from.
 *
 * A one-shell build renders this as an `uname -m` table; a Flatpak manifest
 * puts the same names under `build-options.arch`.
 */
export function archEnv(target: ArchTarget): Record<string, string> {
  return {
    PACKAGE_ARCH: target.arch,
    NODE_ARCH: target.nodeArch,
    NODE_FILE: target.files.node,
    RUST_FILE: target.files.rust,
    RUST_STD: target.files.rustStd,
    WASM_FILE: target.files.wasm,
    BINARYEN_FILE: target.files.binaryen,
    PNPM_WRAPPER: target.files.pnpmWrapper,
    PNPM_NATIVE: target.files.pnpmNative,
    PNPM_NATIVE_DIR: target.pnpmPackage,
  };
}
