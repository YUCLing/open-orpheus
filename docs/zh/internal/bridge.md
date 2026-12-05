# Open Orpheus 桥接层

[English Version](../../en/internal/bridge.md)

面向读者：需要通过桥接层接入宿主功能的维护者，以及向渲染窗口发布 API 的插件作者。
本文描述 `src/shared/bridge`、`src/main/bridge` 与 `src/preload/transports` 中的实现，
它不是面向外部程序的稳定公共 API。

如果你只关心规则，请先读「不变式」与「添加宿主契约」。插件作者可以从
「插件主世界 API」开始。

## 为什么需要它

宿主过去为每个契约前缀暴露一个 `contextBridge` 对象（`window.manage`、
`window.settings` 等），并按前缀注册 IPC handler。这带来两个问题：

- 契约数据与路由都是隐式的：渲染进程可以调用任意 `prefix.channel` 字符串，
  一个键的含义取决于哪个 preload 恰好暴露了它。
- 键无法重复暴露。插件从其 preload 安装 `window.examplePlugin` 后，一旦禁用再
  启用插件就会失败
  （`Cannot bind an API on top of an existing property on the window object`）。

桥接层用每个文档一个稳定 surface（`window.__ooBridge`）取代了前者，并用一张
可按激活 epoch 挂载/释放的路由表取代了后者。

## 概念

| 术语                 | 含义                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------- |
| **契约（Contract）** | 描述方法与事件的 TypeScript 接口，不携带运行时数据。                                      |
| **帧（Frame）**      | 一条纯数据消息（`req`、`res`、`sub`、`sres`、`evt`、`unsub`、`cancel`）。                 |
| **桥（Bridge）**     | 跨越单个边界的双工管道（`ipcMain`、`ipcRenderer`、`contextBridge`、内存）。只负责收发帧。 |
| **枢纽（Hub）**      | 单个 realm 内的路由器，持有 mount、已附加的 port 与 link。                                |
| **端口（Port）**     | 已附加到 hub 的 bridge。可达范围由 hub 的 mount 表限定。                                  |
| **挂载（Mount）**    | 由 hub 在某个路由前缀（`manage`、`lyrics`、`examplePlugin` 等）上提供的契约实现。         |
| **链接（Link）**     | _同一 hub_ 内两个 port 之间的显式中继规则，带路由表。                                     |
| **端点（Endpoint）** | 某个 mount 的类型化客户端代理。                                                           |

```
渲染进程主世界              preload（隔离世界）                  主进程
┌───────────────┐  context   ┌────────────────────┐    IPC     ┌──────────────────┐
│ __ooBridge    │  bridge    │ world port         │  bridge    │ ipc-main:<wc>    │
│ request/sub   │ ─────────▶ │   │                │ ─────────▶ │   │              │
│ (Endpoint)    │            │   └─ link ──────── │            │   └─ Mount       │
└───────────────┘            │ main port          │            │      contract    │
                             └────────────────────┘            └──────────────────┘
```

preload 充当继电器：它不为宿主契约挂载任何东西，但也可以拥有本地 mount
（插件管理器窗口中的插件 API）。hub 会先检查自己的 mount 表，再考虑是否沿 link
转发。

## 运行时拓扑

### 主进程

每个窗口一个 hub，由 `src/main/bridge/window.ts` 中的 `windowHub(contents)`
按需创建：

```ts
const hub = windowHub(wc); // 创建并附加 IpcMainBridge
const mount = hub.mount<ManageContract>("manage", impl);
```

按窗口划分 hub 是有意为之：handler 可以闭包捕获窗口，事件发送天然限定在该渲染
进程，且一个渲染进程无法访问另一个窗口的 mount。`WebContents` 被销毁时 hub 也
会被释放。

`mountIpcHandlers(contents, prefix, impl)` 是 `src/main/windows/*` 与
`src/main/bridge/modules/*` 使用的简写。

### Preload

每个已迁移窗口的 preload 自行装配 hub：

```ts
const hub = createHub<Realm>();
const main = hub.attach(new IpcRendererBridge()); // 指向主进程
const world = hub.attach(new MainWorldBridge()); // 指向本窗口主世界
hub.bridge(world, main, { routes: { "**": "$1" } }); // 将请求继续中继
disposeOnPageHide(hub);

contextBridge.exposeInMainWorld("platform", process.platform);
contextBridge.exposeInMainWorld("versions", process.versions);
```

`MainWorldBridge` 在构造时为本文档安装一次 `window.__ooBridge`。若某个窗口的
preload 从未构造它，该键就不会暴露。

### 渲染进程

