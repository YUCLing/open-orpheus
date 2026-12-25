# Contributing to Open Orpheus

[中文版](../../CONTRIBUTING.md)

First off, thank you for taking the time to contribute to Open Orpheus! Whether it's filing a bug report, improving documentation, or submitting code, every contribution matters.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Project Overview](#project-overview)
- [Related Documents](#related-documents)
- [Submitting Issues](#submitting-issues)
- [Submitting Pull Requests](#submitting-pull-requests)
- [Development Setup](#development-setup)
- [Testing](#testing)
- [Packaging Locally](#packaging-locally)
- [Documentation and Translations](#documentation-and-translations)

## Code of Conduct

Please be kind and respectful in all interactions. We want Open Orpheus to be a welcoming community for everyone. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) for the full text.

## Project Overview

Open Orpheus is an Electron-based host for Netease Cloud Music's Orpheus browser runtime. It does not modify or reimplement the client logic — instead it provides a cross-platform runtime environment for the original Orpheus web application, with a focus on **interoperability**.

### Tech Stack

| Layer           | Technology                                                                           |
| --------------- | ------------------------------------------------------------------------------------ |
| App Shell       | Electron + Node                                                                      |
| Native Modules  | Rust (napi-rs); `audio-effect` compiles to WebAssembly, managed by a Cargo workspace |
| Renderer UI     | SvelteKit + Svelte + Tailwind CSS (`gui/`: settings, menus, desktop lyrics, …)       |
| Plugins         | `packages/plugin-api` (type SDK generated from the host) + built-in plugin packages  |
| Build Tools     | Electron Forge + Vite                                                                |
| Tests           | Vitest (unit), Playwright (E2E), cargo nextest (Rust)                                |
| Lint / Format   | oxlint (type-aware) + oxfmt; ESLint + svelte-check for `gui/`                        |
| Package Manager | pnpm workspace                                                                       |

### Directory Structure

```text
open-orpheus/
├── src/                        # Electron main process & preload
│   ├── main.ts                 # App entry: single-instance lock, privileged schemes, window bootstrap
│   ├── preload.ts              # NCM window preload entry (window.channel + plugin realm)
│   ├── main/                   # Main-process logic
│   │   ├── bridge/             # Per-window hub / mount wiring (register.ts only serves the av3a channel)
│   │   ├── calls/              # window.channel command handlers (NCM pages only)
│   │   ├── menu/               # Menus: AppMenu + backend/ (desktop window, Wayland popup/layer-shell/overlay) + surface/
│   │   ├── network/            # Request pipeline and interceptors
│   │   ├── packs/              # WebPack / SkinPack loaders
│   │   ├── playback/           # Playback controller and platform media-session adapters (MPRIS / SMTC / Now Playing)
│   │   ├── plugin/             # Plugin manager, loader, catalog and assets
│   │   ├── lyrics/ audio/ av3a/ cache/ database/ skin/ windows/ util/
│   │   └── ...                 # Protocols, crypto, download, tray, updates, shortcuts, settings, …
│   ├── preload/                # Preload-side code
│   │   ├── transports/         # IPC and main-world (window.__ooBridge) transports
│   │   ├── plugin/             # Plugin preload realm and loader
│   │   ├── calls/ backends/ av3a/
│   │   └── ...                 # Playback, music recognition, Yunxin IM, audio effects, channel
│   ├── shared/                 # Cross-process code
│   │   ├── bridge/             # Hub, ports, links, routes, endpoint, client
│   │   ├── contracts/          # Bridge contracts (*-api.ts)
│   │   ├── plugin/             # Realms, lifecycle, configuration
│   │   ├── settings/ types/
│   │   └── CallDispatcher.ts   # Command dispatch behind window.channel
│   ├── windows/                # Per-window preload entry points
│   ├── workers/                # Web Worker (AV3A decoding)
│   └── worklets/               # AudioWorklet processors
├── gui/                        # SvelteKit frontend, served over gui://frontend
│   └── src/
│       ├── routes/             # Settings SPA; (transparent)/ holds menus, desktop lyrics, mini player, …
│       └── lib/                # Bridge client, env, settings, component library
├── modules/                    # Rust native modules (napi-rs; audio-effect compiles to WASM)
│   └── database/ window/ ui/ av3a/ audio-effect/ dbus/ nowplaying/ sys-win32/
├── packages/                   # Workspace packages
│   ├── plugin-api/             # Plugin SDK (types + client; build output is not committed)
│   └── plugin-builtin-*/       # Built-in plugins (example is a git submodule)
├── tools/                      # Build tooling; see tools/README.md for the layout
│   └── config/ forge/ packaging/ registry/ scripts/ shared/
├── __test__/                   # Vitest unit tests + Playwright E2E (__test__/e2e)
├── assets/                     # Icons and screenshots
├── docs/                       # Documentation (zh is primary, en mirrors it)
├── data/                       # Development runtime data (package/, plugins/, logs/, userdata/, …)
└── patches/                    # Dependency patches
```

### Architecture Overview

```mermaid
flowchart TB
    subgraph R["Renderer"]
        ncm["NCM Orpheus Web App<br/>orpheus://"]
        gui["GUI windows<br/>gui://frontend"]
        surface["window.__ooBridge"]
    end

    subgraph P["Preload"]
        mwb["MainWorldBridge"]
        ipc["IpcRendererBridge"]
        plugin["Plugin realm loader"]
    end

    subgraph M["Main process"]
        hub["Hub<br/>mounts + links"]
        feat["Windows / menus / network / packs / playback / plugins …"]
    end

    subgraph N["Rust native modules"]
        native["napi-rs addons + audio-effect.wasm"]
    end

    ncm --> surface
    gui --> surface
    surface --> mwb --> ipc --> hub
    hub --> feat --> native
    plugin -.->|publishes main-world routes| surface
```

- **Main process** (`src/main/`) is the control center: window lifecycle, privileged schemes such as `orpheus://`, the request pipeline, pack loading, tray and updates, and the per-window bridge mounts.
- **Preload** carries two transports: `IpcRendererBridge` towards the main process and `MainWorldBridge` towards the renderer's main world, which installs the document's single `window.__ooBridge`; plugin preload realms run here too.
- **Bridge** (`src/shared/bridge` + `src/main/bridge` + `src/preload/transports`) gives each window its own hub and exposes contracts to the renderer through a route table. Contracts live in `src/shared/contracts/`, and the GUI consumes them via `getBridge<T>(route)`. The full design — frames, routing and links, lifecycle, error codes, security model — is in the [internal document](./internal/bridge.md); this section only tells you where things live.
- **GUI** (`gui/`) is a SvelteKit SPA covering settings, menus, desktop lyrics, the mini player, plugin management and the rest of the auxiliary UI; Forge bundles it and it is loaded over `gui://`.
- **Native modules and workers**: `modules/` provides SQLite (with pinyin collation), window and Wayland/X11 integration, font enumeration, AV3A decoding and per-platform media sessions through napi-rs; `audio-effect` compiles to WASM for the AudioWorklet in `src/worklets/`, and AV3A decoding also runs in a Web Worker under `src/workers/`.
- **Plugins**: `packages/plugin-api` generates the type SDK from the host sources, plugins run per realm (main / preload / plugin-manager), and the registry is generated at build time by Vite virtual modules (`virtual:open-orpheus/registry/*`).

> Don't mix the two: `window.channel` + `CallDispatcher` (`src/main/calls/`, `src/preload/calls/`) is the API surface of Netease's own web app, not an extension point of this project — don't add commands to it. `src/main/bridge/register.ts` is only used for the `av3a` contract (the NCM window's preload invokes it directly over `ipcRenderer.invoke`). New host features always belong on the bridge.

### Key Concepts

- **Pack files**: Netease's `.ntpk` / `.pack` resource format, containing HTML, JS, CSS, images and other Orpheus runtime assets. If they are missing, the first launch downloads them from Netease's CDN; development keeps them in `data/package/`, packaged builds in `{userData}/package/`. When placing them by hand, mind the nested `package/package/` layout (see the [README](./README.md)).
- **Privileged schemes**: `orpheus://` (the web app itself), `gui://` (GUI and skin assets), `audio://` (audio streams) and `assets://` (plugin asset scripts), all with Fetch API and CORS support.
- **Menus**: driven by `AppMenu`, which picks a backend from the environment — a transparent frameless desktop window outside Wayland; on Wayland, a native popup first, then layer-shell (protocol version ≥ 4), then a fullscreen overlay as the last resort. Surfaces are pooled and reused.
- **Media sessions**: `src/main/playback/` holds the shared controller, with MPRIS (Linux), SMTC (Windows) and Now Playing (macOS) adapters attached per platform.
- **Data directory**: `data/` inside the repository during development (override with `OPEN_ORPHEUS_CUSTOM_DATA_DIR`), and Electron's userData once packaged; logs live in its `logs/` subdirectory.

## Related Documents

- [Bridge internals](./internal/bridge.md)
- [Plugin development](./PLUGIN_DEVELOPMENT.md)
- [D-Bus services](./DBUS_SERVICES.md)
- [Wayland window rules](../zh/WM_RULES.md) (Chinese only)
- [Logging configuration](./LOGGING.md)
- [Build tooling layout](../../tools/README.md)

## Submitting Issues

Issues are the main channel for reporting bugs, suggesting features, and discussing the project's direction. Before opening a new issue, please search existing ones to avoid duplicates.

### Reporting Bugs

Please include as much of the following as possible:

- **OS and version** (e.g. Fedora 42, Windows 11)
- **Desktop environment** (if on Linux)
- **Open Orpheus version**
- **Steps to reproduce** — the minimal steps that reliably trigger the issue
- **Expected behavior** vs **actual behavior**
- **Relevant logs or screenshots** (if applicable). In development logs are under `data/logs/`; packaged builds use `{userData}/logs/`.

> Do not include account credentials or any private information in issues.

### Feature Requests

Ideas for new features are welcome! Please describe:

- What you'd like to see
- Who would benefit from it
- Whether you'd be willing to help implement it

Note that the core goal of this project is **interoperability**. Features intended to bypass ads, paid content, or DRM will not be accepted.

## Submitting Pull Requests

1. Fork the repository and create your branch from `main` (e.g. `feat/my-feature` or `fix/some-bug`).
2. Make your changes, verify the project builds and runs, and pass the [pre-submit checklist](#pre-submit-checklist).
3. Write a clear PR description explaining what you changed and why.
4. If your PR addresses an issue, reference it with `Closes #issue-number` in the description.
5. Submit and wait for review. Both maintainers and the review AI may request changes — please be patient. If you believe a suggestion is wrong or unnecessary, feel free to push back and explain your reasoning.

### Pre-submit Checklist

CI runs more than `pnpm lint`, so it is worth running all of these locally:

| Scope           | Command                                                                | Notes                                                                        |
| --------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| All lint        | `pnpm lint`                                                            | `lint:oxlint` + `lint:gui` (ESLint + `svelte-check`)                         |
| Type-aware lint | `pnpm lint:oxlint`                                                     | oxlint runs with `typeAware` / `typeCheck`; it type-checks the main codebase |
| Formatting      | `pnpm format:check`                                                    | oxfmt; `pnpm format` rewrites files                                          |
| Plugin types    | `pnpm check:plugins`                                                   | requires `pnpm build:plugin-api` first                                       |
| Rust formatting | `cargo fmt --all -- --check`                                           |                                                                              |
| Rust lint       | `cargo clippy --workspace --all-targets --all-features -- -D warnings` | CI runs this on Linux, macOS and Windows                                     |
| Unit tests      | `pnpm test`                                                            | see [Testing](#testing)                                                      |
| Native tests    | `pnpm build:native-tests && pnpm test:native`                          | specs live in `modules/*/__test__`, see [Testing](#testing)                  |

### Code Style

- TypeScript / JavaScript: The main codebase is linted with [Oxlint](https://oxc.rs) and formatted with [Oxfmt](https://oxc.rs) (config: `.oxlintrc.json`, `.oxfmtrc.json`), while the SvelteKit code under `gui/` is checked with ESLint and `svelte-check` (config: `gui/eslint.config.js`).
- Rust: Follow standard `rustfmt` style and keep `clippy -D warnings` clean.
- Commit messages should be in English. The [Conventional Commits](https://www.conventionalcommits.org/) format is recommended.

### AI-Assisted Contributions

Using AI to draft code, write tests, or improve docs is fine. We don't ask you to declare which tools you used, and we don't judge a pull request by whether it "looks AI-written."

The one hard requirement: **you understand what your changes do and why they are needed.** You don't have to understand every line of code, but you must be able to explain the behavior your changes introduce and the problem they solve. A pull request that cannot answer "what breaks without this," "who runs into it," or "how did you verify it" will stall in review — and may be closed if it goes quiet.

See the [AI-Assisted Contribution Policy](./AI_POLICY.md) for the full standard, how to answer in review, and when to discuss scope first.

### Codecov

Unit tests, E2E and Rust tests all upload their test results to Codecov; coverage comes from the unit and Rust suites only — the E2E job uploads no coverage, so new E2E cases do not count towards it. At this stage the feedback is `informational` only and does not gate a merge — but adding unit tests for your changes is always appreciated!

## Development Setup

### Requirements

| Component        | Requirement                               | Notes                                                |
| ---------------- | ----------------------------------------- | ---------------------------------------------------- |
| Node.js          | follows the Electron dependency           | see `engines` in `package.json`                      |
| pnpm             | pinned by `packageManager`                | corepack is recommended so it switches automatically |
| Rust             | whatever `tools/config/toolchain.ts` pins | CI and packaging both use that version               |
| wasm-bindgen-cli | must match `wasm-bindgen` in `Cargo.toml` | a mismatch breaks the `audio-effect` build           |
| wasm32 target    | `wasm32-unknown-unknown`                  | required to build `audio-effect`                     |

```sh
rustup target add wasm32-unknown-unknown
# take the version from wasm-bindgen in Cargo.toml
cargo install wasm-bindgen-cli --version <version>
```

> When you bump `wasm-bindgen` in `Cargo.toml`, install the matching CLI version (CI reads the version from `Cargo.toml`).

In the following steps, `pnpm` will be used as Node's package manager. Other package managers are not recommended.

### Getting the Code

`packages/plugin-builtin-example-plugin` is a git submodule (a separate repository) and has to be cloned too:

```sh
git clone --recurse-submodules https://github.com/YUCLing/open-orpheus.git
cd open-orpheus
```

If you already cloned the repository:

```sh
git submodule update --init --recursive
```

> Without the submodule, `pnpm install --frozen-lockfile` fails outright because the lockfile no longer matches the workspace package list (`ERR_PNPM_OUTDATED_LOCKFILE`).

### Install Dependencies

Run this once at the root — pnpm workspaces will install dependencies for all packages including native modules:

```sh
pnpm install
```

### Build the Plugin API

```sh
pnpm build:plugin-api
```

This generates `packages/plugin-api/dist` from the host sources (the output is not committed). Plugin type-checking (`pnpm check:plugins`) and built-in plugin bundling both depend on it. If you skip this, `pnpm start` still launches, but the built-in plugins' configuration scripts are bundled with an unresolvable bare specifier and you get an `UNRESOLVED_IMPORT` warning.

### Build Native Modules

Inside `modules` folder, there are a few native modules that Open Orpheus requires to run. Run from the root directory:

```sh
pnpm build:modules
```

This runs each module's `build` script: the napi-rs addons (Rust compilation plus binding generation) and the `audio-effect` WASM. Modules whose `os` field does not match the current platform are skipped, and napi builds run one at a time so they do not contend for the cross toolchain cache.

### Start Development Mode

```sh
pnpm start
```

- `gui/` gets Vite HMR; main-process and preload changes are rebuilt and may require an app restart.
- The first launch finds no web pack and opens the package-download window to fetch it from Netease's CDN (network required). Development data lives in `data/` (`data/package`, `data/plugins`, `data/logs`, …).
- Built-in plugins are built automatically on startup (`build:plugins`); no manual step is needed.
- Only one instance can run at a time: if an instance is already running, a new one exits immediately. Set `OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE=1` when you need several at once.

## Testing

### Unit Tests

```sh
pnpm test          # Vitest
pnpm coverage      # with coverage
```

Specs live in `__test__/` and mirror the layout of `src/`. Some of them load the native modules, so [build the native modules](#build-native-modules) first.

### Native Module Tests

```sh
pnpm build:native-tests   # builds the N-API modules in the dev profile
pnpm test:native          # Vitest, runs the integration specs in modules/*/__test__
dbus-run-session -- pnpm test:native   # when you need the D-Bus integration specs
```

The specs load the compiled `.node` addon, so build it first. `build:native-tests` produces a debug build; `pnpm build:modules` restores the release build. The D-Bus specs skip automatically when no session bus is available.

You can also collect Rust coverage for the native modules (requires `cargo-llvm-cov` and `llvm-tools-preview`):

```sh
pnpm coverage:native   # writes coverage/native/lcov.info
```

It rebuilds the addons with coverage instrumentation and runs the native suite; on Linux the D-Bus specs run under a session bus automatically. CI uploads each platform's lcov next to the `cargo llvm-cov nextest` report under Codecov's `rust` flag.

### End-to-end Tests

```sh
pnpm e2e
```

Playwright drives the real application, packaging it with Electron Forge first — so [build the plugin API](#build-the-plugin-api) and [build the native modules](#build-native-modules) beforehand.

- On Linux you also need Electron's system libraries and a virtual display: `pnpm exec playwright install-deps chromium`, then run it under `xvfb-run` (as CI does).
- The first run downloads Netease's installer to obtain the required resources. Point `OPEN_ORPHEUS_E2E_PACKAGE_FILE` at an existing copy, or set `USE_DEV_DATA_PACKAGE=1` to reuse `data/package`.

### Rust Tests

```sh
cargo nextest run --workspace   # requires cargo-nextest
# or
cargo test --workspace
```

CI runs `cargo llvm-cov nextest --workspace --locked --profile ci`, which produces both the JUnit report and coverage.

## Packaging Locally

- `pnpm package` only packages the app directory; `pnpm make` produces installers through the Forge makers.
- On Linux you can also build source packages directly: `pnpm packaging source --intent deb-src|srpm --toolchain vendor`.
- The Flatpak manifest is generated by `pnpm packaging flathub`, and CI builds and lints it for real. Besides `flatpak` and `flatpak-builder`, the script `execFile`s two generators from [flatpak-builder-tools](https://github.com/flatpak/flatpak-builder-tools) and fails at the generation step if either is missing:
  - `flatpak-node-generator`: `pip3 install --user <flatpak-builder-tools>/node`;
  - `flatpak-cargo-generator`: run the repository's `cargo/flatpak-cargo-generator.py` with poetry and put an entry point on `PATH` (CI's wrapper is in the Flatpak job in `.github/workflows/test.yml`).
- Maintainers bump versions through the Release workflow, so please don't change the version in `package.json` in a PR (`packages/plugin-api` must always match the root project version).

## Documentation and Translations

- Chinese is the primary language (root `README.md`, `CONTRIBUTING.md`, `docs/zh/`), and English mirrors it under the same paths in `docs/en/`.
- When you change a Chinese document, update the English one too; `CONTRIBUTING.md` and `docs/en/CONTRIBUTING.md` must always change together.
- Internal design documents live in `docs/zh/internal/` (e.g. the bridge design), and the build tooling conventions are documented in `tools/README.md`.
