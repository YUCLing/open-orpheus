import type { LoadedModule, PluginModule, PluginRuntime } from "@open-orpheus/plugin-api/preload";
import type { ReactHookApi } from "@open-orpheus/plugin-api/renderer";
import { contextBridge, ipcRenderer } from "electron";

import backendSource from "virtual:react-devtools-backend-source";

import { DEVTOOLS_HOST, DEVTOOLS_HOOK_ID, DEVTOOLS_PORT_CHANNEL, isDevtoolsPort } from "./shared";

type Logger = LoadedModule<"@preload/logger">["default"];

/** How long to wait for the main realm to start serving port requests. */
const PORT_RETRY_DEADLINE_MS = 2000;
const PORT_RETRY_INTERVAL_MS = 50;

let logger: Logger | null = null;
let registered = false;

async function resolvePort(): Promise<number> {
  const deadline = Date.now() + PORT_RETRY_DEADLINE_MS;
  for (;;) {
    let port: unknown;
    try {
      port = await ipcRenderer.invoke(DEVTOOLS_PORT_CHANNEL);
    } catch (error) {
      if (Date.now() >= deadline) {
        const message = `React DevTools port handler did not become available within ${PORT_RETRY_DEADLINE_MS}ms`;
        logger?.warn({ err: error }, message);
        throw new Error(message, { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, PORT_RETRY_INTERVAL_MS));
      continue;
    }
    if (isDevtoolsPort(port)) return port;
    const message = "React DevTools main realm did not provide a valid backend port";
    logger?.warn({ port }, message);
    throw new Error(message);
  }
}

function isTopLevelAppPage(isAppUrl: (url: string | URL) => boolean): boolean {
  try {
    return window.top === window && isAppUrl(location.href);
  } catch {
    return false;
  }
}

/** Injected into the page main world: keep it self-contained. */
function registerDevtoolsBackendInMainWorld(
  source: string,
  host: string,
  port: number,
  id: string
): string | null {
  try {
    const hook: ReactHookApi = window.OpenOrpheus.ReactHook;
    hook.register(({ shim }) => shim.attachDevtoolsBackend(source, { host, port }), { id });
    return null;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
}

/** Injected into the page main world: keep it self-contained. */
function unregisterDevtoolsBackendInMainWorld(id: string): string | null {
  try {
    window.OpenOrpheus.ReactHook.unregister(id);
    return null;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
}

export const activate: PluginModule["activate"] = async (runtime: PluginRuntime) => {
  const [{ default: loggerModule }, { isAppUrl }] = await Promise.all([
    runtime.registry.load("@preload/logger"),
    runtime.registry.load("@shared/util/url"),
  ]);
  logger = loggerModule.child({
    realm: "preload",
    plugin: "devtools",
  });

  // Non-application pages and child frames never receive the React hook, so
  // they neither need a backend port nor should wait for the main realm.
  if (!isTopLevelAppPage(isAppUrl)) return;

  const port = await resolvePort();

  try {
    const error = contextBridge.executeInMainWorld({
      func: registerDevtoolsBackendInMainWorld,
      args: [backendSource, DEVTOOLS_HOST, port, DEVTOOLS_HOOK_ID],
    }) as unknown;
    if (typeof error === "string" && error.length > 0) {
      logger.warn({ error }, "React DevTools backend failed to attach in the main world");
      return;
    }
    registered = true;
  } catch (error) {
    logger.warn({ err: error }, "Failed to inject the React DevTools backend");
  }
};

export const deactivate: PluginModule["deactivate"] = () => {
  if (!registered) {
    logger = null;
    return;
  }
  registered = false;
  try {
    const error = contextBridge.executeInMainWorld({
      func: unregisterDevtoolsBackendInMainWorld,
      args: [DEVTOOLS_HOOK_ID],
    }) as unknown;
    if (typeof error === "string" && error.length > 0) {
      logger?.warn({ error }, "React DevTools backend failed to detach in the main world");
    }
  } catch (error) {
    logger?.warn({ err: error }, "Failed to remove the React DevTools backend");
  }
  logger = null;
};
