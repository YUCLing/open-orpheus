# 参与贡献 Open Orpheus

[English Version](docs/en/CONTRIBUTING.md)

首先，感谢你愿意花时间为 Open Orpheus 做贡献！不论是提交 issue、改进文档还是贡献代码，每一份帮助都十分珍贵。

## 目录

- [行为准则](#行为准则)
- [项目概览](#项目概览)
- [提交 Issue](#提交-issue)
- [提交 Pull Request](#提交-pull-request)
- [AI 辅助贡献](#ai-辅助贡献)
- [开发环境搭建](#开发环境搭建)

## 行为准则

请保持友好、包容的交流态度。我们希望 Open Orpheus 对所有人都是一个友好的开源社区。详见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

## 项目概览

Open Orpheus 是一个基于 Electron 打造的网易云音乐 Orpheus 浏览器宿主。它并不篡改或重新实现客户端逻辑，而是为原版 Orpheus Web 应用提供一个跨平台的运行环境，重点关注**互操作性**。

### 技术栈

| 层级     | 技术                                                      |
| -------- | --------------------------------------------------------- |
| 应用壳   | Electron + Node                                           |
| 原生模块 | Rust（napi-rs / WebAssembly），通过 Cargo workspace 管理  |
| 渲染界面 | Svelte 5 + Tailwind CSS（`gui/`，包括设置页、右键菜单等） |
| 构建工具 | Electron Forge + Vite                                     |
| 包管理   | pnpm workspace                                            |

### 目录结构

```
open-orpheus/
├── src/                    # Electron 主进程 & preload
│   ├── main.ts             # 应用入口，单实例锁，协议注册
│   ├── preload.ts          # 渲染进程桥接入口
│   ├── main/               # 主进程逻辑（窗口、IPC、网络、缓存……）
│   │   ├── bridge/         # Bridge 主进程侧（IPC 注册与各窗口模块）
│   │   ├── calls/          # IPC 命令处理器（winhelper、app 等）
│   │   ├── packs/          # WebPack / SkinPack 加载器
│   │   ├── menu.ts         # 右键菜单管理（Electron BrowserWindow）
│   │   ├── orpheus.ts      # orpheus:// 自定义协议
│   │   ├── window.ts       # BrowserWindow 管理
│   │   └── ...             # 网络请求、加解密、下载、缓存、托盘等
│   ├── preload/            # preload 暴露的 API（channel 桥接）
│   │   ├── bridge.ts       # 类型化 Bridge 暴露（exposeApi）
│   │   └── ...             # 播放控制、听歌识曲、云信 IM 桥接等
│   ├── shared/             # 跨进程共享的代码（契约 / 类型 / 工具）
│   │   ├── contracts/      # Bridge 契约（*-api.ts）
│   │   ├── types/          # 跨进程共享类型
│   │   └── ...             # CallDispatcher、通用工具函数
│   └── worklets/           # AudioWorklet 处理器
├── gui/                    # Svelte 前端（设置页、桌面歌词、右键菜单等）
│   └── src/
│       ├── routes/         # 页面路由
│       │   ├── (transparent)/ # 透明窗口路由（menu, desktop-lyrics, mini-player）
│       │   └── ...         # 调试、打包管理、协议配置、桌面歌词设置等页面
│       └── lib/            # 共享组件 & 工具
│           └── ...         # Bridge Proxy、UI 组件、Svelte hooks 等
├── modules/                # 原生模块（Rust + napi-rs，部分编译为 WebAssembly）
│   ├── ui/                 # 系统字体枚举
│   ├── database/           # SQLite 数据库绑定（含拼音排序）
│   ├── window/             # 跨平台窗口工具（Linux 下深度集成 Wayland/X11 协议拦截、输入区域、光标捕获）
│   ├── audio-effect/       # 音效处理（WebAssembly，供 AudioWorklet 使用）
│   ├── av3a/               # AV3A（Audio Vivid）解码器
│   ├── dbus/               # Linux D-Bus 集成（通用客户端、MPRIS 媒体会话、歌词服务）
│   ├── nowplaying/         # macOS 媒体会话（MPNowPlayingInfoCenter）
│   └── sys-win32/          # Windows 媒体会话（SMTC）与定时关机
├── tools/                  # 构建工具（Forge、打包、构建脚本）
│   ├── config/             # 频繁调整的配置数据（realm、打包元数据、Rust 工具链）
│   ├── forge/              # Electron Forge 配置、Vite 插件、Maker 与 hooks
│   ├── packaging/          # 各平台打包实现与模板/资源
│   ├── registry/           # 插件 realm 类型与注册表扫描
│   ├── scripts/            # 构建/发布 CLI 入口
│   └── shared/             # 工具间共享的路径、进程、CLI、tsconfig 辅助
├── __test__/               # 单元测试与 E2E 测试
├── data/                   # 开发用运行时数据（资源、缓存、日志）
└── patches/                # 依赖补丁
```

### 架构鸟瞰

```mermaid
flowchart TB
    subgraph Electron
        main[主进程 main.ts]
        preload[preload.ts<br/>→ window.channel]
        renderer[NCM Orpheus Web App<br/>orpheus://orpheus/...]
        bridge_ct[Bridge 契约<br/>contracts/*-api.ts]
        bridge_pl[Preload 侧<br/>exposeApi → _call / _on]
        bridge_rr[Renderer 侧<br/>getBridge → typed Proxy]
        gui_windows["GUI 窗口<br/>gui://frontend/...<br/>（菜单 / 设置 / 桌面歌词 / 迷你播放器）"]
    end

    subgraph Native["Rust 原生模块 (napi-rs)"]
        db[数据库<br/>SQLite + 拼音排序]
        win[跨平台窗口工具<br/>Linux: Wayland/X11 协议拦截<br/>输入区域 / 光标捕获]
        fonts[系统字体枚举]
    end

    renderer -->|window.channel| preload
    preload -->|ipcRenderer| main
    bridge_ct -.->|类型约束| bridge_pl
    bridge_ct -.->|类型约束| bridge_rr
    bridge_pl -->|contextBridge| gui_windows
    gui_windows -->|"api.pull() / api.events.*"| bridge_rr
    bridge_rr -->|ipcRenderer.invoke| main
    bridge_rr -->|ipcRenderer.on| main
    main -->|napi 绑定| db
    main -->|napi 绑定| win
    main -->|napi 绑定| fonts
```

- **主进程**（`src/main/`）是控制中心：管理 BrowserWindow 生命周期、注册 `orpheus://` 协议、处理网络请求、分发 IPC 调用。
- **主窗口 Preload**（`src/preload.ts`）暴露 `window.channel`，专供 NCM Orpheus Web 应用使用，基于 CallDispatcher 的命令分发模式。
- **Bridge 框架**（契约在 `src/shared/contracts/`，主进程侧在 `src/main/bridge/`，preload 暴露在 `src/preload/bridge.ts`）是主进程与 GUI 窗口之间的类型化 RPC 层，分三层协作：
  1. **契约层**（`src/shared/contracts/*-api.ts`）—— TypeScript 接口，定义每个窗口的完整 API 面（方法签名、事件签名、同步值），主进程和渲染进程共享同一份类型。
  2. **Preload 侧**（`src/preload/bridge.ts` → `exposeApi(prefix, syncValues)`）—— 通过 `contextBridge` 暴露原始 `_call(channel, ...args)` 和 `_on(event, callback)` 原语，各窗口 preload（`src/windows/*.ts`）按需调用。
  3. **Renderer 侧**（`gui/src/lib/bridge.ts` → `getBridge<T>(name)`）—— 用 Proxy 将属性访问自动映射为 channel 路径：`api.cache.getStats()` → `_call("cache.getStats")`，`api.events.lyricsUpdate(cb)` → `_on("lyricsUpdate", cb)`，提供完整的类型推导和 IDE 自动补全。
  4. **Main 侧**（`src/main/bridge/register.ts` → `registerIpcHandlers(wc, prefix, handlers)`）—— 遍历 handler 对象树，自动为每个叶子函数注册 `ipc.handle()`；`events` 子树被排除（纯 push-from-main）。
- **GUI 界面**（`gui/`）是一个 Svelte 单页应用，负责设置页、桌面歌词、右键菜单、迷你播放器等所有辅助界面，通过 `gui://` 协议加载。菜单以透明无边框 BrowserWindow 形式呈现（Wayland 下使用全屏覆盖层方案）。
- **原生模块**（`modules/`）通过 napi-rs 为 Electron 主进程提供底层能力：SQLite 数据库（含中文拼音排序）、跨平台窗口工具（Linux 下深度集成 Wayland/X11 协议拦截、输入区域设置、窗口拖拽、光标捕获）、系统字体枚举、AV3A 音频解码，以及各平台系统集成（`dbus/` 通用 D-Bus 客户端 + MPRIS + 歌词服务、`nowplaying/`、`sys-win32/` Windows 媒体会话与定时关机）等；`audio-effect/` 则编译为 WebAssembly，供 `src/worklets/` 中的 AudioWorklet 使用。

### 关键概念

- **Pack 包**：网易的 `.ntpk` / `.pack` 资源格式，包含 HTML、JS、CSS、图片等 Orpheus 运行时资源。Open Orpheus 启动时自动从网易 CDN 下载，存放在 `{userData}/package/`。
- **自定义协议**：项目注册了三个特权 scheme —— `orpheus://`（Web 应用本体）、`gui://`（Svelte 辅助 UI）、`audio://`（音频流），均支持 Fetch API 和 CORS。
- **菜单渲染**：右键菜单使用 Electron BrowserWindow（无边框、透明、置顶）加载 `gui://frontend/menu` 路由。非 Wayland 环境使用定位弹窗；Wayland 下因协议限制，使用全屏透明覆盖层 + 光标捕获方案。

## 提交 Issue

Issue 是反馈 Bug、提出功能建议或讨论项目方向的主要渠道。提交前请先搜索现有 issue，避免重复。

### 报告 Bug

请尽量提供以下信息：

- **操作系统及版本**（如 Fedora 42、Windows 11）
- **桌面环境** （如果是 Linux 操作系统）
- **Open Orpheus 版本**
- **复现步骤**：能稳定复现的最小步骤
- **预期行为** vs **实际行为**
- **相关日志或截图**（如有）

> 请勿在 issue 中包含任何账号、密码或个人隐私信息。

### 功能建议

欢迎提出新功能的想法！请描述：

- 你希望实现什么效果
- 这个功能对哪些用户有帮助
- 你是否愿意参与实现

请注意，本项目的核心目标是**互操作性**，不会接受任何用于绕过广告、付费内容或 DRM 的功能。

## 提交 Pull Request

1. Fork 本仓库，并基于 `main` 分支创建你的分支（如 `feat/my-feature` 或 `fix/some-bug`）。
2. 完成修改后，确保代码可以正常构建和运行。
3. 提交 PR 时请简要描述改动内容及动机。
4. 如果你的 PR 关联了某个 issue，请在描述中用 `Closes #issue号` 关联。
5. 等待 review。维护者与 review AI 都可能提出修改建议，请保持耐心。如果你认为某条建议有误，或是没有必要修改，欢迎直接提出反对意见并说明理由。

### AI 辅助贡献

用 AI 起草代码、补测试、写文档都没问题。我们不要求你申报用了什么工具，也不会用「像不像 AI 写的」来判断一个 PR。

唯一的硬性要求是：**提交的每一行你都得能自己解释。** 答不出「没有这个改动会怎样」「谁会遇到」「怎么验证过」的 PR，会在 review 里停下；长期没有回应的，可能会被关闭。

具体标准、review 中的回答方式以及各类改动的前置讨论要求，见 [AI 辅助贡献政策](./docs/zh/AI_POLICY.md)。

### 关于 Codecov

本项目已为部分模块启用自动化测试（`pnpm test`，覆盖率报告见 `pnpm coverage`）。当前阶段 Codecov 的反馈仅供参考，不作硬性要求；不过如果你能为自己的改动补充测试用例，那自然是再好不过了！

端到端测试由 Playwright 驱动真实的应用（`pnpm e2e`），在 CI 中于 Linux 的 Xvfb 环境下运行。运行前需要先构建原生模块（`pnpm build:modules`）；由于它会启动真实应用，首次运行还会从网易 CDN 下载 Web 资源包。

### 代码风格

- TypeScript / JavaScript：主体代码由 [Oxlint](https://oxc.rs) 检查、[Oxfmt](https://oxc.rs) 格式化（配置见 `.oxlintrc.json`、`.oxfmtrc.json`），`gui/` 下的 SvelteKit 代码由 ESLint 检查（配置见 `gui/eslint.config.js`）。提交前请确保没有 lint 错误（`pnpm lint`），并且确保代码已格式化（`pnpm format`）。
- Rust：遵循标准 `rustfmt` 风格（`cargo fmt`）。
- 提交信息格式建议参考 [Conventional Commits](https://www.conventionalcommits.org/)。

## 开发环境搭建

如果你要参与开发，需要先准备好 Node 和 Rust（推荐 Node v24、Rust 1.99）。另外，请确保已添加 WebAssembly 编译目标并安装 `wasm-bindgen-cli`：

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli
```

根项目这边的工作流和普通的 Electron Forge 项目差不多，不过 Open Orpheus 自己有一些原生模块，所以还得多做几步配置。

下面的步骤默认使用 `pnpm` 作为 Node 的包管理器，我们不建议使用其他包管理器。

### 安装依赖

在根目录执行一次即可，pnpm workspace 会自动为所有包（包括原生模块）安装依赖：

```sh
pnpm install
```

### 构建模块

`modules` 文件夹里有几个 Open Orpheus 运行所需的原生模块。

在根目录执行：

```sh
pnpm build:modules # 构建所有模块（会同时构建 Rust 和 Node 代码）
```

### 启动开发模式

```sh
pnpm start
```

这会以开发模式启动 Electron 应用，支持热重载（renderer 部分）。
