import type { Step } from "../render/step.ts";
import type { ToolAxis, ToolContext, ToolSource } from "./source.ts";

/** Fetch the pinned toolchain from upstream; the build needs the network. */
export const networkTool: ToolSource = {
  name: "network",
  // `binaryen` is the one wasm tool a source package cannot install from
  // upstream at build time: its release archives are per-architecture, and the
  // deb/rpm build runs once per architecture. The distribution supplies it.
  buildDepends: (format: "deb" | "rpm", axis: ToolAxis) => {
    const base = format === "deb" ? ["curl", "git", "tar"] : ["git", "curl"];
    return axis === "wasm" ? [...base, "binaryen"] : base;
  },
  install: ({ job }: ToolContext, axis: ToolAxis): Step[] => {
    switch (axis) {
      case "node":
        return [
          { op: "export", name: "NVM_DIR", value: "$HOME/.nvm" },
          {
            op: "pipe",
            from: [
              "curl",
              "-o-",
              "https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.4/install.sh",
            ],
            to: ["bash"],
          },
          { op: "source", path: "$HOME/.nvm/nvm.sh" },
          // The pin is exact: a second, major-only install would switch to the
          // newest patch of that major and silently build with the wrong Node.
          { op: "run", argv: ["nvm", "install", job.pins.node] },
        ];
      case "rust":
        return [
          { op: "export", name: "CARGO_HOME", value: "$HOME/.cargo" },
          { op: "export", name: "RUSTUP_HOME", value: "$HOME/.rustup" },
          {
            op: "pipe",
            from: ["curl", "--proto", "=https", "--tlsv1.2", "-sSf", "https://sh.rustup.rs"],
            to: ["sh", "-s", "--", "-y", "--default-toolchain", job.pins.rust],
          },
          { op: "source", path: "$HOME/.cargo/env" },
          { op: "run", argv: ["rustup", "target", "add", "wasm32-unknown-unknown"] },
        ];
      case "wasm":
        return [
          { op: "run", argv: ["cargo", "install", `wasm-bindgen-cli@${job.pins.wasmBindgen}`] },
          // Binaryen has no Rust distribution to `cargo install`, and its
          // release archives are per-architecture, so a source package built
          // for two architectures cannot bake one URL in. The distribution's
          // `binaryen` package is already architecture-correct; it is declared
          // as a build dependency, and this step reports it when missing.
          { op: "require-tool", command: "wasm-opt" },
        ];
      case "pnpm":
        return [
          { op: "run", argv: ["corepack", "enable", "pnpm"] },
          { op: "run", argv: ["corepack", "install"] },
        ];
    }
  },
};
