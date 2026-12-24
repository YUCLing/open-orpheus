# 渲染进程 React hook

[English Version](../../en/internal/react-hook.md)

读者：需要在页面主世界观察 React（尤其是应用 React bundle 启动前）的渲染进程
代码维护者。实现位于 `src/shared/reactHook.ts`、`src/preload/reactHook/runtime.ts`
与 `src/preload/reactHook/index.ts`。它不构成对外部程序的稳定 API。

## 为什么需要它

有些宿主与插件功能必须在页面主世界尽早介入：

- 播放模式集成读取已挂载的 React 树，找到播放器 store 并将命令转发进去。
- React DevTools 需要看到每个 React renderer 的 commit 与 root。

该框架在页面主世界安装一个很小的运行时，由每个消费者在渲染进程中注册自己，
共享 Fiber 遍历与轮询辅助函数，而不必各自维护一份。

注意不要把它和 preload 插件宿主 `runtime.mainWorld`（`src/shared/bridge/`、
`src/preload/transports/main-world-host.ts`）混淆：后者在 preload 加载后才发布
API。这里的 React hook 运行在渲染进程主世界，通过
`window.OpenOrpheus.ReactHook` 注册。

## 概念

| 术语                    | 含义                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------- |
| **运行时**              | `src/preload/reactHook/runtime.ts` 中的自包含主世界安装函数。                           |
| **Shim**                | `window.__REACT_DEVTOOLS_GLOBAL_HOOK__`，由运行时始终安装并归框架所有。                 |
| **React hook API**      | `window.OpenOrpheus.ReactHook`，消费者唯一的公共入口。                                   |
| **消费者**              | 通过 `register()` 注册的 setup 函数，运行在渲染进程，可返回可选清理函数。               |
| **Handle**              | `register()` 返回的对象：自动生成或稳定的 id，以及幂等的 `dispose()`。                  |
| **DevTools 后端 facade** | 每个消费者独立的 `window` 代理，用于在不触碰真实全局对象的前提下运行原版后端。         |

## 流程

1. `src/preload.ts` 在页面脚本执行前同步调用 `installReactHookRuntime()`；它忽略
   子 frame 与非 `orpheus://orpheus` 页面。
2. `installReactHookRuntime()` 通过 `contextBridge.executeInMainWorld` 调用自包含
   运行时。运行时定义 `window.__REACT_DEVTOOLS_GLOBAL_HOOK__` 上的 shim，并暴露
   `window.OpenOrpheus.ReactHook`。
3. 页面中的 React 照常调用 `hook.inject(renderer)`、`hook.onCommitFiberRoot(...)`、
   `hook.onCommitFiberUnmount(...)` 与 `hook.checkDCE(...)`。shim 跟踪 renderer id、
   保留的 root 与事件。
4. 消费者在主世界注册：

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

   setup 收到 `react`（Fiber 辅助函数）与 `shim`（renderer/root 读取以及
   commit/unmount/renderer 订阅）。可选 id 只用于日志、重复检测和从其他 preload
   执行环境清理。显式重复 id 会抛错；已释放的 id 可复用；未提供 id 时由框架生成。
5. 消费者在渲染进程中运行自己的代码并闭包引用自己的数据。内置 preload 或插件
   preload realm 通过 `contextBridge.executeInMainWorld` 注入它，数据由注入函数
   自身持有，注册过程不涉及函数源码传输。
6. 在 `handle.dispose()`、`unregister(id)` 或非持久化 `pagehide` 时，框架执行
   setup 清理、移除订阅并遗忘该 id。因此生产方可在自己的 preload 停用时调用
   `unregister(id)`，无需持有最初的 handle。被 back/forward cache 恢复的页面保留
   消费者。
7. setup 与清理错误只记录并隔离；一个损坏的消费者不会影响 React 或其他消费者。
   订阅回调也按监听器隔离错误。

## DevTools 后端

原版 `react-devtools-core` 后端通常会安装并接管
`window.__REACT_DEVTOOLS_GLOBAL_HOOK__`。框架把真实全局对象留给自己的 shim，
并在每个消费者独立的 facade 中运行后端：

