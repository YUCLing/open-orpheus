import { isNCMUrl } from "@main/util/url";
import { session, type FrameCreatedDetails, type WebContents } from "electron";

export function onWebContentCreated(e: unknown, wc: WebContents) {
  if (wc.session !== session.defaultSession) return; // Only enable for default session

  wc.on("frame-created", onFrameCreated);
}

const EXPOSED_PROPERTIES = ["DESKTOP_SOURCE"];

export function onFrameCreated(e: unknown, details: FrameCreatedDetails) {
  const frame = details.frame;
  if (!frame) return;

  frame.on("dom-ready", () => {
    if (frame.isDestroyed() || !frame.parent) return;
    const url = new URL(frame.url);

    // We want only secure, trusted pages
    if (url.protocol === "https:" || isNCMUrl(url)) {
      // Some pages need this to be present even they don't use it
      void frame.executeJavaScript("window.channel = window.channel ?? {};");

      // Some pages wants to access some data from its parent, which is cross-origin, workaround by providing them directly.
      // This might be racey, but we don't have any better way as of now.
      if (url.origin !== new URL(frame.parent.url).origin)
        void frame.parent
          ?.executeJavaScript(`${JSON.stringify(EXPOSED_PROPERTIES)}.map((v) => [v, window[v]]);`)
          .then(async (value) => {
            if (frame.isDestroyed()) return;
            const entries = (value as [string, unknown][]).filter((v) => v[1] !== undefined);
            await frame.executeJavaScript(
              `Object.defineProperty(window, "parent", { value: {...${JSON.stringify(Object.fromEntries(entries))}, postMessage: window.parent.postMessage.bind(window.parent)}, writable: false, configurable: false })`
            );
          })
          .catch(() =>
            LOGGER.warn(
              { frame: frame.frameTreeNodeId },
              "Failed to inject parent properties into frame"
            )
          );
    }
  });
}
