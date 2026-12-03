import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
  // Invoke the napi CLI through Node instead of a pnpm/shell shim: on Windows
  // a shell would split an output directory containing spaces into separate
  // arguments. The resolved CLI path is passed as one argv element.
  const require = createRequire(import.meta.url);
  const napiPackagePath = require.resolve("@napi-rs/cli/package.json");
  const napiPackage = JSON.parse(readFileSync(napiPackagePath, "utf-8")) as {
    bin?: string | Record<string, string>;
  };
  const napiBin = typeof napiPackage.bin === "string" ? napiPackage.bin : napiPackage.bin?.napi;
  if (!napiBin) throw new Error("cannot locate the napi CLI entry point");
  const napiCli = join(dirname(napiPackagePath), napiBin);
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
      const result = spawnSync(
        process.execPath,
        // No --profile: napi maps a profile name to `target/<triple>/<name>`,
        // but Cargo's `dev` profile directory is `debug`. The default (debug)
        // is what native tests and coverage need.
        [napiCli, "build", "--platform", "--output-dir", outputDir],
        {
          cwd: module.path,
          env,
          stdio: "inherit",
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
