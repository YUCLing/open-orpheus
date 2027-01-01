import { IpcRendererBridge } from "@preload/transports/ipc-renderer-bridge";
import { MainWorldBridge } from "@preload/transports/main-world-bridge";
import { disposeOnPageHide } from "@preload/transports/unload";
import { createHub, Realm } from "@shared/bridge";

const hub = createHub<Realm>();
const main = hub.attach(new IpcRendererBridge());
const world = hub.attach(new MainWorldBridge());
hub.bridge(world, main, { routes: { "**": "$1" } });
disposeOnPageHide(hub);
