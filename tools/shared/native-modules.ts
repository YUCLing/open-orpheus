import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isPlatformCompatible } from "../scripts/lib/modules/platform.ts";
import { PROJECT_ROOT } from "./paths.ts";

/** A native module package that ships integration tests under `__test__/`. */
export interface NativeModule {
  /** Directory name below `modules/`, e.g. `dbus`. */
  dirName: string;
  /** `package.json` name, e.g. `@open-orpheus/dbus`. */
  packageName: string;
  /** Absolute module directory. */
  path: string;
  /** npm `os` field; undefined means every platform. */
  os: string[] | undefined;
  /** Package scripts, used to detect napi builds. */
  scripts: Record<string, string>;
}

/**
 * Read every module that carries native integration tests.
 *
 * Synchronous on purpose: the Vitest native config calls this while loading,
 * and module discovery is a handful of small package.json reads.
 */
export function readNativeModules(): NativeModule[] {
  const modulesDir = join(PROJECT_ROOT, "modules");
  return readdirSync(modulesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(modulesDir, entry.name, "package.json")) &&
        existsSync(join(modulesDir, entry.name, "__test__"))
    )
    .map((entry) => {
      const modulePath = join(modulesDir, entry.name);
      const pkg = JSON.parse(readFileSync(join(modulePath, "package.json"), "utf-8"));
      return {
        dirName: entry.name,
        packageName: pkg.name as string,
        path: modulePath,
        os: pkg.os as string[] | undefined,
        scripts: (pkg.scripts ?? {}) as Record<string, string>,
      };
    })
    .sort((a, b) => a.dirName.localeCompare(b.dirName));
}

/** Native modules whose `os` field includes the given platform. */
export function nativeModulesForPlatform(platform: string = process.platform): NativeModule[] {
  return readNativeModules().filter((module) => isPlatformCompatible(module.os, platform));
}

/** Vitest `include` globs for the native modules of the current platform. */
export function nativeTestInclude(platform: string = process.platform): string[] {
  return nativeModulesForPlatform(platform).map(
    (module) => `modules/${module.dirName}/__test__/**/*.spec.ts`
  );
}