```ts
window.OpenOrpheus.ReactHook.register(
  ({ shim }) => shim.attachDevtoolsBackend(source, { host, port }),
  { id: "io.github.yucling.devtools" }
);
```

`attachDevtoolsBackend` 将后端的 UMD 包装、全局对象、计时器、console 与
`window` 指向隔离的 facade 后求值。后端在 facade 上安装自己的内部 hook，并连接
`host:port`。连接前会重放 shim 已有的 renderer 与 root；之后的 React 事件按后端
本地 renderer id 转发。返回的清理函数是幂等的：解除转发、关闭后端创建的 socket、
取消后端计时器与动画帧，并恢复被它打补丁的 console 方法。同一时刻只允许挂载一个
后端。

后端保留其内部必需的 `sourceURL`（`react-devtools-backend.js`），用于让
error-stack-parser 识别 hook 检查所需的帧。消费者并不从源码字符串编译，因此没有
`sourceURL`。

DevTools 插件本身拆成两个 realm。main realm 负责窗口跟踪、快捷键、端口租约、
DevTools 窗口与校验。preload realm 通过 `virtual:react-devtools-backend-source`
内嵌后端源码，通过插件局部 IPC（`devtools.getPort`）向自己的 main realm 请求页面
端口，向页面主世界注入注册，并在停用时注销。main realm 不注册框架 hook。由于
shim 已在每个 orpheus 页面安装并保留 renderer，启用插件不会重载主窗口：实时启用
的 preload realm 直接挂载到已有页面并重放当前 renderer 与 root。

## 约束

- `src/preload/reactHook/runtime.ts` 的运行时安装函数由 Electron 序列化，必须
  自包含：不能引用导入、模块状态或 preload 闭包。
- 消费者 setup 不由框架序列化。它们是普通的主世界函数（或 preload 注入的函数），
  可以闭包引用本地数据；`contextBridge.executeInMainWorld` 仍要求注入的函数源码
  不引用 preload 模块作用域。
- `window.OpenOrpheus.ReactHook` 只安装一次；已有命名空间保留其其他属性，已有的
  `ReactHook` 不会被覆盖。
- 只有 `orpheus://orpheus` 中的顶层文档会获得运行时；其他 session 和非应用页面
  不会收到 shim 或 API。
- shim 在卸载 commit 时从 `getFiberRoots` 移除 root，符合 React DevTools hook
  契约。
- hook 只在渲染进程中注册与交付，主进程不参与其中。

## 消费者

`src/preload/playbackMode.ts` 是参考内置消费者。对于 `main` channel，它注入一个
外层函数，调用 `window.OpenOrpheus.ReactHook.register(...)`，id 为
`open-orpheus.playback-mode`；注入函数自身持有 IPC 桥函数，使其作为 contextBridge
代理进入主世界。

`packages/plugin-builtin-devtools/src/preload.ts` 是参考插件消费者。只需要观察
React 的插件可以使用纯类型 SDK：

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

该 SDK 只包含类型，并应用 `Window.OpenOrpheus` 全局声明；运行时访问始终是
`window.OpenOrpheus.ReactHook`。

## 添加消费者

1. 判断消费者属于页面 preload（内置）还是插件的 preload realm。在通过
   `contextBridge.executeInMainWorld` 注入的主世界函数中注册。
2. 保持注入的外层函数自包含；通过参数传入数据。
3. 选择稳定的命名空间 id（或让框架生成），保存返回的 handle，或在 `deactivate()`
   中调用 `unregister(id)`。
4. 为计时器、轮询和外部订阅返回清理函数。
5. 用 `pnpm exec vitest run __test__/preload/reactHook.spec.ts
   __test__/preload/playback-mode-bridge.spec.ts` 和插件测试验证。
6. 若修改了纯类型 SDK，运行 `pnpm build:plugin-api`，刷新生成的 `./renderer`
   入口与 `Window.OpenOrpheus` 全局声明。

当前接线的验收检查：`src/preload.ts` 在既有主世界补丁和异步插件安装之前安装
运行时与播放模式集成；DevTools 插件的 preload realm 在 activate 时注册、
deactivate 时注销，main realm 负责窗口、端口与快捷键；生成的 registry 只暴露
公共宿主表面；构建出的 preload bundle 只 require `electron` 并内嵌后端源码。
