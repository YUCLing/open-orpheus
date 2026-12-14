/**
 * Turns a plan into steps.
 *
 * This is the only place that knows the order of a build; the tool sources
 * know what each tool needs, and the renderers know how an executor spells a
 * step. Nothing here produces text.
 */
import { packagingConfig, type Layout } from "../config.ts";
import type { Job } from "../model.ts";
import {
  planFor,
  usesVendoredTools,
  vendorsSource,
  type Phase,
  type ToolchainPlan,
} from "../plan.ts";
import { archEnv, archTarget } from "../sources/model.ts";
import type { ToolAxis } from "../tools/types.ts";
import {
  renderCommands,
  renderShell,
  type ArchTableEntry,
  type RenderOptions,
  type Step,
} from "./step.ts";

/** Where the sequence builds the install tree each format then packages. */
export const STAGE = "packaging/stage";

/** Where the vendored toolchain puts what it installs. */
const VENDOR_PATH =
  "$PWD/.toolchain/.bin:$PWD/.toolchain/.binaryen/bin:$PWD/.toolchain/.node/bin:$PWD/.toolchain/.npm-prefix/bin:$PWD/.toolchain/.rust/bin:$PATH";
const AXES: ToolAxis[] = ["node", "rust", "wasm", "pnpm"];

/**
 * Everything a renderer needs that is not a step.
 *
 * `inlineEnv` is the one real difference between executors: debhelper and
 * rpmbuild run the sequence in one shell, so exports carry over; every
 * flatpak-builder entry starts fresh and reads its environment from the
 * manifest instead.
 */
export interface RenderContext {
  job: Job;
  /** True when one shell runs the sequence, so exports and `PATH` carry over. */
  inlineEnv: boolean;
}

export function shellContext(job: Job): RenderContext {
  return { job, inlineEnv: true };
}

export function manifestContext(job: Job): RenderContext {
  return { job, inlineEnv: false };
}

/** How the renderer spells the refs a job's steps carry. */
export function renderOptions(job: Job): RenderOptions {
  return { appTree: appTree(job) };
}

/** The tree `pnpm package` produced: exact when the architecture is known. */
function appTree(job: Job): string {
  const arch = job.arch === undefined ? "*" : job.arch === "amd64" ? "x64" : "arm64";
  return `out/${job.meta.name}-linux-${arch}/.`;
}

/** The pinned archives per architecture, for the table a one-shell build reads. */
function targetsFor(job: Job): ArchTableEntry[] {
  return job.arches.map((arch) => ({ arch, env: archEnv(archTarget(job.pins, arch)) }));
}

function toolchainSteps({ job, inlineEnv }: RenderContext, plan: ToolchainPlan): Step[] {
  const steps: Step[] = [];
  const vendored = usesVendoredTools(plan);
  // sbuild and Copr run the build with `HOME=/sbuild-nonexistent` (or similar)
  // and npm/cargo write caches there. A developer's HOME, on the other hand, is
  // where rustup keeps its toolchain, so it is only replaced when unusable.
  if (inlineEnv) {
    steps.push({ op: "writable-home", path: ".home" });
  }
  // Every vendored tool has to be on PATH for the steps that follow, whichever
  // of the four supplied pnpm: a vendor Node with a system pnpm still needs its
  // node and cargo found by name.
  if (inlineEnv && vendored) {
    steps.push({ op: "export", name: "PATH", value: VENDOR_PATH });
  }

  // A source package carries both architectures' archives and is built
  // elsewhere, so the pinned names are chosen where the build runs.
  if (inlineEnv && vendored) {
    steps.push({ op: "arch-table", targets: targetsFor(job) });
  }
  // The same decision that staged the vendor tree decides whether it is copied
  // into the build root: a per-tool override can vendor one tool while the
  // preset says otherwise.
  if (vendorsSource(job)) {
    steps.push({ op: "require-dir", path: "vendor", message: "missing vendor tree" });
    steps.push({ op: "copy", from: { kind: "path", path: "vendor/." }, to: "." });
  }
  if (vendored) steps.push({ op: "mkdir", path: ".toolchain" });

  for (const axis of AXES) {
    steps.push(...plan[axis].install({ job, inlineEnv }, axis));
  }
  if (inlineEnv && vendored) {
    // Set after the tools are installed: a `network` tool still needs the
    // network while it is being installed.
    steps.push(
      { op: "export", name: "CARGO_NET_OFFLINE", value: "true" },
      // `@electron/get`'s cache, the same layout a Flathub build uses.
      { op: "export", name: "XDG_CACHE_HOME", value: "$PWD/vendor/cache" },
      { op: "export", name: "ELECTRON_OFFLINE_BUILD", value: "1" }
    );
  }
  return steps;
}

