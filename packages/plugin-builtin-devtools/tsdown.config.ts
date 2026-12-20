import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { defineConfig, type TsdownPlugin } from "tsdown";

const require = createRequire(import.meta.url);
const devtoolsPackageDir = dirname(require.resolve("react-devtools-core/package.json"));
const BACKEND_SOURCE_ID = "virtual:react-devtools-backend-source";

/**
 * Embed the vendored backend source in the early preload, and copy the
 * standalone frontend (with its chunks and worker) into `dist/assets`.
 */
function reactDevtoolsAssets(): TsdownPlugin {
  return {
    name: "open-orpheus-react-devtools-assets",
    resolveId(source) {
      return source === BACKEND_SOURCE_ID ? `\0${BACKEND_SOURCE_ID}` : null;
    },
    load(id) {
      if (id !== `\0${BACKEND_SOURCE_ID}`) return null;
      const source = readFileSync(join(devtoolsPackageDir, "dist", "backend.js"), "utf8");
      return `export default ${JSON.stringify(source)};`;
    },
  };
}

/** Copy everything the standalone frontend loads at runtime into `dist/assets`. */
function copyVendoredFrontend() {
  const assetsDir = "dist/assets/react-devtools";
  const distDir = join(assetsDir, "dist");
  mkdirSync(distDir, { recursive: true });

  // The vendored frontend is CommonJS. Without a nearer package.json, Node
  // would inherit this package's `"type": "module"` and treat its `.js`
  // files as ESM when the preload requires them.
  writeFileSync(
    join(assetsDir, "package.json"),
    `${JSON.stringify({ type: "commonjs" }, null, 2)}\n`
  );

  // The wrapper `require("./dist/standalone")` keeps this layout.
  cpSync(join(devtoolsPackageDir, "standalone.js"), join(assetsDir, "standalone.js"));

  const sourceDist = join(devtoolsPackageDir, "dist");
  for (const file of readdirSync(sourceDist)) {
    if (file.endsWith(".js")) cpSync(join(sourceDist, file), join(distDir, file));
  }
}

export default defineConfig([
  {
    outDir: "dist",
    format: {
      esm: {
        entry: {
          "main/index": "src/index.ts",
          "assets/configuration/index": "src/configuration.ts",
        },
      },
    },
    fixedExtension: true,
    platform: "node",
    dts: false,
    clean: true,
    copy: ["metadata.json", { from: "src/frontend/index.html", to: "dist/frontend" }],
    plugins: [reactDevtoolsAssets()],
    deps: {
      neverBundle: ["electron"],
    },
    onSuccess() {
      copyVendoredFrontend();
    },
  },
  // The early preload runs in Electron's sandboxed preload context, where only
  // `electron` may be required. Build it as its own self-contained bundle so no
  // shared chunk can be emitted.
  {
    outDir: "dist",
    format: {
      cjs: {
        entry: {
          "early/preload": "src/early-preload.ts",
        },
        outputOptions: {
          codeSplitting: false,
        },
      },
    },
    fixedExtension: true,
    platform: "node",
    dts: false,
    clean: false,
    plugins: [reactDevtoolsAssets()],
    deps: {
      neverBundle: ["electron"],
    },
  },
  {
    outDir: "dist",
    format: {
      cjs: {
        entry: {
          "frontend/preload": "src/frontend-preload.ts",
        },
        outputOptions: {
          codeSplitting: false,
        },
      },
    },
    fixedExtension: true,
    platform: "node",
    dts: false,
    clean: false,
    deps: {
      neverBundle: ["electron"],
    },
  },
]);
