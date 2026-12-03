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
const coveragePreload = new URL("./tools/scripts/lib/native-coverage-preload.mts", import.meta.url)
  .href;

export default defineConfig({
  test: {
    include: nativeTestInclude(),
    environment: "node",
    pool: "forks",
    // Exit normally on SIGTERM so instrumented addons can flush their LLVM
    // coverage counters; see the preload file.
    execArgv: ["--import", coveragePreload],
    isolate: true,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