function scaffoldSteps({ job }: RenderContext, layout: Layout): Step[] {
  const name = job.meta.name;
  const appId = job.meta.appId ?? name;
  const args = [
    "packaging/scripts/build-scaffold.ts",
    STAGE,
    "--name",
    name,
    ...(layout === "flatpak"
      ? [
          "--desktop-name",
          appId,
          "--icon-app-name",
          appId,
          "--app-path",
          `/lib/${name}`,
          "--icons-path",
          "/share/icons/hicolor",
          "--desktop-path",
          "/share/applications",
          "--symlink-path",
          `/bin/${name}`,
          "--with-zypak-wrapper",
        ]
      : [
          "--app-path",
          `/usr/lib/${name}`,
          "--icons-path",
          "/usr/share/icons/hicolor",
          "--desktop-path",
          "/usr/share/applications",
          "--symlink-path",
          `/usr/bin/${name}`,
        ]),
  ];
  const stageApp = layout === "flatpak" ? `${STAGE}/lib/${name}` : `${STAGE}/usr/lib/${name}`;
  return [
    { op: "remove", path: STAGE },
    { op: "mkdir", path: STAGE },
    { op: "run", argv: ["node", ...args] },
    { op: "mkdir", path: stageApp },
    { op: "copy", from: { kind: "app" }, to: `${stageApp}/` },
    // The packaged app dir arrives mode 0700, and `cp -a src/.` keeps it.
    // Directory only: chrome-sandbox gets its setuid bit in %install.
    { op: "run", argv: ["chmod", "0755", stageApp] },
  ];
}

function prebuiltSteps({ job }: RenderContext, layout: Layout): Step[] {
  const stageApp =
    layout === "flatpak" ? `${STAGE}/lib/${job.meta.name}` : `${STAGE}/usr/lib/${job.meta.name}`;
  if (layout === "flatpak") {
    return [
      { op: "require-dir", path: "prebuilt/app", message: "missing prebuilt app" },
      { op: "require-dir", path: "prebuilt/scaffold", message: "missing prebuilt scaffold" },
      { op: "remove", path: STAGE },
      { op: "mkdir", path: STAGE },
      { op: "copy", from: { kind: "path", path: "prebuilt/scaffold/." }, to: `${STAGE}/` },
      { op: "mkdir", path: stageApp },
      { op: "copy", from: { kind: "path", path: "prebuilt/app/." }, to: `${stageApp}/` },
      // See `appSteps`.
      { op: "run", argv: ["chmod", "0755", stageApp] },
    ];
  }
  return [
    { op: "require-dir", path: "prebuilt/app", message: "missing prebuilt app" },
    { op: "require-dir", path: "prebuilt/scaffold/usr", message: "missing prebuilt scaffold" },
    { op: "remove", path: STAGE },
    { op: "mkdir", path: STAGE },
    { op: "copy", from: { kind: "path", path: "prebuilt/scaffold/usr" }, to: `${STAGE}/` },
    { op: "mkdir", path: stageApp },
    { op: "copy", from: { kind: "path", path: "prebuilt/app/." }, to: `${stageApp}/` },
    // See `appSteps`.
    { op: "run", argv: ["chmod", "0755", stageApp] },
  ];
}

