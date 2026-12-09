import type { Step } from "../render/step.ts";
import type { ToolAxis, ToolContext, ToolSource } from "./source.ts";

/** Fetch the pinned toolchain from upstream; the build needs the network. */
export const networkTool: ToolSource = {
  name: "network",
  buildDepends: (format: "deb" | "rpm") =>
    format === "deb" ? ["curl", "git", "tar"] : ["git", "curl"],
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
        ];
      case "pnpm":
        return [
          { op: "run", argv: ["corepack", "enable", "pnpm"] },
          { op: "run", argv: ["corepack", "install"] },
        ];
    }
  },
};
