# 参与贡献 Open Orpheus

[English Version](docs/en/CONTRIBUTING.md)

首先，感谢你愿意花时间为 Open Orpheus 做贡献！不论是提交 issue、改进文档还是贡献代码，每一份帮助都十分珍贵。

## 目录

- [行为准则](#行为准则)
- [项目概览](#项目概览)
- [相关文档](#相关文档)
- [提交 Issue](#提交-issue)
- [提交 Pull Request](#提交-pull-request)
- [开发环境搭建](#开发环境搭建)
- [测试](#测试)
- [本地打包](#本地打包)
- [文档与翻译](#文档与翻译)

## 行为准则

请保持友好、包容的交流态度。我们希望 Open Orpheus 对所有人都是一个友好的开源社区。详见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

## 项目概览

Open Orpheus 是一个基于 Electron 打造的网易云音乐 Orpheus 浏览器宿主。它并不篡改或重新实现客户端逻辑，而是为原版 Orpheus Web 应用提供一个跨平台的运行环境，重点关注**互操作性**。

### 技术栈

| 层级     | 技术                                                                        |
| -------- | --------------------------------------------------------------------------- |
| 应用壳   | Electron + Node                                                             |
| 原生模块 | Rust（napi-rs），`audio-effect` 编译为 WebAssembly，由 Cargo workspace 管理 |
| 渲染界面 | SvelteKit + Svelte + Tailwind CSS（`gui/`，设置页、菜单、桌面歌词等）       |
| 插件     | `packages/plugin-api`（由宿主生成的类型 SDK）+ 内置插件包（tsdown 打包）    |
| 构建工具 | Electron Forge + Vite                                                       |
| 测试     | Vitest（单元）、Playwright（E2E）、cargo nextest（Rust）                    |
| 代码检查 | oxlint（type-aware）+ oxfmt；`gui/` 使用 ESLint + svelte-check              |
| 包管理   | pnpm workspace                                                              |

### 目录结构

```text
open-orpheus/
├── src/                        # Electron 主进程 & preload
│   ├── main.ts                 # 应用入口：单实例锁、特权协议注册、窗口启动
│   ├── preload.ts              # NCM 窗口 preload 入口（window.channel + 插件 realm）
│   ├── main/                   # 主进程逻辑
│   │   ├── bridge/             # 每个窗口的 hub / mount 装配（register.ts 仅服务 av3a 通道）
│   │   ├── calls/              # window.channel 命令处理器（NCM 页面专用）
│   │   ├── menu/               # 菜单：AppMenu + backend/（桌面窗口、Wayland 弹窗/层壳/覆盖层）+ surface/
│   │   ├── network/            # 请求管线与拦截器
│   │   ├── packs/              # WebPack / SkinPack 加载
│   │   ├── playback/           # 播放控制器与各平台媒体会话适配（MPRIS / SMTC / Now Playing）
│   │   ├── plugin/             # 插件管理、加载、目录与资源
│   │   ├── lyrics/ audio/ av3a/ cache/ database/ skin/ windows/ util/
│   │   └── ...                 # 协议、加解密、下载、托盘、更新、快捷键、设置等
│   ├── preload/                # preload 侧
│   │   ├── transports/         # IPC 与 main-world（window.__ooBridge）传输层
│   │   ├── plugin/             # 插件 preload realm 与加载器
│   │   ├── calls/ backends/ av3a/
│   │   └── ...                 # 播放、听歌识曲、云信 IM、音效、channel
│   ├── shared/                 # 跨进程共享
│   │   ├── bridge/             # hub、port、link、路由、endpoint、client
│   │   ├── contracts/          # Bridge 契约（*-api.ts）
│   │   ├── plugin/             # realm、生命周期、配置
│   │   ├── settings/ types/
│   │   └── CallDispatcher.ts   # window.channel 的命令分发
│   ├── windows/                # 各 GUI 窗口的 preload 入口
│   ├── workers/                # Web Worker（AV3A 解码）
│   └── worklets/               # AudioWorklet 处理器
├── gui/                        # SvelteKit 前端，经 gui://frontend 加载
│   └── src/
│       ├── routes/             # 设置 SPA；(transparent)/ 下为菜单、桌面歌词、迷你播放器等
│       └── lib/                # bridge 客户端、env、settings、组件库
├── modules/                    # Rust 原生模块（napi-rs；audio-effect 编译为 WASM）
│   └── database/ window/ ui/ av3a/ audio-effect/ dbus/ nowplaying/ sys-win32/
├── packages/                   # workspace 包
│   ├── plugin-api/             # 插件 SDK（类型 + client，构建产物不入库）
│   └── plugin-builtin-*/       # 内置插件（example 为 git 子模块）
├── tools/                      # 构建工具，布局见 tools/README.md
│   └── config/ forge/ packaging/ registry/ scripts/ shared/
├── __test__/                   # Vitest 单元测试 + Playwright E2E（__test__/e2e）
├── assets/                     # 图标与截图
├── docs/                       # 文档（zh 为主，en 镜像）
├── data/                       # 开发运行时数据（package/、plugins/、logs/、userdata/…）
└── patches/                    # 依赖补丁
```

### 架构鸟瞰

```mermaid
flowchart TB
    subgraph R["Renderer"]
        ncm["NCM Orpheus Web App<br/>orpheus://"]
        gui["GUI 窗口<br/>gui://frontend"]
        surface["window.__ooBridge"]
    end

    subgraph P["Preload"]
        mwb["MainWorldBridge"]
        ipc["IpcRendererBridge"]
        plugin["插件 realm 加载器"]
    end

    subgraph M["主进程"]
        hub["Hub<br/>mounts + links"]
        feat["窗口 / 菜单 / 网络 / Pack / 播放 / 插件 …"]
    end

    subgraph N["Rust 原生模块"]
        native["napi-rs 模块 + audio-effect.wasm"]
    end

    ncm --> surface
    gui --> surface
    surface --> mwb --> ipc --> hub
    hub --> feat --> native
    plugin -.->|发布 main-world 路由| surface
```

- **主进程**（`src/main/`）是控制中心：窗口生命周期、`orpheus://` 等特权协议、网络请求管线、Pack 加载、托盘与更新，以及为每个窗口装配 Bridge mount。
- **Preload** 有两层传输：`IpcRendererBridge` 面向主进程，`MainWorldBridge` 面向渲染进程主世界并安装文档内唯一的 `window.__ooBridge`；插件的 preload realm 也在这里运行。
- **Bridge**（`src/shared/bridge` + `src/main/bridge` + `src/preload/transports`）按窗口划 hub，用路由表把契约挂载暴露给渲染进程；契约在 `src/shared/contracts/`，GUI 侧通过 `getBridge<T>(route)` 消费。完整设计——帧格式、路由与链路、生命周期、错误码、安全模型——见[内部文档](./docs/zh/internal/bridge.md)，这里只做定位。
- **GUI**（`gui/`）是 SvelteKit 单页应用，负责设置页、菜单、桌面歌词、迷你播放器、插件管理等所有辅助界面，由 Forge 打包后经 `gui://` 加载。
- **原生模块与工作线程**：`modules/` 通过 napi-rs 提供 SQLite（含拼音排序）、窗口与 Wayland/X11 集成、字体枚举、AV3A 解码、各平台媒体会话；`audio-effect` 编译为 WASM 供 `src/worklets/` 的 AudioWorklet 使用，AV3A 解码还用到 `src/workers/` 的 Web Worker。
- **插件**：`packages/plugin-api` 由宿主源码生成类型 SDK，插件按 realm（main / preload / plugin-manager）运行；构建时由 Vite 虚拟模块（`virtual:open-orpheus/registry/*`）生成 registry。

> 两套通道别混用：`window.channel` + `CallDispatcher`（`src/main/calls/`、`src/preload/calls/`）是 NCM 页面自己的 API 面，服务于网易那套 Web 应用，不是本项目的扩展点——不要往里面加命令。`src/main/bridge/register.ts` 只用于 `av3a` 契约（NCM 窗口的 preload 直接 `ipcRenderer.invoke`）。新的宿主功能一律走 Bridge。

### 关键概念

- **Pack 包**：网易的 `.ntpk` / `.pack` 资源格式，包含 HTML、JS、CSS、图片等 Orpheus 运行时资源。首次启动时若缺失会自动从网易 CDN 下载；开发模式存放在 `data/package/`，打包后是 `{userData}/package/`。手动放置时注意 `package/package/` 的嵌套层级（见 [README](./README.md)）。
- **特权协议**：`orpheus://`（Web 应用本体）、`gui://`（GUI 与皮肤资源）、`audio://`（音频流）、`assets://`（插件资源脚本），均支持 Fetch API 与 CORS。
- **菜单**：由 `AppMenu` 驱动，按环境挑选后端——非 Wayland 使用透明无边框桌面窗口；Wayland 下优先原生弹窗，其次 layer-shell（协议版本 ≥ 4），最后退化为全屏覆盖层，surface 池化复用。
- **播放会话**：`src/main/playback/` 统一控制器，按平台挂 MPRIS（Linux）、SMTC（Windows）、Now Playing（macOS）适配器。
- **数据目录**：开发时是仓库下的 `data/`（可用 `OPEN_ORPHEUS_CUSTOM_DATA_DIR` 覆盖），打包后是 Electron 的 userData；日志在 `logs/` 子目录。

## 相关文档

- [内部桥接设计](./docs/zh/internal/bridge.md)
- [插件开发](./docs/zh/PLUGIN_DEVELOPMENT.md)
- [D-Bus 服务](./docs/zh/DBUS_SERVICES.md)
- [Wayland 窗口规则](./docs/zh/WM_RULES.md)
- [日志配置（英文）](./docs/en/LOGGING.md)
- [构建工具布局](./tools/README.md)

## 提交 Issue

Issue 是反馈 Bug、提出功能建议或讨论项目方向的主要渠道。提交前请先搜索现有 issue，避免重复。

### 报告 Bug

请尽量提供以下信息：

- **操作系统及版本**（如 Fedora 42、Windows 11）
- **桌面环境**（如果是 Linux 操作系统）
- **Open Orpheus 版本**
- **复现步骤**：能稳定复现的最小步骤
- **预期行为** vs **实际行为**
- **相关日志或截图**（如有）。开发模式下日志在 `data/logs/`，打包后位于 `{userData}/logs/`。

> 请勿在 issue 中包含任何账号、密码或个人隐私信息。

### 功能建议

欢迎提出新功能的想法！请描述：

- 你希望实现什么效果
- 这个功能对哪些用户有帮助
- 你是否愿意参与实现

请注意，本项目的核心目标是**互操作性**，不会接受任何用于绕过广告、付费内容或 DRM 的功能。

## 提交 Pull Request

1. Fork 本仓库，并基于 `main` 分支创建你的分支（如 `feat/my-feature` 或 `fix/some-bug`）。
2. 完成修改后，确保代码可以正常构建和运行，并已通过下文的[提交前自检](#提交前自检)。
3. 提交 PR 时请简要描述改动内容及动机。
4. 如果你的 PR 关联了某个 issue，请在描述中用 `Closes #issue号` 关联。
5. 等待 review。维护者与 review AI 都可能提出修改建议，请保持耐心。如果你认为某条建议有误，或是没有必要修改，欢迎直接提出反对意见并说明理由。

### 提交前自检

CI 跑的东西比 `pnpm lint` 多，下面这些命令建议都在本地过一遍：

| 范围         | 命令                                                                   | 备注                                                              |
| ------------ | ---------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 全部 lint    | `pnpm lint`                                                            | `lint:oxlint` + `lint:gui`（ESLint + `svelte-check`）             |
| 类型感知检查 | `pnpm lint:oxlint`                                                     | oxlint 开启了 `typeAware` / `typeCheck`，主代码的类型检查由它承担 |
| 格式         | `pnpm format:check`                                                    | oxfmt（`pnpm format` 直接改写）                                   |
| 插件类型     | `pnpm check:plugins`                                                   | 需要先执行 `pnpm build:plugin-api`                                |
| Rust 格式    | `cargo fmt --all -- --check`                                           |                                                                   |
| Rust lint    | `cargo clippy --workspace --all-targets --all-features -- -D warnings` | CI 在 Linux / macOS / Windows 三个平台都跑                        |
| 单元测试     | `pnpm test`                                                            | 见[测试](#测试)                                                   |
| 原生模块测试 | `pnpm build:native-tests && pnpm test:native`                          | 用例位于 `modules/*/__test__`，见[测试](#测试)                    |

### 代码风格

- TypeScript / JavaScript：主体代码由 [Oxlint](https://oxc.rs) 检查、[Oxfmt](https://oxc.rs) 格式化（配置见 `.oxlintrc.json`、`.oxfmtrc.json`）；`gui/` 下的 SvelteKit 代码由 ESLint 与 `svelte-check` 检查（配置见 `gui/eslint.config.js`）。
- Rust：遵循标准 `rustfmt` 风格，并确保 `clippy -D warnings` 通过。
- 提交信息请使用英文，格式参考 [Conventional Commits](https://www.conventionalcommits.org/)。

### AI 辅助贡献

用 AI 起草代码、补测试、写文档都没问题。我们不要求你申报用了什么工具，也不会用「像不像 AI 写的」来判断一个 PR。

唯一的硬性要求是：**你理解提交的改动做了什么、为什么需要它。** 你不必逐行理解代码，但要能说清改动引入的行为和解决的问题。答不出「没有这个改动会怎样」「谁会遇到」「怎么验证过」的 PR，会在 review 里停下；长期没有回应的，可能会被关闭。

具体标准、review 中的回答方式以及各类改动的前置讨论要求，见 [AI 辅助贡献政策](./docs/zh/AI_POLICY.md)。

### 关于 Codecov

单元测试、E2E 与 Rust 测试都会把测试结果上传到 Codecov；覆盖率只有单元测试与 Rust 测试提供，E2E 不上传覆盖率，所以新增的 E2E 用例不会计入覆盖率。当前阶段 Codecov 的反馈仅供参考（`informational`），不作合并门槛；不过如果你能为自己的改动补充单元测试，那自然是再好不过了。

## 开发环境搭建

### 环境要求

| 组件             | 要求                                       | 说明                                   |
| ---------------- | ------------------------------------------ | -------------------------------------- |
| Node.js          | 跟随 Electron 依赖                         | 见 `package.json` 的 `engines`         |
| pnpm             | 由 `packageManager` 固定                   | 推荐用 corepack 自动切换               |
| Rust             | 以 `tools/config/toolchain.ts` 为准        | CI 与打包流程都用这个版本              |
| wasm-bindgen-cli | 必须与 `Cargo.toml` 中 `wasm-bindgen` 一致 | 版本不一致会让 `audio-effect` 构建失败 |
| wasm32 目标      | `wasm32-unknown-unknown`                   | 构建 `audio-effect` 需要               |

```sh
rustup target add wasm32-unknown-unknown
# 版本取 Cargo.toml 里 wasm-bindgen 的值
cargo install wasm-bindgen-cli --version <version>
```

> 升级 `Cargo.toml` 里的 `wasm-bindgen` 时，记得同步安装对应版本的 CLI（CI 会从 `Cargo.toml` 读取版本）。

下面的步骤默认使用 `pnpm` 作为 Node 的包管理器，我们不建议使用其他包管理器。

### 获取代码

`packages/plugin-builtin-example-plugin` 是一个 git 子模块（独立仓库），必须一起拉取：

```sh
git clone --recurse-submodules https://github.com/YUCLing/open-orpheus.git
cd open-orpheus
```

已经 clone 过的话，补一条：

```sh
git submodule update --init --recursive
```

> 缺少子模块时，`pnpm install --frozen-lockfile` 会因为 lockfile 与 workspace 包列表不一致而直接失败（`ERR_PNPM_OUTDATED_LOCKFILE`）。

### 安装依赖

在根目录执行一次即可，pnpm workspace 会自动为所有包（包括原生模块）安装依赖：

```sh
pnpm install
```

### 生成插件 API

```sh
pnpm build:plugin-api
```

这一步从宿主源码生成 `packages/plugin-api/dist`（不入库）。插件的类型检查（`pnpm check:plugins`）与内置插件打包都依赖它；如果跳过，`pnpm start` 仍然能启动，但内置插件的配置脚本会带着解析不了的裸模块名，控制台出现 `UNRESOLVED_IMPORT` 警告。

### 构建原生模块

`modules/` 里是 Open Orpheus 运行所需的原生模块。在根目录执行：

```sh
pnpm build:modules
```

该命令逐个执行各模块的 `build` 脚本：napi-rs 原生模块（Rust 编译并生成绑定）与 `audio-effect` 的 WASM。`os` 字段不匹配当前平台的模块会被自动跳过，napi 构建串行执行以避免争抢交叉工具链缓存。

### 启动开发模式

```sh
pnpm start
```

- `gui/` 走 Vite 热更新；主进程与 preload 的改动会重新构建，必要时重启应用。
- 首次启动会因为缺少 Web 资源包而打开资源下载窗口，从网易 CDN 拉取（需要联网）。开发数据都在 `data/`（`data/package`、`data/plugins`、`data/logs` 等）。
- 内置插件会在启动时自动构建（`build:plugins`），不需要手动执行。
- 同一时间只允许一个实例：已有实例在运行时，新实例会直接退出。需要并行调试多个实例时，设置 `OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE=1`。

## 测试

### 单元测试

```sh
pnpm test          # Vitest
pnpm coverage      # 带覆盖率
```

用例位于 `__test__/`，目录结构与 `src/` 对应。部分用例会加载原生模块，请先完成[构建原生模块](#构建原生模块)。

### 原生模块测试

```sh
pnpm build:native-tests   # 以 dev profile 构建各 N-API 模块，产物写入模块目录
pnpm test:native          # Vitest，运行 modules/*/__test__ 下的集成用例
dbus-run-session -- pnpm test:native   # 需要 D-Bus 集成用例时
```

用例直接加载编译后的 `.node` 插件，所以必须先构建。`build:native-tests` 产出 debug 构建；`pnpm build:modules` 可恢复发布构建。没有 session bus 时 D-Bus 用例会自动跳过。

也可以收集原生模块的 Rust 覆盖率（需要 `cargo-llvm-cov` 与 `llvm-tools-preview`）：

```sh
pnpm coverage:native   # 生成 coverage/native/lcov.info
```

该命令会以插桩方式重新构建 addon 并运行原生用例；Linux 下会自动在 session bus 中运行 D-Bus 用例。CI 会把各平台的 lcov 与 `cargo llvm-cov nextest` 的报告一起上传到 Codecov 的 `rust` flag。

### 端到端测试

```sh
pnpm e2e
```

Playwright 驱动真实应用，运行前会先用 Electron Forge 打包，因此需要先完成[生成插件 API](#生成插件-api)与[构建原生模块](#构建原生模块)。

- Linux 上还需要 Electron 的系统依赖与虚拟显示：`pnpm exec playwright install-deps chromium`，并用 `xvfb-run` 运行（CI 即如此）。
- 首次运行会下载网易安装包以取得所需资源。已有本地副本时可用 `OPEN_ORPHEUS_E2E_PACKAGE_FILE` 指向它；已有 `data/package` 时设置 `USE_DEV_DATA_PACKAGE=1` 可直接复用。

### Rust 测试

```sh
cargo nextest run --workspace   # 需要 cargo-nextest
# 或
cargo test --workspace
```

CI 使用 `cargo llvm-cov nextest --workspace --locked --profile ci`，同时产出 JUnit 报告与覆盖率。

## 本地打包

- `pnpm package`：只打包应用目录；`pnpm make`：通过 Forge maker 生成各平台产物。
- Linux 还可以产出源码包：`pnpm packaging source --intent deb-src|srpm --toolchain vendor`。
- Flatpak 清单由 `pnpm packaging flathub` 生成，生成后 CI 会实际构建并 lint。除了 `flatpak` 与 `flatpak-builder`，脚本还会通过 `execFile` 调用 [flatpak-builder-tools](https://github.com/flatpak/flatpak-builder-tools) 提供的两个生成器，缺任何一个都会在生成阶段失败：
  - `flatpak-node-generator`：`pip3 install --user <flatpak-builder-tools>/node`；
  - `flatpak-cargo-generator`：用 poetry 运行该仓库的 `cargo/flatpak-cargo-generator.py`，并把入口放进 `PATH`（CI 的包装脚本见 `.github/workflows/test.yml` 的 Flatpak job）。
- 版本号由维护者通过 Release workflow 统一提升，PR 里请不要改 `package.json` 的版本（`packages/plugin-api` 的版本必须与根项目一致）。

## 文档与翻译

- 中文文档是主版本（根目录 `README.md`、`CONTRIBUTING.md`、`docs/zh/`），英文在 `docs/en/` 的对应路径下镜像。
- 改动中文文档时请同步英文；`CONTRIBUTING.md` 与 `docs/en/CONTRIBUTING.md` 必须成对更新。
- 内部设计文档放在 `docs/zh/internal/`（如桥接设计），构建工具的目录约定见 `tools/README.md`。
