import type { WebContents } from "electron";

import { createHub, type Handlers, type HubImpl, type Mount } from "@shared/bridge/hub";
import type { Realm } from "@shared/bridge/realm";
import { IpcMainBridge } from "./ipc-main-bridge";

const hubs = new Map<number, HubImpl<Realm>>();

/** The bridge hub for a window, created on first mount and disposed with it. */
export function windowHub(contents: WebContents): HubImpl<Realm> {
  const existing = hubs.get(contents.id);
  if (existing) return existing;

  const hub = createHub<Realm>();
  // One port per window: that renderer may reach every mount registered for it.
  hub.attach(new IpcMainBridge(contents));
  hubs.set(contents.id, hub);

  contents.once("destroyed", () => {
    if (hubs.get(contents.id) !== hub) return;
    hubs.delete(contents.id);
    hub.dispose();
  });

  return hub;
}

/** Mount a typed contract for one window. */
export function mountIpcHandlers<T>(
  contents: WebContents,
  prefix: string,
  impl: Handlers<T, Realm>
): Mount<T> {
  return windowHub(contents).mount(prefix, impl);
}