/** The steps for one phase. */
export function phaseSteps(context: RenderContext, phase: Phase): Step[] {
  switch (phase.kind) {
    case "toolchain":
      return toolchainSteps(context, phase.plan);
    case "cargo":
      // flatpak-cargo-generator writes the source replacement as `cargo/config`.
      return [
        { op: "concat", from: { kind: "path", path: phase.config }, to: ".cargo/config.toml" },
      ];
    case "pnpm":
      return phase.offline
        ? [
            {
              op: "append",
              path: "pnpm-workspace.yaml",
              text: "\\nminimumReleaseAge: 0\\n",
            },
            {
              op: "run",
              argv: [
                "pnpm",
                "install",
                "--offline",
                "--frozen-lockfile",
                "--store-dir",
                `$PWD/${phase.store}`,
              ],
            },
          ]
        : [{ op: "run", argv: ["pnpm", "install", "--frozen-lockfile"] }];
    case "modules":
      return [
        // Fedora's rpm macros add a linker spec that rust-lld rejects for the
        // wasm32 target. Hide it for the module build, then put it back.
        { op: "export", name: "ORIGINAL_RUSTFLAGS", value: "${RUSTFLAGS:-}" },
        {
          op: "export",
          name: "RUSTFLAGS",
          value: `$(printf '%s' "\${RUSTFLAGS:-}" | sed 's|-Clink-arg=-specs=/usr/lib/rpm/redhat/redhat-package-notes||g')`,
        },
        {
          op: "run",
          argv: ["pnpm", "run", "build:modules"],
          env: { SKIP_PLATFORM_VARIANT: "1" },
        },
        { op: "export", name: "RUSTFLAGS", value: "$ORIGINAL_RUSTFLAGS" },
      ];
    case "package":
      return [{ op: "run", argv: ["pnpm", "run", "package"] }];
    case "scaffold":
      return scaffoldSteps(context, phase.layout);
    case "prebuilt":
      // A release stages a prebuilt tree into the FHS layout; only the binary
      // Flatpak path builds its own scaffold, and it does so in-process.
      return prebuiltSteps(context, "fhs");
  }
}

/** Every phase's steps, in order. */
export function buildSteps(context: RenderContext, phases: Phase[]): Step[] {
  return phases.flatMap((phase) => phaseSteps(context, phase));
}

/** The whole sequence as shell lines for debhelper, rpmbuild, and AppImage. */
export function buildSequence(job: Job, phases: Phase[]): string[] {
  const context = shellContext(job);
  return renderShell(buildSteps(context, phases), renderOptions(context.job));
}

/** What a Flatpak module has to install, and where it currently sits. */
export interface FlatpakPayload {
  /** A tree whose contents become `/app`, when the build generated one. */
  root?: string;
  /** An app tree to install at `/app/lib/<name>` when `root` does not carry it. */
  app?: string;
  /** The metainfo file, relative to the build directory. */
  metainfo: string;
}

/**
 * Flatpak's install phase: the module owns `/app`, unlike a distro package.
 *
 * A Flathub build generates the whole install tree during the module's own
 * build (`packaging/stage`); a binary bundle ships one beside the manifest, and
 * keeps the app tree separate because Forge produced it. Both end at `/app`.
 */
function flatpakInstallSteps(job: Job, payload: FlatpakPayload): Step[] {
  const name = job.meta.name;
  const appId = job.meta.appId ?? name;
  const steps: Step[] = [];
  if (payload.root !== undefined) {
    steps.push({ op: "copy", from: { kind: "path", path: payload.root }, to: "/app/" });
  }
  if (payload.app !== undefined) {
    steps.push({ op: "mkdir", path: `/app/lib/${name}` });
    steps.push({ op: "copy", from: { kind: "path", path: payload.app }, to: `/app/lib/${name}/` });
    // The bundle installs the app tree as-is; see `appSteps`.
    steps.push({ op: "run", argv: ["chmod", "0755", `/app/lib/${name}`] });
  }
  steps.push({
    op: "install",
    from: { kind: "path", path: payload.metainfo },
    to: `/app/share/metainfo/${appId}.metainfo.xml`,
    mode: "644",
  });
  return steps;
}

/** The Flathub module's build and install commands, one explicit entry each. */
export function flathubCommands(job: Job): string[] {
  const context: RenderContext = manifestContext(job);
  const installed = flatpakInstallSteps(job, {
    root: `${STAGE}/.`,
    metainfo: packagingConfig.flatpak.metainfo,
  });
  return renderCommands(
    [...buildSteps(context, planFor(job)), ...installed],
    renderOptions(context.job)
  );
}

/** The install commands of a module whose payload the manifest lists as sources. */
export function flatpakBundleCommands(job: Job, payload: FlatpakPayload): string[] {
  const context: RenderContext = manifestContext(job);
  return renderCommands(flatpakInstallSteps(job, payload), renderOptions(context.job));
}
