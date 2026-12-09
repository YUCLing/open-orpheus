/** The four tools a build needs, regardless of how many archives each takes. */
export type ToolAxis = "node" | "rust" | "wasm" | "pnpm";

/** How a tool is obtained. */
export type ToolSourceName = "vendor" | "network" | "system" | "none";

/** Which source each tool takes; the CLI's `--node`/`--rust`/… flags. */
export type ToolOverrides = Partial<Record<ToolAxis, ToolSourceName>>;
