import { execFile as execFileCb } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { sha256 } from "../core/hash.ts";
import { publishCache } from "./cache.ts";
import { linkTree } from "./link.ts";

const execFile = promisify(execFileCb);

/** Names the lockfile a cached vendor tree was filled from. */
const STAMP = ".lockfile.sha256";

/**
 * Vendor every crate `Cargo.lock` pins — including git dependencies, which a
 * registry mirror cannot provide — and append the resulting source replacement
 * to the package's `.cargo/config.toml`, so the offline build needs no network.
 *
 * `cargo` writes into its own home, which must stay inside the workspace: a
 * sandboxed build cannot write the user's `~/.cargo`. The vendored tree is large
 * (~450 MB) and only changes with `Cargo.lock`, so it is cached by lockfile
 * digest: an update lands in a new directory instead of replacing one a
 * concurrent build is reading, and a failed run never looks complete.
 */
export async function vendorCargo(
  projectRoot: string,
  sourceDir: string,
  cacheDir: string
): Promise<void> {
  const lock = sha256(await readFile(join(projectRoot, "Cargo.lock")));
  const cached = join(cacheDir, "cargo-vendor", lock);
  const config = await readFile(join(cached, "config.txt"), "utf-8").catch(() => undefined);
  if (config === undefined) {
    const cargoHome = join(cacheDir, "cargo-home");
    const temporary = join(cacheDir, "tmp", `cargo-vendor-${lock}-${process.pid}`);
    await rm(temporary, { recursive: true, force: true });
    await mkdir(temporary, { recursive: true });
    await mkdir(cargoHome, { recursive: true });
    const result = await execFile("cargo", ["vendor", "--locked", "--versioned-dirs", temporary], {
      cwd: projectRoot,
      env: { ...process.env, CARGO_HOME: cargoHome },
      maxBuffer: 64 * 1024 * 1024,
    });
    await writeFile(join(temporary, "config.txt"), result.stdout, "utf-8");
    await writeFile(join(temporary, STAMP), `${lock}\n`);
    await publishCache(temporary, cached);
  }

  const destination = join(sourceDir, "vendor/cargo");
  await mkdir(destination, { recursive: true });
  await linkTree(cached, destination, ["config.txt", STAMP]);
  await stripVendorChecksums(destination);

  // Read the config after publishing: a concurrent run may have won the race.
  const printed = await readFile(join(cached, "config.txt"), "utf-8");
  const replacement = printed.replace(/directory\s*=\s*"[^"]*"/, 'directory = "vendor/cargo"');
  const target = join(sourceDir, ".cargo/config.toml");
  const existing = await readFile(target, "utf-8").catch(() => "");
  await writeFile(target, `${existing}\n${replacement}`);
}

/**
 * Drop the per-file checksums from a vendored crate tree.
 *
 * Some build scripts edit their own source directory — `freetype-sys` runs
 * libpng's autotools helpers, which rewrite `config.sub` — and cargo then
 * refuses to use the edited directory. The archives are integrity-checked when
 * they are downloaded, so the per-file map only gets in the way; Debian's Rust
 * packaging strips it for the same reason.
 */
export async function stripVendorChecksums(vendorDir: string): Promise<void> {
  for (const entry of await readdir(vendorDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(vendorDir, entry.name, ".cargo-checksum.json");
    const text = await readFile(file, "utf-8").catch(() => undefined);
    if (text === undefined) continue;
    const parsed = JSON.parse(text) as { package?: string };
    const stripped: { files: Record<string, never>; package?: string } = { files: {} };
    // Like `flatpak-cargo-generator`, keep the crate hash and drop only the
    // per-file map; `cargo vendor` trees carry no package hash at all.
    if (typeof parsed.package === "string") stripped.package = parsed.package;
    // A new inode, because the tree is hardlinked to the shared cache.
    const temporary = `${file}.tmp`;
    await writeFile(temporary, JSON.stringify(stripped));
    await rename(temporary, file);
  }
}
