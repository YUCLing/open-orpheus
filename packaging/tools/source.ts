import type { Job } from "../model.ts";
import type { ToolAxis, ToolSourceName } from "./types.ts";
import type { Step } from "../render/step.ts";

export type { ToolAxis, ToolOverrides, ToolSourceName } from "./types.ts";

export interface ToolContext {
  job: Job;
  /** True when one shell runs the whole sequence, so exports carry over. */
  inlineEnv: boolean;
}

/**
 * One way of providing a tool.
 *
 * Everything the packaging subsystem needs to know about a source lives on the
 * object: the steps that make the tool usable, the directories it adds to
 * `PATH`, the distro packages it needs, and whether it can install offline.
 * Renderers iterate the plan instead of switching on a mode.
 */
export interface ToolSource {
  readonly name: ToolSourceName;
  install(context: ToolContext, axis: ToolAxis): Step[];
  /** Directories this source contributes to `PATH`, relative to the build tree. */
  path?(axis: ToolAxis): string[];
  /** Names a distro package must declare to build with this source. */
  buildDepends?(format: "deb" | "rpm", axis: ToolAxis): string[];
}
