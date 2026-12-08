import { arch as hostArch } from "node:process";

/** The architectures this packager supports for .deb/.rpm/AppImage/Flatpak. */
export type PackageArch = "amd64" | "arm64";

/** Map an Electron/Node arch or package arch to the package spelling. */
export function toPackageArch(arch: string | undefined): PackageArch {
  const value = arch ?? hostArch;
  if (value === "x64" || value === "amd64") return "amd64";
  if (value === "arm64" || value === "aarch64") return "arm64";
  throw new Error(`unsupported packaging architecture: ${value}`);
}

/** The Node/Electron arch for a package arch. */
export function toNodeArch(arch: PackageArch): "x64" | "arm64" {
  return arch === "amd64" ? "x64" : "arm64";
}

/**
 * The RPM, Flatpak and AppImage spelling of an architecture.
 *
 * All three name Linux architectures the same way, so there is one function and
 * not one per format.
 */
export function toLinuxArch(arch: PackageArch): "x86_64" | "aarch64" {
  return arch === "amd64" ? "x86_64" : "aarch64";
}

/** What `uname -m` prints for this architecture, as a `case` pattern. */
export function unameAlternatives(arch: PackageArch): string {
  return arch === "amd64" ? "x86_64|amd64" : "aarch64|arm64";
}

/**
 * Packaging never cross-builds: the tree it stages is the host's, so a binary
 * package for another architecture cannot be produced here.
 *
 * `arch` is undefined for source and manifest jobs, which belong to no
 * architecture.
 */
export function assertHostArch(arch: PackageArch | undefined): void {
  if (arch === undefined) return;
  const host = toPackageArch(undefined);
  if (arch !== host) {
    throw new Error(
      `cannot build ${arch} on a ${host} host; run this job on a matching architecture`
    );
  }
}
