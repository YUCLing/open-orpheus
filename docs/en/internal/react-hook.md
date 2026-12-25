# Renderer React hooks

[中文版](../../zh/internal/react-hook.md)

Audience: maintainers adding renderer code that observes React from a page's
main world, especially before the application's React bundle boots. The
implementation lives in `src/shared/reactHook.ts`,
`src/preload/reactHook/runtime.ts` and `src/preload/reactHook/index.ts`. It is
not a stable API for external programs.

## Why it exists

Some host and plugin features need the page's main world early:

- Playback-mode integration reads the mounted React tree to find the player
  store and forwards commands into it.
- React DevTools needs to see every React renderer's commits and roots.

The framework installs one small runtime in the page main world and lets every
consumer register itself in the renderer, sharing the Fiber traversal and
polling helpers instead of maintaining separate copies.

Do not confuse this with the preload plugin host `runtime.mainWorld`
(`src/shared/bridge/`, `src/preload/transports/main-world-host.ts`), which
publishes APIs after the preload has loaded. React hooks run in the renderer's
main world and are registered through `window.OpenOrpheus.ReactHook`.

## Concepts

| Term                        | Meaning                                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Runtime**                 | The self-contained main-world installer in `src/preload/reactHook/runtime.ts`.                             |
| **Shim**                    | `window.__REACT_DEVTOOLS_GLOBAL_HOOK__`, always installed by the runtime and owned by the framework.       |
| **React hook API**          | `window.OpenOrpheus.ReactHook`, the only public entry point for consumers.                                 |
| **Consumer**                | A setup function registered through `register()`. It runs in the renderer and returns an optional cleanup. |
| **Handle**                  | The object returned by `register()`: a generated or stable id plus an idempotent `dispose()`.              |
| **DevTools backend facade** | A per-consumer `window` proxy that runs the stock React DevTools backend without touching the real global. |

## Flow

1. `src/preload.ts` calls `installReactHookRuntime()` synchronously before page
   scripts run. It ignores child frames and non-`orpheus://orpheus` pages.
2. `installReactHookRuntime()` invokes the self-contained runtime through
   `contextBridge.executeInMainWorld`. The runtime defines the shim on
   `window.__REACT_DEVTOOLS_GLOBAL_HOOK__` and exposes
   `window.OpenOrpheus.ReactHook`.
3. Page React calls `hook.inject(renderer)`, `hook.onCommitFiberRoot(...)`,
   `hook.onCommitFiberUnmount(...)` and `hook.checkDCE(...)` as usual. The shim
   tracks renderer ids, retained roots and events.
4. Consumers register in the main world:

   ```ts
   const handle = window.OpenOrpheus.ReactHook.register(
     ({ react, shim }) => {
       const stop = react.waitForFiber(rootFiber, findStore, (store) => {
         // ...
       });
       return () => stop();
     },
     { id: "com.example.widget" }
   );
   ```

   The setup receives `react` (Fiber helpers) and `shim` (renderer/root reads
   and commit/unmount/renderer subscriptions). The optional id is only for
   logs, duplicate detection and cleanup from another preload execution. An
   explicit duplicate id throws; a disposed id can be reused. Without an id,
   the framework generates one.

5. A consumer runs its own code in the renderer and closes over its own data.
   A built-in preload injects it with `contextBridge.executeInMainWorld`; a
   plugin preload realm does the same. The main process never sees function
   source and never resolves arguments.
6. On `handle.dispose()`, `unregister(id)`, or a non-persisted `pagehide`, the
   framework runs the setup cleanup, removes subscriptions and forgets the id.
   A producer can therefore call `unregister(id)` from its preload deactivation
   without holding the original handle. Back/forward-cache restores keep the
   consumer alive.
7. Setup and cleanup errors are logged and isolated; one broken consumer never
   breaks React or other consumers. Subscription callbacks are error-isolated
   per listener.

## DevTools backend

The stock `react-devtools-core` backend would normally install and own
`window.__REACT_DEVTOOLS_GLOBAL_HOOK__`. The framework keeps the real global
for its shim and runs the backend in a per-consumer facade:

```ts
window.OpenOrpheus.ReactHook.register(
  ({ shim }) => shim.attachDevtoolsBackend(source, { host, port }),
  { id: "io.github.yucling.devtools" }
);
```

