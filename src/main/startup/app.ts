import { isNCMUrl } from "@main/util/url";
import { session, type FrameCreatedDetails, type WebContents } from "electron";

export function onWebContentCreated(e: unknown, wc: WebContents) {
  if (wc.session !== session.defaultSession) return; // Only enable for default session

  wc.on("frame-created", onFrameCreated);
}

export function onFrameCreated(e: unknown, details: FrameCreatedDetails) {
  const frame = details.frame;
  if (!frame) return;

  frame.on("dom-ready", () => {
    if (frame.isDestroyed()) return;
    const url = new URL(frame.url);
    // We want only secure, trusted pages
    if (url.protocol === "https:" || isNCMUrl(url))
      // Some pages need this to be present even they don't use it
      void frame.executeJavaScript("window.channel = window.channel ?? {};");
  });
}
