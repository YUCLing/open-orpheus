/**
 * Optimize a wasm-bindgen output with Binaryen's wasm-opt.
 *
 * The step is optional so a contributor without Binaryen can still build the
 * module, at the cost of a larger bundle. `WASM_OPT_PATH` points at a binary
 * that CI installed outside `PATH`; when it is set, a missing binary is an
 * error rather than a skip.
 */

import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";

const [file, ...rest] = process.argv.slice(2);
if (file === undefined || rest.length > 0) {
  console.error("usage: optimize-wasm.ts <file.wasm>");
  process.exit(2);
}

if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
  console.error(`optimize-wasm: ${file} does not exist`);
  process.exit(1);
}

const configured = process.env.WASM_OPT_PATH;
const result = spawnSync(configured ?? "wasm-opt", ["-Oz", file, "-o", file], {
  stdio: "inherit",
});

if (result.error !== undefined) {
  if ((result.error as NodeJS.ErrnoException).code === "ENOENT") {
    if (configured !== undefined) {
      console.error(`optimize-wasm: WASM_OPT_PATH (${configured}) does not exist`);
      process.exit(1);
    }
    console.warn(
      `warning: wasm-opt is not on PATH; leaving ${file} unoptimized. ` +
        "Install Binaryen (see CONTRIBUTING) to shrink it."
    );
    process.exit(0);
  }
  console.error(`optimize-wasm: cannot run wasm-opt: ${result.error.message}`);
  process.exit(1);
}

if (result.signal !== null) {
  console.error(`optimize-wasm: wasm-opt was terminated by ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