`windowClient()`（`src/shared/bridge/client.ts`）包装 surface；
`gui/src/lib/bridge.ts` 中的 `getBridge<T>(route)` 是宿主 GUI 的简写。

```ts
const api = getBridge<ManageContract>("manage");
await api.cache.getStats();
const off = api.events.setFont((font) => {
  /* … */
});
```

### 插件管理器窗口

插件管理器 preload 会传入自己的 hub，因为它自己的 UI 需要通过 surface 调用宿主
契约：

```ts
void installPreloadPlugins(registry, realm, { hub, onControl, beforeDeactivate });
```

其他 preload 可以省略 `hub`；加载器会在第一次插件主世界 mount 时创建 hub 与
surface，因此不发布任何内容的 realm 也不会暴露任何东西。

随后插件通过 `runtime.mainWorld.mount(route, impl)` 发布 API。这些 mount 归插件
的激活 epoch 所有，由加载器释放。

## 线协议

帧定义位于 `src/shared/bridge/protocol.ts`。

| `t`      | 字段                     | 用途                           |
| -------- | ------------------------ | ------------------------------ |
| `req`    | `id, route, args, chain` | 请求/响应调用                  |
| `res`    | `id, ok, value \| error` | 响应                           |
| `sub`    | `id, route, chain`       | 创建事件订阅                   |
| `sres`   | `id, ok, error?`         | 订阅确认                       |
| `evt`    | `id, payload: unknown[]` | 事件投递（payload 为参数数组） |
| `unsub`  | `id`                     | 取消订阅                       |
| `cancel` | `id`                     | 调用方中止请求                 |

- **id 按跳（hop）归属。** 每个发送帧的 port 拥有自己的计数器；link 在转发时
  重写 id，并记录双向映射。两个渲染进程可以同时使用 id `1`。
- **`chain` 用于环路检测。** 请求/订阅被转发时会把入口 port id 追加进去；若帧
  到达一个已出现在其 chain 中的 port，就以 `BridgeLoop` 失败。由 surface 直接
  注入的帧 chain 为空。响应/事件不携带 chain（它们沿 link 表返回）。
- **payload 必须是可结构化克隆的数据。** 帧内不支持函数、DOM 节点和类实例。
- **错误以数据形式复制**，而非跨边界抛出：
  `SerializedError { name, message, code?, data? }`。客户端会把它还原成
  `BridgeError`。

## 路由

对于到达 port `P` 的 `req`/`sub`：

1. 若 `P.id` 已出现在 `frame.chain` 中 → `BridgeLoop`。
2. 若有 mount 匹配该路由 → 检查 `mount.authorize(origin)`，然后调用 handler /
   注册订阅。
3. 否则查找 `link.client === P` 且路由表能重写该路由的 link。零个 → `NoRoute`；
   多个 → `AmbiguousRoute`；恰好一个 → 转发。
4. 转发时从 `link.server` 分配新 id，记录 `toServer`/`toClient`，并把 `P.id`
   追加到 `chain`。

对于到达 port `P` 的 `res`/`sres`/`evt`：

1. 若某个 link 满足 `link.server === P` 且该 id 有返回项 → 重写 id 后投递给
   `link.client`。
2. 否则在 `P` 上解析本地等待中的调用 / 订阅。

本地调用（`hub.connect(route)`）完全绕过帧，只适用于与 mount 处于同一 realm 的
代码。

### 链接

```ts
hub.bridge(worldPort, mainPort, {
  routes: {
    "manage.**": "manage.$1",
    "examplePlugin.*": "plugin.example.$1",
  },
  timeoutMs: 5_000,
});
```

- 第一个参数是**客户端侧**，第二个是**服务端侧**。请求与订阅按 client → server
  流动；响应与事件沿同一条 link 返回。反向请求需要反向 link。
- 路由表同时是白名单与重写规则。模式以点分隔；`*` 捕获一个段，`**` 捕获剩余
  部分且必须位于最后。目标用 `$1`、`$2` 等引用捕获组。
- 未被路由表匹配的路由不会被转发。
- `timeoutMs` 作用于请求（不作用于订阅）：超时后 link 发送 `cancel`，向客户端
  返回 `Timeout`，并丢弃该表项。

## 契约

契约是一个接口：叶子为可调用方法，另可带一个 `events` 分组：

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

规则：

- 方法返回 Promise。endpoint 始终以 Promise 形式暴露它们。
- `events` 叶子接收回调；事件参数可以有多个（如 `change(key, value)`），因为线
  上传输的是参数数组。
