# Linux packaging

One typed plan, rendered into each format's own build metadata — inlined into
`debian/rules`, the RPM spec, and the Flathub manifest — then executed by the
standard package tools. No format receives a generated script.

## Commands

```sh
pnpm packaging plan [--render]
pnpm packaging release [--arch amd64|arm64] [--format deb|rpm|appimage|flatpak]
pnpm packaging source --intent deb-src|srpm --toolchain vendor|network|system \
  [--node|--rust|--wasm|--pnpm vendor|network|system|none]
pnpm packaging flathub
```

`--toolchain` names a preset that sets all four tools; a `--node/--rust/--wasm/
--pnpm` flag overrides one of them (the offline install follows the pnpm
source, and vendored tools still need the vendor tree). Flathub's module is
such a mix: Node from the SDK, Rust, pnpm, wasm-bindgen and Binaryen from the
manifest, and the pinned Electron runtime, which no package store carries.

`release` builds all four formats for the host architecture unless `--arch`
names one (packaging never cross-builds, so a different one is rejected), and
all four formats unless `--format` is given. `source` defaults to `--toolchain vendor`, which embeds both `amd64` and
`arm64` toolchains and produces an offline source package. `network` and
`system` are explicit alternatives; `deb-src + network` is not usable on
Launchpad. `network` installs wasm-bindgen from crates.io but takes `wasm-opt`
from the distribution's `binaryen` package, because Binaryen's release archives
are per-architecture and a source package is built once per architecture.

## Workdirs

All intermediates live under `out/.work/<job>-XXXXXX`. The source cache is
`out/.cache/packaging`; final artifacts are `out/make/...`. No OS temp, no
committed generated files, no source lock.

An output directory under `out/` is emptied before it is written, so a re-run
never leaves a stale manifest, tarball, or package next to the new one;
`--no-clean` keeps them. A `--out` directory outside `out/` is only emptied on
an explicit `--clean`, and `out/` itself never is.

## Network access

Resolution reads small checksum and metadata files from `nodejs.org`,
`static.rust-lang.org`, `api.github.com`, and the npm registry. Each read is
retried, and when a canonical host stays unreachable it is retried against a
mirror (`cdn.npmmirror.com`, `mirrors.ustc.edu.cn`, `registry.npmmirror.com`);
`sources/endpoints.ts` owns that table. Mirrors are read-only: every URL written
into a manifest stays canonical, so a workaround for one machine's network
cannot reach a published build.

- `OO_PACKAGING_MIRRORS=off` keeps the canonical hosts only.
- Behind a proxy, let Node read the environment:
  `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://… pnpm packaging flathub`.
- `OO_PACKAGING_DEBUG=1` also prints the stack of a failing command.

Failures name the URL and the transport reason (DNS, refused connection,
timeout) instead of only `fetch failed`.

## Where things live

- `config.ts` — packaging metadata; identity comes from `package.json`,
  Rust/Node pins from `tools/config/toolchain.ts`.
- `model.ts` — request validation and `Job`.
- `plan.ts` — composable phases.
- `render/` — shell and per-format metadata.
- `sources/` — resolver, network access (`http.ts`, `endpoints.ts`),
  fetch/cache, vendor materialization, Flathub manifest.
- `formats/` — dpkg/rpmbuild/AppImage/Flatpak orchestration.
- `templates/` — static packaging text and icons/metainfo.

## Forge

The custom makers are thin wrappers around `runRelease()`, and `pnpm make` is
the CI entry point: make packages the app first, which `release` assumes has
already happened. The CLI is for per-format builds, source packages, and the
Flathub manifest — operations a maker cannot express.
