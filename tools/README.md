# Build tooling

Everything build-time lives here; runtime code stays under `src/`, `gui/`,
`modules/`, and `packages/`.

## Layout

| Directory    | Duty                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forge/`     | Electron Forge glue: Vite plugins, custom makers, and packaging hooks. The root `forge.config.ts` / `vite.*.config.ts` stay at the project root and import from here. |
| `packaging/` | Typed packaging plan, renderers, source resolver, and format adapters. See `packaging/README.md`.                                                                     |

| `config/` | Frequently edited config data: plugin realms (`realms.ts`), packaging metadata (`packaging.ts`), and the Rust toolchain pin (`toolchain.ts`). Types live with their domain. |
| `registry/` | Plugin realm interfaces (`realms.types.ts`) and the build-time registry scanner (`scan.ts`). |
| `scripts/` | Executable CLI entry points. Complex scripts keep their internals under `scripts/lib/<duty>/`. |
| `shared/` | Cross-cutting helpers: project paths, process spawning, CLI flags, and tsconfig alias reading. |

## Common commands

```sh
pnpm build:modules                 # build native modules (modules/*)
pnpm build:plugins                 # build built-in plugin packages
pnpm packaging release --arch amd64  # all four release formats
pnpm packaging source --intent srpm --toolchain vendor
pnpm packaging source --intent deb-src --toolchain vendor
pnpm build:plugin-api                 # regenerate the plugin SDK types
```

## Linux packaging

Packaging is one typed plan rendered into each format's own build metadata
(`debian/rules`, the RPM spec, the Flathub manifest), then executed by the
standard format tools. There is no source lock, no committed generated
files, and no OS temp.

```sh
pnpm packaging plan [--render]
pnpm packaging release [--arch amd64|arm64]
pnpm packaging source --intent deb-src|srpm --toolchain vendor|network|system
pnpm packaging flathub
```

- `release` builds `.deb`, `.rpm`, AppImage, and the `.flatpak` bundle for the
  host architecture (or the one `--arch` names, which must match the host).
- `source` defaults to `vendor`: the source package embeds both `amd64` and
  `arm64` toolchains and builds offline. `network` and `system` are explicit
  alternatives; `deb-src + network` is not usable on Launchpad.
- `flathub` generates the Flathub manifest, with one explicit command per build
  step and no script.

Workdirs live under `out/.work/<job>-XXXXXX`; the source cache is
`out/.cache/packaging`; artifacts land in `out/make`. See
`packaging/README.md` for the implementation layout.

Direct entry points:

- `node packaging/scripts/build-scaffold.ts <out-dir> --name <name>` generates
  the install layout (desktop entry, icons, symlinks).
- `pnpm packaging flathub` generates the Flathub manifest.
- `node tools/scripts/deploy-deps.ts [--restore]` swaps workspace modules for
  packed copies during packaging and restores them afterwards.
- `node tools/scripts/generate-changelog.ts --notes <file> --version <v>`
  updates the AppStream, Debian, and RPM changelogs.
- `node tools/scripts/icu-data.ts version|build ...` builds the filtered
  `icudtl.dat`.

If a script reports `ERR_MODULE_NOT_FOUND` for extensionless imports, run it
through the bundled resolver:

```sh
node --loader ./tools/scripts/dev/esm-loader.ts tools/scripts/<script>.ts ...
```
