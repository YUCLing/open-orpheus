import type { Step } from "../render/step.ts";
import type { ToolAxis, ToolContext, ToolSource } from "./source.ts";

const TOOLCHAIN = ".toolchain";
const PREFIX = "$PWD/.toolchain/.npm-prefix";

/**
 * The vendored toolchain: pinned archives travel in the source package, one
 * architecture's worth is unpacked, and the build never touches the network.
 */
export const vendorTool: ToolSource = {
  name: "vendor",
  path: (axis: ToolAxis) => {
    switch (axis) {
      case "node":
        return [`${TOOLCHAIN}/.node/bin`];
      case "rust":
        return [`${TOOLCHAIN}/.rust/bin`];
      case "wasm":
        return [`${TOOLCHAIN}/.bin`, `${TOOLCHAIN}/.binaryen/bin`];
      case "pnpm":
        return [`${TOOLCHAIN}/.npm-prefix/bin`];
    }
  },
  // The xz tools are `xz-utils` on Debian and `xz` on Fedora; an SRPM declaring
  // the Debian name is rejected before it compiles.
  buildDepends: (format: "deb" | "rpm") => [
    "tar",
    format === "deb" ? "xz-utils" : "xz",
    "gzip",
    "bzip2",
    "python3",
  ],
  install: (_context: ToolContext, axis: ToolAxis): Step[] => {
    switch (axis) {
      case "node":
        return [
          {
            op: "untar",
            file: { kind: "tool", tool: "node" },
            into: TOOLCHAIN,
            "no-same-owner": true,
          },
          { op: "remove", path: `${TOOLCHAIN}/.node` },
          {
            op: "move",
            from: { kind: "path", path: `${TOOLCHAIN}/node-v*-linux-*` },
            to: `${TOOLCHAIN}/.node`,
          },
        ];
      case "rust":
        return [
          {
            op: "untar",
            file: { kind: "tool", tool: "rust" },
            into: TOOLCHAIN,
            "no-same-owner": true,
          },
          {
            op: "run",
            argv: [
              // A path ref: the glob has to stay unexpanded by the renderer.
              // `rust-std-*` ships an `install.sh` too, so the version digit keeps
              // the two apart.
              { kind: "path", path: `${TOOLCHAIN}/rust-[0-9]*/install.sh` },
              "--prefix=$PWD/.toolchain/.rust",
              "--without=rust-docs",
              "--disable-ldconfig",
            ],
          },
          {
            op: "untar",
            file: { kind: "tool", tool: "rustStd" },
            into: TOOLCHAIN,
            "no-same-owner": true,
          },
          { op: "mkdir", path: `${TOOLCHAIN}/.rust/lib/rustlib` },
          {
            op: "copy",
            from: {
              kind: "path",
              path: `${TOOLCHAIN}/rust-std-*/rust-std-wasm32-unknown-unknown/lib/rustlib/wasm32-unknown-unknown`,
            },
            to: `${TOOLCHAIN}/.rust/lib/rustlib/`,
          },
        ];
      case "wasm":
        return [
          {
            op: "untar",
            file: { kind: "tool", tool: "wasm" },
            into: TOOLCHAIN,
            "no-same-owner": true,
          },
          {
            op: "move",
            from: { kind: "path", path: `${TOOLCHAIN}/wasm-bindgen-*/wasm-bindgen` },
            to: `${TOOLCHAIN}/`,
          },
          { op: "mkdir", path: `${TOOLCHAIN}/.bin` },
          {
            op: "move",
            from: { kind: "path", path: `${TOOLCHAIN}/wasm-bindgen` },
            to: `${TOOLCHAIN}/.bin/`,
          },
          // Binaryen ships every tool under `binaryen-<version>/`, with the
          // Linux and Windows binaries static and the macOS one linked against
          // `../lib` via `@loader_path`, so the whole directory has to travel.
          {
            op: "untar",
            file: { kind: "tool", tool: "binaryen" },
            into: TOOLCHAIN,
            "no-same-owner": true,
          },
          {
            op: "move",
            from: { kind: "path", path: `${TOOLCHAIN}/binaryen-version_*` },
            to: `${TOOLCHAIN}/.binaryen`,
          },
        ];
      case "pnpm":
        return [
          {
            op: "run",
            argv: [
              "npm",
              "install",
              "-g",
              "--ignore-scripts",
              "--omit=optional",
              "--no-audit",
              "--no-fund",
              "--offline",
              "--no-update-notifier",
              "--prefix",
              PREFIX,
              { kind: "tool", tool: "pnpmWrapper" },
            ],
          },
          { op: "run", argv: ["install", "-d", { kind: "pnpm-native" }] },
          {
            op: "untar",
            file: { kind: "tool", tool: "pnpmNative" },
            into: { kind: "pnpm-native" },
            strip: true,
          },
          { op: "run", argv: ["node", `${PREFIX}/lib/node_modules/pnpm/install.js`] },
        ];
    }
  },
};
