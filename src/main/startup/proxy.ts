import { app, type Session } from "electron";

import type { ProxyConfiguration } from "@main/request";
import { SETTINGS } from "@shared/settings";

export default async function setupProxy(
  requestModule: typeof import("@main/request"),
  sessions: Session[]
) {
  // Set the proxy for both the app and our sessions
  const setProxy = async (config: Electron.ProxyConfig) => {
    await Promise.all([
      app.setProxy(config),
      ...sessions.map((session) => session.setProxy(config)),
    ]);
  };

  // Apply stored proxy settings
  const { kv: settings } = await import("@main/settings");
  const proxy = await settings.get(SETTINGS.kProxy);
  if (typeof proxy !== "string" || !proxy) return;

  try {
    const cfg: ProxyConfiguration = JSON.parse(proxy);

    switch (cfg.Type) {
      case "ie":
        await setProxy({ mode: "system" });
        break;
      case "http":
      case "socks4":
      case "socks5": {
        const srv = cfg[cfg.Type]!;
        await setProxy({
          mode: "fixed_servers",
          proxyRules: `${cfg.Type}://${srv.Host}:${srv.Port}`,
        });
        if (srv.UserName || srv.Password) {
          app.on("login", (event, wc, request, authInfo, callback) => {
            if (!authInfo.isProxy) return;
            event.preventDefault();
            callback(srv.UserName, srv.Password);
          });
        }
        break;
      }
      default:
        await setProxy({ mode: "direct" });
        break;
    }

    const agents = await requestModule.getProxyAgent(cfg);
    requestModule.setProxy(agents);
  } catch (err) {
    LOGGER.warn("Failed to load proxy configuration: %s", err);
  }
}
