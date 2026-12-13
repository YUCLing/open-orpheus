import type { Step } from "../render/step.ts";
import type { ToolAxis, ToolContext, ToolSource } from "./source.ts";

/**
 * The packages a distribution has to provide for each tool.
 *
 * Only names that distribution actually ships are listed: Debian has no `pnpm`
 * and Fedora no `wasm-bindgen`, so those remain the builder's to supply and the
 * `require-tool` step reports them.
 */
const SYSTEM_DEPENDS: Record<"deb" | "rpm", Record<ToolAxis, string[]>> = {
  deb: {
    node: ["nodejs"],
    rust: ["cargo", "rustc"],
    wasm: ["wasm-bindgen", "binaryen"],
    pnpm: [],
  },
  rpm: {
    node: ["nodejs"],
    rust: ["cargo", "rust"],
    wasm: ["binaryen"],
    pnpm: ["pnpm"],
  },
};

/** Trust the build host: the distribution provides the tools, nothing is pinned. */
export const systemTool: ToolSource = {
  name: "system",
  buildDepends: (format: "deb" | "rpm", axis: ToolAxis) => SYSTEM_DEPENDS[format][axis],
  install: (_context: ToolContext, axis: ToolAxis): Step[] => {
    switch (axis) {
      case "node":
        return [{ op: "require-tool", command: "node" }];
      case "rust":
        return [
          { op: "require-tool", command: "cargo" },
          { op: "require-tool", command: "rustc" },
        ];
      case "wasm":
        return [
          { op: "require-tool", command: "wasm-bindgen" },
          { op: "require-tool", command: "wasm-opt" },
        ];
      case "pnpm":
        return [{ op: "require-tool", command: "pnpm" }];
    }
  },
};
