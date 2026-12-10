import { copyFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";

import { type Format, type Toolchain } from "./config.ts";
import type { ToolOverrides, ToolSourceName } from "./plan.ts";
import { resolveJob, PROJECT_ROOT } from "./model.ts";
import { planFor } from "./plan.ts";
import { buildSequence } from "./render/sequence.ts";
import { buildDebPackage } from "./formats/deb.ts";
import { buildRpmPackage } from "./formats/rpm.ts";
import { runPackage } from "./release.ts";
import { describeError } from "./core/errors.ts";
import { generateSources } from "./sources/generate.ts";
import { writeFlathubManifest } from "./render/flatpak.ts";
import { createPinnedSubmoduleSources, resolveProjectSource } from "./sources/project.ts";
import { toPackageArch } from "./core/arch.ts";
import { cleanOutDir, shouldCleanOutDir } from "./core/fs.ts";

function value(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  // `--arch --format deb` is a mistake, not an architecture named "--format".
  const next = args[index + 1];
  return next === undefined || next.startsWith("--") ? undefined : next;
}

function has(args: string[], flag: string): boolean {
  return args.includes(flag);
}

/** Per-tool overrides: `--node system --rust vendor` on top of the preset. */
const TOOL_FLAGS: Array<[string, keyof ToolOverrides]> = [
  ["--node", "node"],
  ["--rust", "rust"],
  ["--wasm", "wasm"],
  ["--pnpm", "pnpm"],
];

function tools(args: string[]): ToolOverrides | undefined {
  const overrides: ToolOverrides = {};
  for (const [flag, tool] of TOOL_FLAGS) {
    const source = value(args, flag);
    if (source !== undefined) overrides[tool] = source as ToolSourceName;
  }
  return Object.keys(overrides).length === 0 ? undefined : overrides;
}

/** Flags that consume the next argument, so it is never read as a word. */
const VALUE_FLAGS = new Set([
  "--out",
  "--arch",
  "--format",
  "--prebuilt",
  "--intent",
  "--toolchain",
  ...TOOL_FLAGS.map(([flag]) => flag),
]);

/** Positional arguments, ignoring flags and the value each one consumes. */
function positionals(args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (VALUE_FLAGS.has(arg)) {
      index++;
      continue;
    }
    if (!arg.startsWith("-")) result.push(arg);
  }
  return result;
}

