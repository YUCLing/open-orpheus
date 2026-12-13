import type { Layout } from "./config.ts";
import type { Job } from "./model.ts";
import type { ToolSource } from "./tools/source.ts";
import type { ToolAxis, ToolOverrides, ToolSourceName } from "./tools/types.ts";
import { noneTool } from "./tools/none.ts";
import { networkTool } from "./tools/network.ts";
import { systemTool } from "./tools/system.ts";
import { vendorTool } from "./tools/vendor.ts";

export type { ToolAxis, ToolOverrides, ToolSource, ToolSourceName };

/** Where each tool comes from. */
export interface ToolchainPlan {
  node: ToolSource;
  rust: ToolSource;
  wasm: ToolSource;
  pnpm: ToolSource;
}

const SOURCES: Record<ToolSourceName, ToolSource> = {
  vendor: vendorTool,
  network: networkTool,
  system: systemTool,
  none: noneTool,
};

/** A preset is one source applied to all four tools. */
function uniform(source: ToolSource): ToolchainPlan {
  return { node: source, rust: source, wasm: source, pnpm: source };
}

/** Resolve the per-tool overrides into sources. */
export function overrideSources(overrides: ToolOverrides | undefined): Partial<ToolchainPlan> {
  const resolved: Partial<ToolchainPlan> = {};
  for (const [axis, name] of Object.entries(overrides ?? {})) {
    resolved[axis as ToolAxis] = SOURCES[name as ToolSourceName];
  }
  return resolved;
}

export type Phase =
  | { kind: "prebuilt" }
  | { kind: "toolchain"; plan: ToolchainPlan }
  /** Point Cargo at the crates a Flathub module ships. */
  | { kind: "cargo"; config: string }
  | { kind: "pnpm"; offline: boolean; store: string }
  | { kind: "modules" }
  | { kind: "package" }
  | { kind: "scaffold"; layout: Layout };

/**
 * Where an offline build reads its dependencies from.
 *
 * A source package carries its store beside the vendor tree; a Flathub module
 * gets one from `flatpak-node-generator`, which writes to its own directory.
 */
const STORE = { source: "vendor/pnpm-store", flathub: "flatpak-node/pnpm-store" } as const;

/**
 * Reject a toolchain the manifest cannot express.
 *
 * flatpak-builder starts one shell per build command, so the exports and
 * `source` calls a network install needs would not survive into the next
 * command — and a Flathub build is offline, with every archive listed up front.
 */
function assertManifestToolchain(plan: ToolchainPlan): void {
  const rejected = (["node", "rust", "wasm", "pnpm"] as ToolAxis[]).filter(
    (axis) => plan[axis].name === "network"
  );
  if (rejected.length > 0) {
    const flags = rejected.map((axis) => `--${axis}=vendor|system`).join(" ");
    throw new Error(
      `flathub mode has no network toolchain for ${rejected.join(", ")}: ` +
        `a manifest's commands run in separate shells and its build is offline; use ${flags}`
    );
  }
}

/** Whether any tool comes from the pinned archives rather than the network or host. */
export function usesVendoredTools(plan: ToolchainPlan): boolean {
  return (["node", "rust", "wasm", "pnpm"] as ToolAxis[]).some(
    (axis) => plan[axis].name === "vendor"
  );
}

/**
 * Whether a source package has to carry the vendor tree.
 *
 * The per-tool overrides decide this, not the `--toolchain` preset: a
 * `--toolchain system --rust vendor` job unpacks a Rust archive and therefore
 * has to ship one.
 */
export function vendorsSource(job: Job): boolean {
  if (job.mode !== "source") return false;
  const plan = toolchainPlan(job);
  return plan !== undefined && usesVendoredTools(plan);
}

/** The toolchain plan a job resolves to. */
export function toolchainPlan(job: Job): ToolchainPlan | undefined {
  const phase = planFor(job).find((candidate) => candidate.kind === "toolchain");
  return phase?.kind === "toolchain" ? phase.plan : undefined;
}

/** Compose the build phases for a resolved job. */
export function planFor(job: Job): Phase[] {
  if (job.mode === "release") return [{ kind: "prebuilt" }];

  const flathub = job.mode === "flathub";
  // Flathub is the one mix: the SDK supplies Node, and the manifest carries the
  // pinned Rust, pnpm, wasm-bindgen and Binaryen archives. The Node SDK
  // extension cannot stand in for the wasm toolchain, whose two binaries the
  // audio-effect module invokes by name.
  const base: ToolchainPlan = flathub
    ? { ...uniform(vendorTool), node: systemTool }
    : uniform(SOURCES[job.toolchain ?? "vendor"]);
  const plan: ToolchainPlan = { ...base, ...overrideSources(job.tools) };
  if (flathub) assertManifestToolchain(plan);

  const phases: Phase[] = [{ kind: "toolchain", plan }];
  // Cargo in a Flathub build resolves crates from the generated vendor tree;
  // the project's own `.cargo/config.toml` only carries link flags.
  if (flathub) phases.push({ kind: "cargo", config: "cargo/config" });
  phases.push(
    // The lockfile policy check only matters for a vendored store.
    {
      kind: "pnpm",
      offline: plan.pnpm.name === "vendor",
      store: flathub ? STORE.flathub : STORE.source,
    },
    { kind: "modules" },
    { kind: "package" },
    { kind: "scaffold", layout: flathub ? "flatpak" : "fhs" }
  );
  return phases;
}
