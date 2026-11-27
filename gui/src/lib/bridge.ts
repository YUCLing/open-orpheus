/**
 * Typed bridge consumer for the renderer main world.
 *
 * The preload exposes one stable `window.__ooBridge` surface per document;
 * contracts are routes on it, so no per-contract window keys exist and a
 * plugin can be disabled and enabled without rebinding anything.
 */

import { windowClient } from "@shared/bridge/client";

export function getBridge<T>(name: string): T {
  return windowClient().connect<T>(name) as unknown as T;
}
