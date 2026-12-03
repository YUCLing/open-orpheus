import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NativeModule } from "../../shared/native-modules.ts";

export interface BuildNativeAddonsOptions {
  modules: NativeModule[];
  env?: NodeJS.ProcessEnv;
}

export interface NativeAddonBuild {
  /** Remove the temporary build directory and its backups. */
  cleanup(): void;
  /** Put the original `.node` files back and remove the build directory. */
  restore(): void;
}

/**
 * Build every napi module into a temporary output directory and install the
 * resulting `.node` files into their package directories.
 *
 * The bundle lives in a temp directory so a local run can put the optimized
 * addons back with {@link NativeAddonBuild.restore}, and so a debug/instrumented
 * build never depends on (or clobbers) the release output that `build:modules`
 * produces.
 */
export function buildNativeAddons(options: BuildNativeAddonsOptions): NativeAddonBuild {
  const { modules, env = process.env } = options;
  const workDir = mkdtempSync(join(tmpdir(), "open-orpheus-native-"));
  const originals: Array<{ dir: string; file: string; backup: string }> = [];
  const created: Array<{ dir: string; file: string }> = [];

  const restore = (): void => {
    for (const { dir, file } of created) rmSync(join(dir, file), { force: true });
    for (const { dir, file, backup } of originals) copyFileSync(backup, join(dir, file));
  };

  try {
    for (const module of modules) {
      const backupDir = join(workDir, "backup", module.dirName);
      mkdirSync(backupDir, { recursive: true });
      for (const file of readdirSync(module.path)) {
        if (!file.endsWith(".node")) continue;
        const backup = join(backupDir, file);
        copyFileSync(join(module.path, file), backup);
        originals.push({ dir: module.path, file, backup });
      }

      const outputDir = join(workDir, "build", module.dirName);
      mkdirSync(outputDir, { recursive: true });
      // pnpm resolves the workspace's napi CLI and handles Windows `.cmd`
      // shims, which spawning `node_modules/.bin/napi` directly does not.
      const result = spawnSync(
        "pnpm",
        // No --profile: napi maps a profile name to `target/<triple>/<name>`,
        // but Cargo's `dev` profile directory is `debug`. The default (debug)
        // is what native tests and coverage need.
        ["exec", "napi", "build", "--platform", "--output-dir", outputDir],
        {
          cwd: module.path,
          env,
          stdio: "inherit",
          shell: process.platform === "win32",
        }
      );
      if (result.status !== 0) {
        throw new Error(`napi build failed for ${module.dirName} (exit ${result.status})`);
      }

      const built = readdirSync(outputDir).filter((file) => file.endsWith(".node"));
      if (built.length === 0) {
        throw new Error(`napi build produced no .node file for ${module.dirName}`);
      }
      for (const file of built) {
        copyFileSync(join(outputDir, file), join(module.path, file));
        if (!originals.some((entry) => entry.dir === module.path && entry.file === file)) {
          created.push({ dir: module.path, file });
        }
      }
    }
  } catch (error) {
    restore();
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }

  return {
    cleanup() {
      rmSync(workDir, { recursive: true, force: true });
    },
    restore() {
      restore();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