function usage(): never {
  console.log(`Usage:
  packaging plan [--render]
  packaging release [--arch amd64|arm64] [--format deb|rpm|appimage|flatpak]
                    [--prebuilt <dir>] [--out <dir>] [--keep] [--clean|--no-clean]
  packaging source --intent deb-src|srpm [--toolchain vendor|network|system]
                   [--node|--rust|--wasm|--pnpm vendor|network|system|none]
                   [--series <ubuntu-series>] [--revision <debian-revision>]
                   [--sign <gpg-key-id>]
                   [--out <dir>] [--keep] [--clean|--no-clean]
  packaging flathub [--out <dir>] [--node|--rust|--wasm|--pnpm <source>] [--clean|--no-clean]

  release defaults to the host architecture and to every format.
  source defaults to the vendor toolchain; a per-tool flag overrides one tool
  of that preset (for example --node system keeps the vendored Rust and pnpm).

  Output directories under out/ are emptied before writing; --no-clean keeps
  earlier artifacts. A --out directory elsewhere is only emptied with --clean.`);
  process.exit(0);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "help") usage();

  if (command === "plan") {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    if (has(args, "--render")) {
      console.log(buildSequence(job, planFor(job)).join("\n"));
    } else {
      console.log(JSON.stringify({ job, phases: planFor(job) }, null, 2));
    }
    return;
  }

  if (command === "release") {
    // No --arch means the host's: packaging never cross-builds.
    const arch = toPackageArch(value(args, "--arch"));
    const format = (value(args, "--format") ?? "all") as Format | "all";
    const outDir = value(args, "--out");
    const formats: Format[] = format === "all" ? ["deb", "rpm", "appimage", "flatpak"] : [format];
    // `--out` sends every format to one directory; only the model decides where
    // a format goes when it is absent, and it says so on the job.
    const prepared = new Set<string>();
    for (const f of formats) {
      const job = await resolveJob({
        format: f,
        intent: "binary",
        mode: "release",
        arch,
        prebuilt: value(args, "--prebuilt"),
        outDir,
      });
      if (!prepared.has(job.outDir)) {
        if (shouldCleanOutDir(args, job.outDir, PROJECT_ROOT)) await cleanOutDir(job.outDir);
        await mkdir(job.outDir, { recursive: true });
        prepared.add(job.outDir);
      }
      const artifacts = await runPackage(job, { keep: has(args, "--keep") });
      for (const a of artifacts)
        console.log(`${a.format} ${a.intent} ${a.arch ?? "any"} ${a.path}`);
    }
    return;
  }

  if (command === "source") {
    const intent = value(args, "--intent");
    const toolchain = (value(args, "--toolchain") ?? "vendor") as Toolchain;
    if (intent !== "deb-src" && intent !== "srpm")
      throw new Error("source requires --intent deb-src|srpm");
    const format: Format = intent === "deb-src" ? "deb" : "rpm";
    const job = await resolveJob({
      format,
      intent: "source",
      mode: "source",
      toolchain,
      tools: tools(args),
      series: value(args, "--series"),
      revision: value(args, "--revision"),
      sign: value(args, "--sign"),
      outDir: value(args, "--out"),
    });
    if (shouldCleanOutDir(args, job.outDir, PROJECT_ROOT)) await cleanOutDir(job.outDir);
    await mkdir(job.outDir, { recursive: true });
    if (format === "deb" && toolchain !== "vendor") {
      console.warn("warning: deb-src with a non-vendor toolchain is not usable on Launchpad");
    }
    const artifacts =
      format === "deb"
        ? await buildDebPackage(job, { keep: has(args, "--keep") })
        : await buildRpmPackage(job, { keep: has(args, "--keep") });
    for (const a of artifacts) console.log(`${a.format} ${a.intent} ${a.path}`);
    return;
  }

  if (command === "flathub") {
    // There is no action to name: the command's only job is to write the
    // manifest and the sources it references.
    const extra = positionals(args);
    if (extra.length > 0) throw new Error(`flathub takes no action, got: ${extra.join(" ")}`);
    const job = await resolveJob({
      format: "flatpak",
      intent: "source",
      mode: "flathub",
      tools: tools(args),
      outDir: value(args, "--out"),
    });
    const outDir = job.outDir;
    if (shouldCleanOutDir(args, outDir, PROJECT_ROOT)) await cleanOutDir(outDir);
    const sources = await generateSources(job);
    await mkdir(outDir, { recursive: true });
    // `FLATPAK_SOURCE` (url+sha256) names the published release tarball; a local
    // run has none, so the tarball is built here and named by path.
    const project = await resolveProjectSource(job.projectRoot, job.meta, outDir);
    // A local tarball is built from the working tree and already carries the
    // submodule contents; a release archive does not, so the manifest names one
    // pinned git source per submodule.
    const submodules = "url" in project ? await createPinnedSubmoduleSources(job.projectRoot) : [];
    const nodes = join(outDir, "generated-node-sources.json");
    const cargo = join(outDir, "generated-cargo-sources.json");
    const cache = resolve(PROJECT_ROOT, "out/.cache/packaging");
    await copyFile(join(cache, "generated-node-sources.json"), nodes);
    await copyFile(join(cache, "generated-cargo-sources.json"), cargo);
    const manifest = await writeFlathubManifest(
      job,
      sources,
      {
        projectSource: project,
        submodules,
        generatedNodeSources: "generated-node-sources.json",
        generatedCargoSources: "generated-cargo-sources.json",
      },
      outDir
    );
    console.log(manifest);
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

main().catch((error: unknown) => {
  // `error: fetch failed` names neither the host nor the reason; the cause
  // chain carries both, so it is always shown. A stack only helps a developer.
  console.error(`error: ${describeError(error)}`);
  if (process.env.OO_PACKAGING_DEBUG) console.error(error);
  process.exitCode = 1;
});
