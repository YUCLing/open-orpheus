/**
 * Preload for the dedicated React DevTools window.
 *
 * The vendored standalone frontend is built for an Electron main/preload
 * context and needs Node.js built-ins (`ws`, `http`, `fs`, ...). This preload
 * therefore runs unsandboxed (`sandbox: false` in the window options) and
 * loads it with `require`. It mounts the UI into the window's own `#root`;
 * the page itself has no Node access (`contextIsolation` and
 * `nodeIntegration: false` stay on).
 */
import { join } from "node:path";
import { createRequire } from "node:module";
import { DEVTOOLS_HOST, parseDevtoolsPortArg } from "./shared";

// React DevTools stores the "Expand component tree by default" checkbox as
// the inverse of this localStorage flag. Seed it before the frontend bundle
// boots so the tree starts collapsed, while still letting the user opt in.
const COLLAPSE_NODES_BY_DEFAULT_KEY = "React::DevTools::collapseNodesByDefault";

interface DevtoolsUI {
  setContentDOMNode(element: HTMLElement): DevtoolsUI;
  setStatusListener(listener: (message: string, status: string) => void): DevtoolsUI;
  setDisconnectedCallback(callback: () => void): DevtoolsUI;
  startServer(port?: number, host?: string): { close(): void };
}

function loadDevtoolsUI(): DevtoolsUI | null {
  try {
    // `preload.cjs` lives at dist/frontend/; the vendored frontend at
    // dist/assets/react-devtools/.
    const vendored = createRequire(__filename)(
      join(__dirname, "..", "assets", "react-devtools", "standalone.js")
    ) as { default?: DevtoolsUI } | DevtoolsUI;
    return (vendored as { default?: DevtoolsUI }).default ?? (vendored as DevtoolsUI);
  } catch (error) {
    console.error("[React DevTools] Failed to load the vendored frontend", error);
    return null;
  }
}

function start(): void {
  const container = document.getElementById("root");
  if (!container) return;

  const port = parseDevtoolsPortArg(process.argv);
  if (port === null) {
    console.error("[React DevTools] Missing or invalid backend port argument");
    container.textContent = "React DevTools is missing a valid backend port.";
    return;
  }

  const ui = loadDevtoolsUI();
  if (!ui) {
    container.textContent = "React DevTools frontend failed to load.";
    return;
  }

  ui.setContentDOMNode(container)
    .setStatusListener((message, status) => {
      console.log(`[React DevTools] ${status}: ${message}`);
    })
    .setDisconnectedCallback(() => {
      console.log("[React DevTools] Disconnected from the renderer");
    });

  const server = ui.startServer(port, DEVTOOLS_HOST);
  window.addEventListener("beforeunload", () => {
    server.close();
  });
}

function preferCollapsedTreeByDefault(): void {
  try {
    const storage = window.localStorage;
    if (storage.getItem(COLLAPSE_NODES_BY_DEFAULT_KEY) === null) {
      storage.setItem(COLLAPSE_NODES_BY_DEFAULT_KEY, "true");
    }
  } catch (error) {
    console.warn("[React DevTools] Failed to set component tree collapse preference", error);
  }
}

preferCollapsedTreeByDefault();

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
