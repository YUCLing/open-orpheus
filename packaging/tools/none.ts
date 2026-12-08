import type { Step } from "../render/step.ts";
import type { ToolAxis, ToolContext, ToolSource } from "./source.ts";

/** The build does not manage this tool at all. */
export const noneTool: ToolSource = {
  name: "none",
  install: (_context: ToolContext, _axis: ToolAxis): Step[] => [],
};