- 嵌套对象会变成嵌套路由与类型化命名空间。
- **不允许数据成员。** `platform`、`versions` 等窗口事实不是契约成员（见
  「环境值」）。mount 无法提供它们；假装可以正是最初的设计错误。
- 契约位于 `src/shared/contracts/*.ts`，由两侧共同导入。

### 实现

handler 的第一个参数是 `CallContext`：

```ts
interface CallContext {
  route: string;
  origin: Origin; // { bridgeId, chain, meta: Realm }
  signal: AbortSignal; // 由 cancel 中止
  peer: string; // 入口 port id
}
```

```ts
mountIpcHandlers<ManageContract>(wc, "manage", {
  getFont: async () => font,
  cache: { getStats: async () => collectCacheStats() },
});
```

事件通过 mount 发送：

```ts
const mount = hub.mount<LyricsContract>("lyrics", impl);
mount.emit.timeUpdate(time); // 路由 "lyrics.timeUpdate"
mount.emit.surface.prepare(config); // 嵌套事件保留分组
```

`events` 这一层会被去掉：`events.surface.prepare` 发送为
`lyrics.surface.prepare`，并通过 `api.events.surface.prepare(cb)` 订阅。

## 环境值

`platform` 与 `versions` 是同步、不可变的窗口事实，不属于桥接数据。每个 preload
只暴露一次：

```ts
contextBridge.exposeInMainWorld("platform", process.platform);
contextBridge.exposeInMainWorld("versions", process.versions);
```

GUI 通过 `gui/src/lib/env.ts` 读取：

```ts
import { platform, versions } from "$lib/env";
```

不要把它们塞回契约。远程 mount 无法在不做快照握手的情况下提供同步值；把环境值
留在桥接层之外，才能保持「桥接层上的所有东西都是异步且由 mount 提供」这一规则。
如果某个值必须获取，请把它建模为方法，而不是契约属性。

## 安全模型

- **Hub 即信任边界。** 主进程中每个窗口一个 hub，每个 preload 文档一个 hub。渲染
  进程只能访问注册在自己 hub 中的 mount。
- **`mount.authorize(origin)`** 是策略钩子。`origin.meta` 是传输层元数据：对
  Electron 传输而言是
  `{ process: "main" | "renderer", world: "main" | "isolated", windowId? }`。
  `origin.chain` 记录请求经过的 port。
- **没有逐 port ACL。** 早期草案有 `attach({ expose })` 列表；它重复了 mount 表，
  且省略时会制造死 port。可达范围就是 hub 的 mount 表；更细的检查交给
  `authorize`。如果将来跨信任域共享 hub，再引入带明确默认值的逐 port ACL。
- **link 是显式的。** link 的路由表是请求离开 hub 的唯一途径；未匹配的路由以
  `NoRoute` 失败。
- **没有任意 `window` 键。** 插件使用的唯一 contextBridge 键是稳定的
  `__ooBridge` surface；插件 API 是路由，可以注销而无需重新绑定任何东西。
- 帧 payload 会跨越进程边界；不要发送你本不愿放进 IPC 消息的机密。

## 生命周期与释放

| 拥有者           | 释放方式                                                 |
| ---------------- | -------------------------------------------------------- |
| `Mount`          | 所有者（窗口关闭、功能拆除、插件 epoch）                 |
| `Port`           | 窗口 `destroyed`、preload `pagehide`、`hub.dispose()`    |
| `Link`           | 显式 `dispose()`，或任一 port 解除附加                   |
| 等待中的调用     | port/link 释放（`BridgeClosed`）、`cancel`，或 link 超时 |
| 插件主世界 mount | 加载器在插件激活 epoch 结束时释放                        |

释放 port 会移除其 link、以 `BridgeClosed` 拒绝其等待中的调用、丢弃其订阅并关闭
bridge。释放 link 会以 `BridgeClosed` 响应进行中的请求。`Mount.dispose()` 还会
丢弃该 mount 路由之下的订阅。

## 错误

| 代码                                         | 含义                                      |
| -------------------------------------------- | ----------------------------------------- |
| `NoRoute`                                    | 既无 mount 也无匹配的 link                |
| `NoHandler`                                  | mount 存在，但契约实现缺少该方法          |
| `Unauthorized`                               | `mount.authorize(origin)` 返回 false      |
| `AmbiguousRoute`                             | 同一 port 有多条 link 匹配该路由          |
| `BridgeLoop`                                 | 帧回到了已出现在其 chain 中的 port        |
| `Timeout`                                    | link 超时                                 |
| `BridgeClosed`                               | 调用进行中时 port/link/插件 epoch 消失    |
| `MountConflict`                              | 该 hub 上已挂载同一路由                   |
| `InvalidMount` / `InvalidLink`               | mount 名称非法，或 link 的两端为同一 port |
| `InvalidRoutePattern` / `InvalidRouteTarget` | 通配模式或捕获引用非法                    |

