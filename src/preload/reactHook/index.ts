import { contextBridge } from "electron";

import { isOrpheusPageUrl } from "@shared/reactHook";

import { installReactHookRuntimeInMainWorld } from "./runtime";

export { installReactHookRuntimeInMainWorld } from "./runtime";

/**
 * Install the React hook framework in this document's main world.
 *
 * Must run synchronously in the preload body before page scripts execute.
 * Child frames and pages outside `orpheus://orpheus` are ignored.
 */
export function installReactHookRuntime(): void {
  if (window.top !== window || !isOrpheusPageUrl(location.href)) return;
  try {
    const error = contextBridge.executeInMainWorld({
      func: installReactHookRuntimeInMainWorld,
      args: [],
    }) as unknown;
    if (typeof error === "string" && error.length > 0) {
      LOGGER.warn({ error }, "React hook runtime failed in the main world");
    }
  } catch (error) {
    LOGGER.warn({ err: error }, "Failed to install the React hook runtime");
  }
}
