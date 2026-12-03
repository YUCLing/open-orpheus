import { defineConfig } from "vitest/config";

import { nativeTestInclude } from "./tools/shared/native-modules.ts";

/**
 * Native module integration tests.
 *
 * The specs live in each module (`modules/<name>/__test__/`) and load the
 * compiled `.node` addon, so they are deliberately separate from the default
 * Vitest run: `pnpm build:native-tests` produces the addons first.
 *
 * N-API addons must not be loaded in worker threads, hence the forks pool.
 */
export default defineConfig({
  test: {
    include: nativeTestInclude(),
    environment: "node",
    pool: "forks",
    isolate: true,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
