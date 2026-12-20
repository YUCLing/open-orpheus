/**
 * Session preload script that installs the React DevTools hook in the main
 * world of every top-level document served by `orpheus://orpheus` before any
 * page script runs.
 *
 * Runs in Electron's sandboxed preload context, where only `electron` may be
 * required at runtime. Relative imports are inlined by the bundler, and the
 * backend source is embedded at build time.
 */
import { contextBridge, ipcRenderer } from "electron";
import backendSource from "virtual:react-devtools-backend-source";
import { DEVTOOLS_HOST, DEVTOOLS_PORT_CHANNEL, isDevtoolsPort, isOrpheusPageUrl } from "./shared";

interface Backend {
  initialize(...args: unknown[]): void;
  connectToDevTools(options: { host: string; port: number }): void;
}

function isTargetDocument(): boolean {
  return window.top === window && isOrpheusPageUrl(location.href);
}

function requestBackendPort(): number | null {
  try {
    const port = ipcRenderer.sendSync(DEVTOOLS_PORT_CHANNEL);
    if (isDevtoolsPort(port)) return port;
    console.error("[open-orpheus:devtools] The host did not provide a valid backend port", port);
  } catch (error) {
    console.error("[open-orpheus:devtools] Failed to request a backend port", error);
  }
  return null;
}

if (isTargetDocument()) {
  const port = requestBackendPort();
  if (port !== null) {
    try {
      contextBridge.executeInMainWorld({
        func: function (source: string, host: string, port: number) {
          const target = window as unknown as {
            __REACT_DEVTOOLS_GLOBAL_HOOK__?: unknown;
            ReactDevToolsBackend?: Backend;
          };

          // Never clobber a hook another tool already installed.
          if (target.__REACT_DEVTOOLS_GLOBAL_HOOK__) return;

          // The UMD wrapper would otherwise prefer AMD/CJS exports if the page
          // happens to define them; shadowing them keeps it on the `self`
          // branch, which assigns `self.ReactDevToolsBackend`.
          //
          // `sourceURL` is essential: without it V8 reports every frame from
          // this bundle as an anonymous eval frame, and error-stack-parser
          // (used by react-debug-tools to inspect hooks) mangles those frames
          // so the dispatcher wrapper can no longer be detected. That makes
          // `inspectHooks` crash on `undefined.functionName` when a component
          // with hooks is selected.
          // oxlint-disable-next-line typescript/no-implied-eval
          const run = new Function(
            "module",
            "exports",
            "define",
            `${source}\n;return self.ReactDevToolsBackend;\n//# sourceURL=react-devtools-backend.js`
          ) as (module: undefined, exports: undefined, define: undefined) => Backend | undefined;

          const backend = run(undefined, undefined, undefined);
          if (!backend) return;

          backend.initialize();
          backend.connectToDevTools({ host, port });
        },
        args: [backendSource, DEVTOOLS_HOST, port],
      });
    } catch (error) {
      console.error("[open-orpheus:devtools] Failed to install the React DevTools hook", error);
    }
  }
}