handler 抛出的错误会序列化为 `RemoteError`（若为 `BridgeError` 则保留其 code）。

## 添加宿主契约

1. 在 `src/shared/contracts/` 添加接口，不要有数据成员。
2. 在窗口构造函数中用 `mountIpcHandlers<Contract>(wc, "prefix", impl)` 挂载。
   要在渲染进程可能调用之前注册（现有窗口都在 `loadGuiRoute` 之后立即挂载）。
3. 通过返回的 mount 发送事件：`mount.emit.<event>(...args)`。
4. 在 GUI 中用 `getBridge<Contract>("prefix")` 消费。
5. 添加模块测试。`__test__/main/bridge/modules/*.spec.ts` 的模式是用
   `__test__/helpers/fakeWindow.ts` 的 `fakeMount` 模拟 `@main/bridge/window`。

## 添加窗口

1. 在窗口 preload 中创建 hub，附加 `IpcRendererBridge` 与 `MainWorldBridge`，
   用 `{ routes: { "**": "$1" } }` 将 world 链接到 main，然后调用
   `disposeOnPageHide(hub)`。
2. 如果页面会使用 `$lib/env`，暴露 `platform` 与 `versions`。
3. 在主进程中用 `mountIpcHandlers` 挂载该窗口的契约。
4. 如果该窗口承载插件 realm，且已为自己的 UI 暴露 `__ooBridge`，把 `hub` 传给它；
   否则 `installPreloadPlugins` 会在第一次 `runtime.mainWorld.mount` 时惰性创建
   hub 与 surface。

## 插件主世界 API

每个 preload realm 都会获得 `runtime.mainWorld`。桥接层及其 `__ooBridge` surface
会在第一次 mount 时惰性创建；若窗口已经为自己的 UI 传入了 hub，则复用它
（插件管理器窗口就是这种情况）。用它取代 `contextBridge.exposeInMainWorld`：

```ts
export const activate: PluginModule["activate"] = (runtime: PluginRuntime) => {
  runtime.mainWorld.mount("examplePlugin", {
    getPlaybackState: () => ({ ...playback }),
    getGreeting: () => "Hello from the plugin-manager preload!",
  });
};
```

- 加载器会把这些方法适配到 hub（去掉 context 参数），注册为 `examplePlugin.*`，
  并在插件停用时释放。重新启用会求值新的 epoch 并挂载新的 handler；不会绑定或
  重新绑定任何 `window` 键。
- `runtime.mainWorld.expose(name, api)` 在渲染进程主世界发布一个普通的
  `window[name]`。宿主通过 `contextBridge.executeInMainWorld` 代理该值，并在
  epoch 结束时移除该全局；重新启用会覆盖它，而不是重新绑定 contextBridge 键。
  名称遵循 Electron `exposeInMainWorld` 的规则：只要 `window` 上已存在该键
  （无论自有还是继承，包括 `document`、`location`、`__proto__`），就以相同的
  “Cannot bind an API…” 错误拒绝。重新启用可以成功，因为旧导出会先被删除。
- **仅支持方法。** 适配器只注册函数叶子；`mainWorld.mount` 目前不会发布数据值或
  `events` 分组。需要推送的数据请用方法或轮询调用。
- **路由在窗口内是全局的。** 两个插件挂载同一路由会以 `MountConflict` 激活失败；
  若可能冲突，请给路由加命名空间。
- 插件的配置脚本直接打包客户端并连接：

```ts
import { connect } from "@open-orpheus/plugin-api/client";

const api = connect<ExamplePluginApi>("examplePlugin");
const state = await api.getPlaybackState();
```

`connect<T>(route)` 读取窗口的 `__ooBridge` surface，把已发布接口中的同步方法映射
为 Promise。运行时入口必须被打包：`assets://` 脚本无法解析裸模块名，不要将
`@open-orpheus/plugin-api/client` 外置。

示例插件（`packages/plugin-builtin-example-plugin`）是参考实现。

## 遗留与范围外路径

以下内容仍然存在，但**不属于**桥接层。不要在其上构建新功能；如有需要请单独迁移。

- `src/main/bridge/register.ts` + `ipcMain` handler：仅保留给隐藏播放器窗口的
  `av3a` 契约，其客户端是 preload 中直接调用 `ipcRenderer.invoke("av3a.*")`。
