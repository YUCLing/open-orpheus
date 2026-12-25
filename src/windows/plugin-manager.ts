import { contextBridge } from "electron";

import { installPreloadPlugins, type PreloadRealmControl } from "@preload/plugin";
import { createHub } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import { IpcRendererBridge } from "@preload/transports/ipc-renderer-bridge";
import { MainWorldBridge } from "@preload/transports/main-world-bridge";
import { disposeOnPageHide } from "@preload/transports/unload";
import {
  load as pluginManagerRegistry,
  realm as pluginManagerRealm,
} from "virtual:open-orpheus/registry/plugin-manager";
import { LifecycleStateKind } from "@shared/plugin/lifecycle";
import type {
  PluginConfigurationHost,
  PluginManagerHostBridge,
  PluginRealmActivationOutcome,
} from "@shared/contracts/plugin-configuration";
import { toError } from "@shared/util/error";

const hub = createHub<Realm>();
const main = hub.attach(new IpcRendererBridge());
const world = hub.attach(new MainWorldBridge());
hub.bridge(world, main, { routes: { "**": "$1" } });
disposeOnPageHide(hub);

contextBridge.exposeInMainWorld("platform", process.platform);
contextBridge.exposeInMainWorld("versions", process.versions);

let control: PreloadRealmControl | null = null;
let configurationHost: PluginConfigurationHost | null = null;

const hostBridge: PluginManagerHostBridge = {
  setConfigurationHost(host: PluginConfigurationHost): void {
    configurationHost = host;
  },

  async waitForRealm(pluginId: string): Promise<PluginRealmActivationOutcome> {
    if (!control) return { kind: "missing" };
    await control.ready;
    const snapshot = await control.loader.waitForSnapshot(pluginId);
    if (!snapshot) return { kind: "missing" };

    switch (snapshot.state.kind) {
      case LifecycleStateKind.Running:
        return { kind: "running" };
      case LifecycleStateKind.Failed:
      case LifecycleStateKind.Hung:
      case LifecycleStateKind.Abandoned:
        return { kind: "failed", error: toError(snapshot.error).message };
      default:
        return { kind: "missing" };
    }
  },
};

contextBridge.exposeInMainWorld("pluginManagerHost", hostBridge);

void installPreloadPlugins(pluginManagerRegistry, pluginManagerRealm, {
  hub,
  onControl: (next) => {
    control = next;
  },
  beforeDeactivate: (id, desired) => configurationHost?.dispose(id, desired.revision),
});
