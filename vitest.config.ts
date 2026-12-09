import { configDefaults, defineConfig } from "vitest/config";

import RegistryPlugin from "./tools/forge/plugins/RegistryPlugin.js";
import RealmRuntimePlugin from "./tools/forge/plugins/RealmRuntimePlugin.js";
import { createAliases } from "./tools/shared/tsconfig.js";

export default defineConfig({
  plugins: [RegistryPlugin(), RealmRuntimePlugin()],
  resolve: {
    alias: createAliases(),
  },
  test: {
    // Keep unit tests from importing the real Electron package, which may
    // download a binary as a module side effect.
    setupFiles: ["__test__/helpers/setup.ts", "__test__/helpers/electron.ts"],
    // `out/` holds builds and kept packaging workdirs, which contain a full copy
    // of this repo: without it the same spec file runs once per kept workdir.
    exclude: [...configDefaults.exclude, "modules/*", "__test__/e2e/*", "out/**"],
    coverage: {
      include: ["src/**/*.ts", "packaging/**/*.ts"],
      exclude: [
        "src/{preload,worklets}/**/*.ts",
        // Type-only declarations
        "src/shared/types/**/*.ts",
        // Generated plugin artifacts
        "packages/plugin-api/dist/**",
        // Constants
        "packaging/config.ts",
        "tools/config/toolchain.ts",
        "src/constants.ts",
      ],
    },
  },
});