- `channel.call` / `src/main/calls/*`：遗留命令分发器。
- `package-download` preload：直接使用 `contextBridge` 暴露值。
- `pluginManagerHost`：preload ↔ 主世界中带实时函数的对象；无法表示为帧，故意
  保留为独立 surface。
- `plugins.realm*`：插件 realm 控制面（bootstrap 源码、状态上报），没有渲染进程
  消费者。

## 测试

`src/shared/bridge/memory.ts` 提供一对相连的 bridge，通过 microtask 投递帧，因此
中继测试不需要 Electron：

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

常用测试位置：

- `__test__/shared/bridge/hub.spec.ts` — 路由、中继、重写、id、事件、错误、释放。
- `__test__/shared/bridge/routes.spec.ts` — 模式/重写语法。
- `__test__/preload/transports/main-world-bridge.spec.ts` — surface 请求、订阅、
  chain 环路行为。
- `__test__/main/bridge/window.spec.ts` — 逐窗口 port 装配。
- `__test__/main/bridge/modules/*.spec.ts` — 通过 `fakeMount`/`invokeMounted`
  测试契约实现。

单元测试禁止导入真实的 `electron` 包。请按测试单独 mock（核心桥接层不导入
Electron，只有传输实现会导入）。

## 不变式

1. 契约没有数据成员；环境值通过 `contextBridge` 暴露，而非桥接层。
2. 一个 hub 服务一个窗口/realm。可达范围 = 其 mount 表；`mount.authorize` 是
   策略钩子。
3. 每个文档一个 `__ooBridge` surface，由 `MainWorldBridge` 安装，绝不按插件或
   契约区分。
4. 事件在线上的形式是参数数组；endpoint 会把它们展开传给回调。
5. link 有方向：请求 client → server，响应与事件 server → client。路由表既是
   白名单也是重写规则。
6. id 归生成它的那一跳所有；link 负责重写并维护双向映射。
7. 帧绝不会从它到达的那个 port 再发出去；`chain` 捕获请求与订阅的环路。
8. 插件主世界 mount 属于激活 epoch，由加载器释放。
9. 帧 payload 是可结构化克隆的数据。函数只存在于 contextBridge surface 边界
   （请求参数/回调），绝不出现在帧内。
10. 错误以数据形式跨边界，并被还原为 `BridgeError`。

## 已知限制

- 插件主世界路由没有按插件 id 加命名空间。
- `MainWorldBridge` 每个文档只支持一个活动实例（只能在 `close()` 后重建）。
- 订阅错误不会传给渲染进程的 `onError` 回调；surface 只记录日志。本地
  `hub.connect` 消费者可以收到 `onError`。
- 没有默认超时；请在 link 或 `connect` 选项中设置 `timeoutMs`。
- 除调用方自行节流外，没有事件背压或合并机制。
- 宿主窗口各有自己的 hub；若要合并为每进程一个 hub，需要逐 port ACL 与按 origin
  定向的事件发送。

## 文件地图

| 路径                                            | 作用                                     |
| ----------------------------------------------- | ---------------------------------------- |
| `src/shared/bridge/protocol.ts`                 | 帧、`BridgeError`、序列化                |
| `src/shared/bridge/routes.ts`                   | 通配模式编译与重写表                     |
| `src/shared/bridge/hub.ts`                      | hub、port、mount、link、分发             |
| `src/shared/bridge/endpoint.ts`                 | 类型化客户端代理与事件映射               |
| `src/shared/bridge/client.ts`                   | 渲染进程侧 surface 客户端                |
| `src/shared/bridge/memory.ts`                   | 内存 bridge 对                           |
| `src/shared/bridge/realm.ts`                    | 可选的 Electron 元数据结构               |
| `src/shared/bridge/constants.ts`                | IPC 频道名                               |
| `src/main/bridge/window.ts`                     | 逐窗口 hub/mount 辅助函数                |
| `src/main/bridge/ipc-main-bridge.ts`            | IPC 传输的主进程侧                       |
| `src/preload/transports/ipc-renderer-bridge.ts` | IPC 传输的 preload 侧                    |
| `src/preload/transports/main-world-bridge.ts`   | `__ooBridge` surface                     |
| `src/shared/plugin/realms/*/index.ts`           | 交给插件 realm 的运行时类型              |
| `src/preload/plugin/loader.ts`                  | 插件 realm 加载与按 epoch 作用域的 mount |
| `gui/src/lib/bridge.ts`                         | 应用 GUI 的 `getBridge<T>()`             |
| `gui/src/lib/env.ts`                            | `platform` / `versions` 访问器           |
