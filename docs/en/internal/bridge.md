# The Open Orpheus bridge

[中文版](../../zh/internal/bridge.md)

Audience: maintainers wiring host features through the bridge, and plugin
authors publishing an API to a renderer window. This document describes the
implementation that lives in `src/shared/bridge`, `src/main/bridge`, and
`src/preload/transports`; it is not a stable public API for external programs.

If you only need the rules, read [Invariants](#invariants) and
[Adding a contract](#adding-a-host-contract). Plugin authors can start at
[Plugin main-world APIs](#plugin-main-world-apis).

## Why it exists

The host used to expose one `contextBridge` object per contract prefix
(`window.manage`, `window.settings`, …) and register IPC handlers per prefix.
That had two problems:

- Contract data and routing were implicit: a renderer could call any
  `prefix.channel` string, and the meaning of a key depended on which preload
  happened to expose it.
- Re-exposing a key is impossible. A plugin that installed `window.examplePlugin`
  from its preload failed when the plugin was disabled and enabled again
  (`Cannot bind an API on top of an existing property on the window object`).

The bridge replaces both with one stable surface per document,
`window.__ooBridge`, and a route table that can be mounted and disposed per
activation epoch.

## Concepts

| Term         | Meaning                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| **Contract** | A TypeScript interface describing methods and events. It carries no runtime data.                                         |
| **Frame**    | One data-only message (`req`, `res`, `sub`, `sres`, `evt`, `unsub`, `cancel`).                                            |
| **Bridge**   | A duplex pipe across one boundary (`ipcMain`, `ipcRenderer`, `contextBridge`, memory). It only sends and receives frames. |
| **Hub**      | The router in one realm. It owns mounts, attached ports, and links.                                                       |
| **Port**     | A bridge attached to a hub. Reachability is scoped by the hub's mount table.                                              |
| **Mount**    | A contract implementation served by a hub at a route prefix (`manage`, `lyrics`, `examplePlugin`, …).                     |
| **Link**     | An explicit relay rule between two ports of the _same_ hub, with a route table.                                           |
| **Endpoint** | The typed client proxy for a mount.                                                                                       |

```
renderer main world          preload (isolated world)            main process
┌───────────────┐  context   ┌────────────────────┐    IPC     ┌──────────────────┐
│ __ooBridge    │  bridge    │ world port         │  bridge    │ ipc-main:<wc>    │
│ request/sub   │ ─────────▶ │   │                │ ─────────▶ │   │              │
│ (Endpoint)    │            │   └─ link ──────── │            │   └─ Mount       │
└───────────────┘            │ main port          │            │      contract    │
                             └────────────────────┘            └──────────────────┘
```

The preload is a relay: it mounts nothing for host contracts, but it owns local
mounts too (plugin APIs in the plugin-manager window). A hub checks its own
mount table before following a link.

## Runtime topology

### Main process

One hub per window, created lazily by `windowHub(contents)` in
`src/main/bridge/window.ts`:

```ts
const hub = windowHub(wc); // creates + attaches IpcMainBridge
const mount = hub.mount<ManageContract>("manage", impl);
```

Window hubs are intentional: handlers can close over the window, event emission
is naturally scoped to that renderer, and a renderer cannot reach another
window's mounts. The hub is disposed when the `WebContents` is destroyed.

`mountIpcHandlers(contents, prefix, impl)` is the shorthand used by
`src/main/windows/*` and `src/main/bridge/modules/*`.

### Preload

Each migrated window preload wires its own hub:

```ts
const hub = createHub<Realm>();
const main = hub.attach(new IpcRendererBridge()); // to main
const world = hub.attach(new MainWorldBridge()); // to this window's main world
hub.bridge(world, main, { routes: { "**": "$1" } }); // relay requests onward
disposeOnPageHide(hub);

contextBridge.exposeInMainWorld("platform", process.platform);
contextBridge.exposeInMainWorld("versions", process.versions);
```

`MainWorldBridge` installs `window.__ooBridge` once per document when it is
constructed. A window whose preload never constructs one never exposes the key.

### Renderer

`windowClient()` (`src/shared/bridge/client.ts`) wraps the surface;
`getBridge<T>(route)` in `gui/src/lib/bridge.ts` is the host GUI shorthand.

```ts
const api = getBridge<ManageContract>("manage");
await api.cache.getStats();
const off = api.events.setFont((font) => {
  /* … */
});
```

### Plugin-manager window

The plugin-manager preload passes its hub because its own UI uses
`__ooBridge` for host contracts:

```ts
void installPreloadPlugins(registry, realm, { hub, onControl, beforeDeactivate });
```

Other preloads omit `hub`; the loader creates the hub and surface on the first
plugin main-world mount, so a realm that publishes nothing exposes nothing.

Plugins then publish APIs with `runtime.mainWorld.mount(route, impl)`. Mounts
are owned by the plugin's activation epoch and disposed by the loader.

## Wire protocol

Frames live in `src/shared/bridge/protocol.ts`.

| `t`      | Fields                   | Purpose                                       |
| -------- | ------------------------ | --------------------------------------------- |
| `req`    | `id, route, args, chain` | Request/response call                         |
| `res`    | `id, ok, value \| error` | Response                                      |
| `sub`    | `id, route, chain`       | Create an event subscription                  |
| `sres`   | `id, ok, error?`         | Subscription acknowledgement                  |
| `evt`    | `id, payload: unknown[]` | Event delivery (payload is an argument array) |
| `unsub`  | `id`                     | Drop a subscription                           |
| `cancel` | `id`                     | Caller aborted a request                      |

- **Ids are per hop.** Every port that sends frames owns a counter; a link
  rewrites ids on the way through and remembers both directions. Two
  renderers can use id `1` at the same time.
- **`chain` is used for loop detection.** A request/subscription appends the
  ingress port id when forwarded; a frame that arrives at a port already in its
  chain fails with `BridgeLoop`. A frame injected directly by a surface starts
  with an empty chain. Responses/events do not carry a chain (they follow the
  link tables).
- **Payloads must be structured-clone data.** Functions, DOM nodes, and
  class instances are not supported inside frames.
- **Errors are copied**, not thrown across the boundary:
  `SerializedError { name, message, code?, data? }`. The client rehydrates it as
  `BridgeError`.

## Routing

For `req`/`sub` arriving on port `P`:

1. If `P.id` is already in `frame.chain` → `BridgeLoop`.
2. If a mount matches the route → check `mount.authorize(origin)`, then invoke
   the handler / register the subscription.
3. Otherwise, find links where `link.client === P` whose route table rewrites
   the route. Zero → `NoRoute`; more than one → `AmbiguousRoute`; one → forward.
4. Forwarding assigns a fresh id from `link.server`, records
   `toServer`/`toClient`, and appends `P.id` to `chain`.

For `res`/`sres`/`evt` arriving on port `P`:

1. If a link has `link.server === P` and a return entry for the id → rewrite
   back and deliver to `link.client`.
2. Otherwise resolve the local pending call / subscription registered on `P`.

Local calls (`hub.connect(route)`) bypass frames entirely; they are for code in
the same realm as the mount.

### Links

```ts
hub.bridge(worldPort, mainPort, {
  routes: {
    "manage.**": "manage.$1",
    "examplePlugin.*": "plugin.example.$1",
  },
  timeoutMs: 5_000,
});
```

- The first argument is the **client side**, the second the **server side**.
  Requests and subscriptions flow client → server; responses and events return
  along the same link. Reverse-direction requests need a reverse link.
- The route table is both the allowlist and the rewrite. Patterns are
  dot-separated; `*` captures one segment, `**` captures the remainder and must
  be last. Targets substitute captures with `$1`, `$2`, …
- A route not matched by the table is not forwarded.
- `timeoutMs` applies to requests (not subscriptions): on expiry the link sends
  `cancel`, answers the client with `Timeout`, and drops the entry.

## Contracts

A contract is an interface with callable leaves and an optional `events` group:

```ts
export interface ManageContract {
  events: {
    setFont(callback: (font: string | null) => void): void;
  };
  getFont(): Promise<string | null>;
  cache: {
    getStats(): Promise<AllCacheStats>;
  };
}
```

Rules:

- Methods return promises. The endpoint always exposes them as promises.
- `events` leaves take a callback; event arguments may be multiple
  (`change(key, value)`), because the wire carries an argument array.
- Nested objects become nested routes and typed namespaces.
- **No data members.** `platform`, `versions`, and other window facts are not
  contract members (see [Environment values](#environment-values)). The mount
  cannot serve them; pretending otherwise was the original design mistake.
- Contracts live in `src/shared/contracts/*.ts` and are imported by both sides.

### Implementations

Handlers receive a `CallContext` first:

```ts
interface CallContext {
  route: string;
  origin: Origin; // { bridgeId, chain, meta: Realm }
  signal: AbortSignal; // aborted by cancel
  peer: string; // ingress port id
}
```

```ts
mountIpcHandlers<ManageContract>(wc, "manage", {
  getFont: async () => font,
  cache: { getStats: async () => collectCacheStats() },
});
```

Events are emitted through the mount:

```ts
const mount = hub.mount<LyricsContract>("lyrics", impl);
mount.emit.timeUpdate(time); // route "lyrics.timeUpdate"
mount.emit.surface.prepare(config); // nested events keep their group
```

The `events` key itself is stripped: `events.surface.prepare` is emitted as
`lyrics.surface.prepare` and subscribed as `api.events.surface.prepare(cb)`.

## Environment values

`platform` and `versions` are synchronous, immutable window facts, not bridge
data. They are exposed once by each preload:

```ts
contextBridge.exposeInMainWorld("platform", process.platform);
contextBridge.exposeInMainWorld("versions", process.versions);
```

The GUI reads them through `gui/src/lib/env.ts`:

```ts
import { platform, versions } from "$lib/env";
```

Do not put them back into contracts. A synchronous value cannot be served by a
remote mount without a snapshot handshake; keeping environment outside the
bridge preserves the rule that everything on the bridge is asynchronous and
mount-owned. If a value must be fetched, model it as a method, not as a
contract property.

## Security model

- **Hub = trust boundary.** One hub per window in main and one per preload
  document. A renderer can only reach mounts registered in its own hub.
- **`mount.authorize(origin)`** is the policy hook. `origin.meta` is the
  transport metadata: for Electron transports it is
  `{ process: "main" | "renderer", world: "main" | "isolated", windowId? }`.
  `origin.chain` records the ports a request traversed.
- **No per-port ACL.** Earlier drafts had an `attach({ expose })` list; it
  duplicated the mount table and produced dead ports when omitted. Reachability
  is the hub's mounts; use `authorize` for finer checks. If hubs are ever shared
  across trust domains, reintroduce a per-port ACL with an explicit default.
- **Links are explicit.** A link's route table is the only way a request leaves
  a hub; unmatched routes fail with `NoRoute`.
- **No arbitrary `window` keys.** The only contextBridge key a plugin uses is
  the stable `__ooBridge` surface; plugin APIs are routes, which can be
  unregistered without rebinding anything.
- Frame payloads cross process boundaries; do not send secrets you would not
  put in an IPC message.

## Lifecycle and disposal

| Owns                     | Disposed by                                                    |
| ------------------------ | -------------------------------------------------------------- |
| `Mount`                  | Owner (window close, feature teardown, plugin epoch)           |
| `Port`                   | Window `destroyed`, preload `pagehide`, `hub.dispose()`        |
| `Link`                   | Explicit `dispose()`, or when either port detaches             |
| Pending calls            | Port/link disposal (`BridgeClosed`), `cancel`, or link timeout |
| Plugin main-world mounts | The loader, at the end of the plugin's activation epoch        |

Disposing a port removes its links, rejects its pending calls, drops its
subscriptions, and closes the bridge. Disposing a link answers in-flight
requests with `BridgeClosed`. A `Mount.dispose()` also drops subscriptions whose
route is under that mount.

## Errors

| Code                                         | Meaning                                                         |
| -------------------------------------------- | --------------------------------------------------------------- |
| `NoRoute`                                    | No mount and no matching link                                   |
| `NoHandler`                                  | Mount exists, but the contract implementation lacks that method |
| `Unauthorized`                               | `mount.authorize(origin)` returned false                        |
| `AmbiguousRoute`                             | More than one link from the same port matches the route         |
| `BridgeLoop`                                 | The frame returned to a port already in its chain               |
| `Timeout`                                    | Link timeout expired                                            |
| `BridgeClosed`                               | Port/link/plugin epoch went away with the call in flight        |
| `MountConflict`                              | A route is already mounted on that hub                          |
| `InvalidMount` / `InvalidLink`               | Bad mount name or a link with one port                          |
| `InvalidRoutePattern` / `InvalidRouteTarget` | Bad glob or capture reference                                   |

Thrown handlers are serialized as `RemoteError` (or a `BridgeError` with its
code preserved).

## Adding a host contract

1. Add the interface to `src/shared/contracts/`; no data members.
2. Mount it in the window constructor with `mountIpcHandlers<Contract>(wc,
   "prefix", impl)`. Register before the renderer can call it (the existing
   windows mount immediately after `loadGuiRoute`).
3. Emit events from the returned mount: `mount.emit.<event>(...args)`.
4. Consume it in the GUI with `getBridge<Contract>("prefix")`.
5. Add a module test. The `__test__/main/bridge/modules/*.spec.ts` pattern mocks
   `@main/bridge/window` with `fakeMount` from `__test__/helpers/fakeWindow.ts`.

## Adding a window

1. In the window preload, create a hub, attach `IpcRendererBridge` and
   `MainWorldBridge`, link world → main with `{ routes: { "**": "$1" } }`, then
   call `disposeOnPageHide(hub)`.
2. Expose `platform` and `versions` if the page can use `$lib/env`.
3. Mount the window's contracts in main with `mountIpcHandlers`.
4. If the window hosts plugin realms and already exposes `__ooBridge` for its
   own UI, pass `hub`; otherwise `installPreloadPlugins` creates the hub and
   surface lazily on the first `runtime.mainWorld.mount`.

## Plugin main-world APIs

Every preload realm gets `runtime.mainWorld`. The bridge and its `__ooBridge`
surface are created lazily on the first mount, unless the window already passes
its hub (the plugin-manager window does, because its own UI calls host contracts
through the surface). Use the host instead of
`contextBridge.exposeInMainWorld`:

```ts
export const activate: PluginModule["activate"] = (runtime: PluginRuntime) => {
  runtime.mainWorld.mount("examplePlugin", {
    getPlaybackState: () => ({ ...playback }),
    getGreeting: () => "Hello from the plugin-manager preload!",
  });
};
```

- The loader adapts these methods to the hub (dropping the context argument),
  registers them as `examplePlugin.*`, and disposes them when the plugin
  deactivates. Re-enabling evaluates a new epoch and mounts new handlers; no
  `window` key is ever bound or rebound.
- `runtime.mainWorld.expose(name, api)` publishes a plain `window[name]` in the
  renderer main world. The host proxies the value through
  `contextBridge.executeInMainWorld` and removes the global when the epoch
  ends, so re-enabling overwrites it instead of rebinding a contextBridge key.
  Names follow Electron's `exposeInMainWorld` rule: a key that already exists
  on `window` (own or inherited, including `document`, `location`, `__proto__`)
  is rejected with the same "Cannot bind an API…" error. Re-enabling works
  because the previous export was deleted first.
- **Methods only.** The adapter registers function leaves; data values and an
  `events` group are not published by `mainWorld.mount` today. Use methods or a
  polling call for data you would otherwise push.
- **Routes are global to the window.** Two plugins mounting the same route fail
  activation with `MountConflict`; namespace your route if collisions are
  possible.
- The plugin's configuration script bundles the client and connects directly:

```ts
import { connect } from "@open-orpheus/plugin-api/client";

const api = connect<ExamplePluginApi>("examplePlugin");
const state = await api.getPlaybackState();
```

`connect<T>(route)` reads the window's `__ooBridge` surface and maps published
synchronous methods to promises. Bundle the runtime entry: `assets://` scripts
cannot resolve bare specifiers, so do not externalize
`@open-orpheus/plugin-api/client`.

The example plugin (`packages/plugin-builtin-example-plugin`) is the reference
implementation.

## Legacy and out-of-scope paths

These still exist and are **not** part of the bridge. Do not build new features
on them; migrate them separately if needed.

- `src/main/bridge/register.ts` + `ipcMain` handlers: retained only for the
  hidden player window's `av3a` contract, whose client is direct
  `ipcRenderer.invoke("av3a.*")` in the preload.
- `channel.call` / `src/main/calls/*`: the legacy command dispatcher.
- `package-download` preload: direct `contextBridge` values.
- `pluginManagerHost`: preload ↔ main-world object with live functions; it
  cannot be represented as frames and is intentionally a separate surface.
- `plugins.realm*`: the plugin realm control plane (bootstrap source, status
  reports). It has no renderer consumer.

## Testing

`src/shared/bridge/memory.ts` provides a connected pair that delivers frames on
a microtask, so relay tests need no Electron:

```ts
const [left, right] = memoryPair();
const server = createHub();
const mount = server.mount<DemoContract>("demo", impl);
server.attach(left);

const client = createHub();
const port = client.attach(right);
await expect(client.connect<DemoContract>(port, "demo").echo("hi")).resolves.toBe("hi");
mount.emit.tick(1);
```

Useful test locations:

- `__test__/shared/bridge/hub.spec.ts` — routing, relay, rewrites, ids, events,
  errors, disposal.
- `__test__/shared/bridge/routes.spec.ts` — pattern/rewrite grammar.
- `__test__/preload/transports/main-world-bridge.spec.ts` — surface requests,
  subscriptions, loop-chain behavior.
- `__test__/main/bridge/window.spec.ts` — per-window port wiring.
- `__test__/main/bridge/modules/*.spec.ts` — contract implementations via
  `fakeMount`/`invokeMounted`.

Unit tests forbid importing the real `electron` package. Mock it per test (the
core bridge does not import Electron; only transports do).

## Invariants

1. A contract has no data members; environment is exposed with
   `contextBridge`, not the bridge.
2. A hub serves one window/realm. Reachability = its mount table;
   `mount.authorize` is the policy hook.
3. One `__ooBridge` surface per document, installed by `MainWorldBridge`, never
   per plugin or per contract.
4. Events are argument arrays on the wire; endpoints spread them into callbacks.
5. A link is directional: client → server for requests, server → client for
   responses and events. Route tables are the allowlist and the rewrite.
6. Ids are owned by the hop that generated them; links rewrite them and keep
   both directions.
7. A frame never leaves the port it arrived on; `chain` catches cycles for
   requests and subscriptions.
8. Plugin main-world mounts belong to the activation epoch and are disposed by
   the loader.
9. Frame payloads are structured-clone data. Functions only exist at the
   contextBridge surface boundary (request args/callbacks), never inside frames.
10. Errors cross the boundary as data and are rehydrated as `BridgeError`.

## Known limits

- Plugin main-world routes are not namespaced by plugin id.
- `MainWorldBridge` supports one live instance per document (recreated only after
  `close()`).
- Subscription errors are not delivered to renderer `onError` callbacks; the
  surface logs them. Local `hub.connect` consumers do receive `onError`.
- No default timeouts; set `timeoutMs` on links or `connect` options.
- No backpressure or coalescing for events beyond the caller's own throttling.
- Host windows each have their own hub; consolidating to one hub per process
  would require per-port ACLs and origin-aware event targeting.

## File map

| Path                                            | Role                                         |
| ----------------------------------------------- | -------------------------------------------- |
| `src/shared/bridge/protocol.ts`                 | Frames, `BridgeError`, serialization         |
| `src/shared/bridge/routes.ts`                   | Glob compilation and rewrite tables          |
| `src/shared/bridge/hub.ts`                      | Hub, ports, mounts, links, dispatch          |
| `src/shared/bridge/endpoint.ts`                 | Typed client proxy and event mapping         |
| `src/shared/bridge/client.ts`                   | Renderer client over the surface             |
| `src/shared/bridge/memory.ts`                   | In-memory bridge pair                        |
| `src/shared/bridge/realm.ts`                    | Optional Electron metadata shape             |
| `src/shared/bridge/constants.ts`                | IPC channel name                             |
| `src/main/bridge/window.ts`                     | Per-window hub/mount helpers                 |
| `src/main/bridge/ipc-main-bridge.ts`            | Main side of the IPC transport               |
| `src/preload/transports/ipc-renderer-bridge.ts` | Preload side of the IPC transport            |
| `src/preload/transports/main-world-bridge.ts`   | `__ooBridge` surface                         |
| `src/preload/transports/unload.ts`              | Document-lifetime disposal helper            |
| `src/shared/plugin/realms/common/index.ts`      | Shared preload/plugin-manager runtime types  |
| `src/shared/plugin/realms/*/index.ts`           | Per-realm aliases and docs                   |
| `src/preload/plugin/loader.ts`                  | Plugin realm loading and epoch-scoped mounts |
| `gui/src/lib/bridge.ts`                         | `getBridge<T>()` for the app GUI             |
| `gui/src/lib/env.ts`                            | `platform` / `versions` accessors            |
