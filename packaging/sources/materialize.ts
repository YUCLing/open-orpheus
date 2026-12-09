import { execFile as execFileCb } from "node:child_process";
import { chmod, cp, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import type { PackageArch } from "../core/arch.ts";
import { isInside } from "../core/fs.ts";
import type { LockedSource } from "./model.ts";

const execFile = promisify(execFileCb);
const TAR_TYPES = new Set(["tar", "tar-gzip", "tar-xz", "tar-bzip2", "tar-zst"]);

export interface MaterializeOptions {
  cacheDir: string;
  vendorDir: string;
  arches: PackageArch[];
}

interface MaterializedEntry {
  id: string;
  kind: LockedSource["kind"];
  origins: string[];
  dest?: string;
  filename?: string;
  sha256?: string;
  size?: number;
}

function archiveType(source: LockedSource): string {
  if (source.archiveType !== undefined) return source.archiveType;
  const name = (source.filename ?? source.cachePath ?? "").toLowerCase();
  if (name.endsWith(".tar.gz") || name.endsWith(".tgz") || name.endsWith(".crate"))
    return "tar-gzip";
  if (name.endsWith(".tar.xz") || name.endsWith(".txz")) return "tar-xz";
  if (name.endsWith(".tar.bz2") || name.endsWith(".tbz2")) return "tar-bzip2";
  if (name.endsWith(".tar.zst")) return "tar-zst";
  if (name.endsWith(".tar")) return "tar";
  return "unknown";
}

function entry(source: LockedSource): MaterializedEntry {
  return {
    id: source.id,
    kind: source.kind,
    origins: source.origins,
    dest: source.dest,
    filename: source.filename,
    sha256: source.sha256,
    size: source.size,
  };
}

async function extract(source: LockedSource, cacheDir: string, destination: string) {
  const type = archiveType(source);
  if (!TAR_TYPES.has(type)) {
    throw new Error(`${source.origins.join(", ")}: archive type '${type}' is not supported`);
  }
  if (source.cachePath === undefined)
    throw new Error(`${source.origins.join(", ")}: no cache path`);
  const archive = join(cacheDir, source.cachePath);
  await mkdir(destination, { recursive: true });
  await execFile("tar", [
    "-xf",
    archive,
    "-C",
    destination,
    "--strip-components",
    String(source.stripComponents ?? 1),
    "--no-same-owner",
  ]);
}

function target(vendorDir: string, source: LockedSource): string {
  if (source.filename === undefined)
    throw new Error(`${source.origins.join(", ")}: missing filename`);
  const path = join(vendorDir, source.dest ?? "", source.filename);
  if (!isInside(vendorDir, path)) {
    throw new Error(`${source.origins.join(", ")}: dest escapes the vendor tree`);
  }
  return path;
}

async function copy(source: LockedSource, cacheDir: string, destination: string) {
  if (source.cachePath === undefined)
    throw new Error(`${source.origins.join(", ")}: no cache path`);
  const from = join(cacheDir, source.cachePath);
  await mkdir(dirname(destination), { recursive: true });
  await cp(from, destination);
  await chmod(destination, (await stat(from)).mode & 0o777);
}

/** Write the vendor tree the source packages carry, from the locked sources. */
export async function materialize(
  sources: LockedSource[],
  options: MaterializeOptions
): Promise<void> {
  const vendorDir = resolve(options.vendorDir);
  if (vendorDir === resolve("/") || vendorDir === process.cwd()) {
    throw new Error(`refusing to replace unsafe vendor directory: ${vendorDir}`);
  }
  const parent = dirname(vendorDir);
  const temporary = join(parent, `.vendor-${basename(vendorDir)}-${process.pid}`);
  await mkdir(parent, { recursive: true });
  await rm(temporary, { recursive: true, force: true });
  await mkdir(temporary, { recursive: true });

  const entries: MaterializedEntry[] = [];
  try {
    for (const source of sources) {
      if (source.onlyArches && !options.arches.some((arch) => source.onlyArches!.includes(arch)))
        continue;
      if (source.skipArches && options.arches.every((arch) => source.skipArches!.includes(arch)))
        continue;
      if (source.kind === "file") {
        await copy(source, options.cacheDir, target(temporary, source));
      } else {
        await extract(source, options.cacheDir, join(temporary, source.dest ?? ""));
      }
      entries.push(entry(source));
    }

    await writeFile(
      join(temporary, ".sources.json"),
      `${JSON.stringify({ schemaVersion: 1, arches: options.arches, entries }, null, 2)}\n`
    );

    await rm(vendorDir, { recursive: true, force: true });
    await rename(temporary, vendorDir);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}
