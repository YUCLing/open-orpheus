import { platform } from "node:os";

import { app, session } from "electron";

import { CORE_VERSION } from "@/constants";

export function setUserAgent() {
  // FIXME(electron): Session User-Agent override doesn't got inherited to remote iframes
  let userAgent = app.userAgentFallback;
  if (platform() !== "win32") {
    // Force Windows User-Agent
    userAgent = userAgent.replace(
      /^(Mozilla\/5\.0 \([^)]*\))/,
      "Mozilla/5.0 (Windows NT 10.0; WOW64)"
    );
  }
  app.userAgentFallback = `${userAgent} NeteaseMusicDesktop/${CORE_VERSION}`;
}

export function allowDefaultSessionMediaAccess() {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!request.frame) {
      callback({});
      return;
    }
    callback({
      video: request.frame,
      audio: "loopback",
    });
  });
}
