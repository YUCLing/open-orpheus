import type { Mount } from "@shared/bridge/hub";
import type { PluginManagerContract } from "@shared/contracts/plugin-manager-api";

const mounts = new Set<Mount<PluginManagerContract>>();

/** Track a plugin-manager window so catalog changes can be pushed to it. */
export function trackPluginManagerWindow(mount: Mount<PluginManagerContract>): void {
  mounts.add(mount);
}

export function untrackPluginManagerWindow(mount: Mount<PluginManagerContract>): void {
  mounts.delete(mount);
}

/** Notify every open plugin-manager window that the catalog changed. */
export function notifyPluginManagerChanged(): void {
  for (const mount of mounts) mount.emit.changed();
}
