/**
 * Host side of plugin main-world publishing.
 *
 * `mount` lazily creates the window hub/surface. `expose` assigns a real
 * `window[name]` by proxying the value through `contextBridge.executeInMainWorld`,
 * so re-enabling overwrites the property instead of rebinding a contextBridge
 * key.
 */

import { contextBridge } from "electron";

import { createHub, type HubImpl } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import type { PluginMainWorldHost } from "@shared/plugin/realms/preload/index";

import { MainWorldBridge } from "./main-world-bridge";

const EXISTS_MESSAGE = "Cannot bind an API on top of an existing property on the window object";

export interface MainWorldHost extends PluginMainWorldHost {
  dispose(): void;
}

export function createMainWorldHost(hub?: HubImpl<Realm>): MainWorldHost {
  let currentHub: HubImpl<Realm> | null = hub ?? null;
  const ownsHub = hub === undefined;
  const live = new Map<string, symbol>();

  const ensureHub = (): HubImpl<Realm> => {
    if (currentHub) return currentHub;

    // A lazily-created host serves this preload's mounts only. Windows that
    // need main-process routes pass their existing hub (with its IPC port);
    // the main player has no such port, so linking one would silently drop
    // requests instead of returning NoRoute.
    const created = createHub<Realm>();
    created.attach(new MainWorldBridge());
    currentHub = created;
    return created;
  };

  return {
    mount(route, impl) {
      return ensureHub().mount(route, impl as never);
    },

    expose(name, api) {
      if (live.has(name)) throw new Error(EXISTS_MESSAGE);

      // Mirror Electron's `global.Has(key)` check before proxying the API, so
      // "cannot bind over an existing property" wins over value errors.
      const exists = contextBridge.executeInMainWorld({
        func: (key: string) => key in (window as unknown as Record<string, unknown>),
        args: [name],
      });
      if (exists) throw new Error(EXISTS_MESSAGE);

      const token = Symbol(name);
      live.set(name, token);
      try {
        contextBridge.executeInMainWorld({
          func: (key: string, value: unknown) => {
            (window as unknown as Record<string, unknown>)[key] = value;
          },
          args: [name, api],
        });
      } catch (error) {
        live.delete(name);
        throw error;
      }

      return {
        dispose: () => {
          if (live.get(name) !== token) return;
          const removed = contextBridge.executeInMainWorld({
            func: (key: string) =>
              Reflect.deleteProperty(window as unknown as Record<string, unknown>, key),
            args: [name],
          });
          if (removed === false) {
            // Keep the token: a non-deletable global must stay retryable.
            throw new Error(`Failed to remove main-world export "${name}"`);
          }
          live.delete(name);
        },
      };
    },

    dispose() {
      live.clear();
      if (ownsHub) {
        currentHub?.dispose();
        currentHub = null;
      }
    },
  };
}
