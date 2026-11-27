/**
 * Lazily creates a window hub and its main-world surface on first use.
 *
 * Preload realms may publish main-world APIs without paying for a bridge (or
 * exposing `__ooBridge`) unless a plugin actually mounts one.
 */

import { createHub, type HubImpl } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import type { PluginMainWorldHost } from "@shared/plugin/realms/preload/index";

import { IpcRendererBridge } from "./ipc-renderer-bridge";
import { MainWorldBridge } from "./main-world-bridge";

export interface LazyMainWorldHost extends PluginMainWorldHost {
  dispose(): void;
}

export function createLazyMainWorldHost(): LazyMainWorldHost {
  let hub: HubImpl<Realm> | null = null;

  const ensureHub = (): HubImpl<Realm> => {
    if (hub) return hub;

    const created = createHub<Realm>();
    const main = created.attach(new IpcRendererBridge());
    const world = created.attach(new MainWorldBridge());
    created.bridge(world, main, { routes: { "**": "$1" } });
    hub = created;
    return created;
  };

  return {
    mount(route, impl) {
      return ensureHub().mount(route, impl as never);
    },
    dispose() {
      hub?.dispose();
      hub = null;
    },
  };
}
