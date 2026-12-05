import { contextBridge } from "electron";

import { createHub } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import { IpcRendererBridge } from "@preload/transports/ipc-renderer-bridge";
import { MainWorldBridge } from "@preload/transports/main-world-bridge";
import { disposeOnPageHide } from "@preload/transports/unload";

const hub = createHub<Realm>();
const main = hub.attach(new IpcRendererBridge());
const world = hub.attach(new MainWorldBridge());
hub.bridge(world, main, { routes: { "**": "$1" } });
disposeOnPageHide(hub);

contextBridge.exposeInMainWorld("platform", process.platform);
contextBridge.exposeInMainWorld("versions", process.versions);