`attachDevtoolsBackend` evaluates the backend with its UMD wrapper, globals,
timers, console and `window` pointed at isolated facades. The backend installs
its own internal hook on the facade and connects to `host:port`. Existing
shim renderers and roots are replayed before connecting, and later React
events are forwarded with the backend's local renderer ids. The returned
cleanup is idempotent: it detaches forwarding, closes sockets created by the
backend, cancels backend timers and animation frames, and restores the console
methods it patched. Only one backend may be attached at a time.

The backend keeps its required inner `sourceURL`
(`react-devtools-backend.js`) so error-stack-parser frames stay usable for hook
inspection. Consumers are not compiled from source strings and have no
`sourceURL`.

The DevTools plugin itself is split across two realms. Its main realm tracks
windows, shortcuts, port leases, DevTools windows and validation. Its preload
realm embeds the backend source through
`virtual:react-devtools-backend-source`, asks its own main realm for the page
port over plugin-local IPC (`devtools.getPort`), injects the registration into
the page main world, and unregisters it on deactivation. The main realm never
registers a framework hook. Because the shim is already installed on every
orpheus page and retains renderers, enabling the plugin does not reload the
main window: a live-enabled preload realm attaches to the existing page and
replays current renderers and roots.

## Constraints

- The runtime installer in `src/preload/reactHook/runtime.ts` is serialized
  by Electron and must stay self-contained: no imports, no module state, no
  closure over preload values.
- Consumer setup functions are not serialized by the framework. They are
  ordinary main-world functions (or functions injected by a preload), so they
  can close over local data. `contextBridge.executeInMainWorld` still requires
  injected function source to avoid referencing preload module scope.
- `window.OpenOrpheus.ReactHook` is installed once; an existing namespace keeps
  its other properties, and an existing `ReactHook` is not overwritten.
- Only top-level documents on `orpheus://orpheus` get the runtime. Other
  sessions and non-application pages never receive the shim or API.
- The shim removes a root from `getFiberRoots` on an unmounting commit, matching
  the React DevTools hook contract.
- Hooks are renderer-only; the main process plays no part in registering or
  delivering them.

## Consumers

`src/preload/playbackMode.ts` is the reference built-in consumer. For the
`main` channel it injects an outer function that calls
`window.OpenOrpheus.ReactHook.register(...)` with id
`open-orpheus.playback-mode`; the injected function still holds the IPC bridge
functions itself so they cross into the main world as contextBridge proxies.

`packages/plugin-builtin-devtools/src/preload.ts` is the reference plugin
consumer. Plugins that only need to observe React can keep using the type-only
SDK:

```ts
import type { ReactHookApi } from "@open-orpheus/plugin-api/renderer";

contextBridge.executeInMainWorld({
  func: function (id: string) {
    window.OpenOrpheus.ReactHook.register(
      ({ react }) => {
        console.log(react.rootFiberOf(document.body));
      },
      { id }
    );
  },
  args: ["com.example.observer"],
});
```

The SDK imports only types and applies the `Window.OpenOrpheus` declaration;
runtime access is always `window.OpenOrpheus.ReactHook`.

## Adding a consumer

1. Decide whether the consumer runs in the page's preload (built-in) or a
   plugin's preload realm. Register from a main-world function injected with
   `contextBridge.executeInMainWorld`.
2. Keep the injected outer function self-contained; pass its data through its
   arguments.
3. Pick a stable namespaced id (or let the framework generate one) and keep
   the returned handle or call `unregister(id)` from `deactivate()`.
4. Return cleanup for timers, polling and external subscriptions.
5. Validate with `pnpm exec vitest run __test__/preload/reactHook.spec.ts
   __test__/preload/playback-mode-bridge.spec.ts` and the plugin tests.
6. For the type-only SDK, run `pnpm build:plugin-api` so the generated
   `./renderer` entry and the `Window.OpenOrpheus` global are refreshed.

Acceptance checks for the current wiring: `src/preload.ts` installs the
runtime and playback integration before the existing main-world patch and
async plugin install; the DevTools plugin's preload realm registers on
activate and unregisters on deactivate while its main realm manages windows,
ports and shortcuts; the generated registry exposes only the public host
surface; the built preload bundle requires only `electron` and embeds the
backend source.
