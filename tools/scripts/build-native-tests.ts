import { nativeModulesForPlatform } from "../shared/native-modules.ts";
import { buildNativeAddons } from "./lib/native-addons.ts";

/**
 * Build the native modules for the current platform in the `dev` profile.
 *
 * The addons are installed into their package directories so the Vitest native
 * project can load them; `build:modules` restores the optimized release build.
 */
const modules = nativeModulesForPlatform();
if (modules.length === 0) {
  console.log("No native modules for this platform; nothing to build.");
  process.exit(0);
}

console.log(`Building native addons (dev profile): ${modules.map((m) => m.dirName).join(", ")}`);
const build = buildNativeAddons({ modules });
// Keep the addons in place for `pnpm test:native`, only drop the backups.
build.cleanup();
