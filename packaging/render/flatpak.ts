/**
 * Flatpak manifests: one header, two modules.
 *
 * A Flathub submission builds the app from sources and needs `build-options`
 * plus the SDK extension; a local binary release packages a tree that is
 * already built. Everything else about the manifest is the same object.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import yaml from "yaml";

import { packagingConfig } from "../config.ts";
import { toLinuxArch } from "../core/arch.ts";
import type { Job } from "../model.ts";
import { planFor, toolchainPlan, type ToolAxis } from "../plan.ts";
import { archEnv, archTarget, type PlannedSource } from "../sources/model.ts";
import type { ProjectSource } from "../sources/project.ts";
import { flathubCommands } from "./sequence.ts";

/** The branch every Flatpak bundle is exported and published on. */
export const FLATPAK_BRANCH = "stable";

export interface FlathubManifestOptions {
  projectSource: ProjectSource;
  submodules: Array<{ type: "git"; url: string; commit: string; dest: string }>;
  generatedNodeSources: string;
  generatedCargoSources: string;
}

/**
 * The envelope every Flatpak manifest shares.
 *
 * `branch` and `sdk-extensions` differ by consumer: a bundle has to name the
 * branch flatpak-builder should export, while Flathub picks the branch itself
 * but needs the Node extension mounted.
 */
export function flatpakManifest(
  job: Job,
  module: Record<string, unknown>,
  shape: { branch?: string; sdkExtensions?: string[] } = {}
): Record<string, unknown> {
  return {
    "app-id": packagingConfig.app.id,
    ...(shape.branch === undefined ? {} : { branch: shape.branch }),
    runtime: packagingConfig.flatpak.runtime,
    "runtime-version": packagingConfig.flatpak.runtimeVersion,
    sdk: packagingConfig.flatpak.sdk,
    base: packagingConfig.flatpak.base,
    "base-version": packagingConfig.flatpak.baseVersion,
    command: "electron-wrapper",
    "separate-locales": false,
    "finish-args": packagingConfig.flatpak.finishArgs,
    ...(shape.sdkExtensions === undefined ? {} : { "sdk-extensions": shape.sdkExtensions }),
    modules: [module],
  };
}

/**
 * yaml 1.x folds long plain scalars at `scalarOptions.str.fold.lineWidth` and
 * ignores `options.lineWidth`; a folded build command reads as a truncated one,
 * so manifests are written unfolded.
 */
export async function writeManifest(path: string, manifest: unknown): Promise<void> {
  yaml.scalarOptions.str.fold.lineWidth = 0;
  await writeFile(path, yaml.stringify(manifest));
}

/**
 * The pinned archive names, which differ per architecture.
 *
 * flatpak-builder selects one entry per build, so the commands can use the
 * pinned names a one-shell build gets from its `uname -m` table.
 */
function archFiles(job: Job): Record<string, Record<string, string>> {
  return Object.fromEntries(
    job.arches.map((arch) => [toLinuxArch(arch), archEnv(archTarget(job.pins, arch))])
  );
}

/**
 * `PATH` and environment the module's commands expect, taken from the plan.
 *
 * `arch` is what removes the manifest's architecture problem: flatpak-builder
 * selects one entry per build, so the commands can use the pinned names the
 * architecture table would otherwise have to set.
 */
function buildOptions(job: Job): {
  "build-options": {
    "append-path": string;
    env: Record<string, string>;
    arch: Record<string, { env: Record<string, string> }>;
  };
} {
  const plan = toolchainPlan(job);
  const axes: ToolAxis[] = ["node", "rust", "wasm", "pnpm"];
  const sdkNode = plan?.node.name === "system" ? ["/usr/lib/sdk/node24/bin"] : [];
  const paths = axes
    .flatMap((axis) => plan?.[axis].path?.(axis) ?? [])
    .map((path) => `/run/build/${job.meta.name}/${path}`);
  const offline = axes.some((axis) => plan?.[axis].name === "vendor");
  return {
    "build-options": {
      "append-path": [...sdkNode, ...paths].join(":"),
      env: {
        HOME: `/run/build/${job.meta.name}/.home`,
        XDG_CACHE_HOME: `/run/build/${job.meta.name}/flatpak-node/cache`,
        ...(offline
          ? {
              CARGO_NET_OFFLINE: "true",
              // The generated sources already place the Electron runtime in
              // `@electron/get`'s cache below XDG_CACHE_HOME; packager only has
              // to stop fetching the release SHASUMS to revalidate that hit.
              ELECTRON_OFFLINE_BUILD: "1",
            }
          : {}),
      },
      arch: Object.fromEntries(
        Object.entries(archFiles(job)).map(([arch, env]) => [arch, { env }])
      ),
    },
  };
}

/** Render the Flathub manifest from a source set and write it to `outDir`. */
export async function writeFlathubManifest(
  job: Job,
  sources: PlannedSource[],
  options: FlathubManifestOptions,
  outDir: string
): Promise<string> {
  const plan = planFor(job).find((candidate) => candidate.kind === "toolchain");
  const tools = plan?.kind === "toolchain" ? plan.plan : undefined;

  // Only the pinned archives the build actually unpacks are listed inline: the
  // generated node and cargo sources are separate JSON files this manifest
  // includes by name, and a tool the plan takes from the SDK or the network has
  // no archive to name.
  const shipped = (source: PlannedSource): boolean =>
    source.kind === "file" &&
    source.url !== undefined &&
    source.tool !== undefined &&
    (tools === undefined || tools[source.tool].name === "vendor");

  const toolchainSources = sources.filter(shipped).map((source) => {
    const sha256 = source.declaredDigests.find((d) => d.algorithm === "sha256")?.value;
    const sha512 = source.declaredDigests.find((d) => d.algorithm === "sha512")?.value;
    // flatpak-builder names a download after its URL. The pmn native package is
    // published as `exe.linux-x64-<version>.tgz` but the arch env unpacks it as
    // `pnpm-exe-x86_64.tgz`, so the pinned name has to travel with the source.
    const urlName = source.url?.split("/").pop();
    const renamed =
      source.filename !== undefined && source.filename !== urlName
        ? { "dest-filename": source.filename }
        : {};
    return {
      type: "file",
      url: source.url,
      ...(sha256 ? { sha256 } : { sha512 }),
      ...renamed,
      ...(source.onlyArches
        ? { "only-arches": source.onlyArches.map((a) => (a === "amd64" ? "x86_64" : "aarch64")) }
        : {}),
    };
  });

  const manifest = flatpakManifest(
    job,
    {
      name: job.meta.name,
      buildsystem: "simple",
      // flatpak-builder starts a shell per build-command, so every export the
      // steps rely on has to live here instead.
      ...buildOptions(job),
      "build-commands": flathubCommands(job),
      sources: [
        options.generatedNodeSources,
        ...toolchainSources,
        options.generatedCargoSources,
        options.projectSource,
        ...options.submodules,
      ],
    },
    { sdkExtensions: [packagingConfig.flatpak.sdkExtension] }
  );

  const path = join(outDir, `${packagingConfig.app.id}.yaml`);
  await writeManifest(path, manifest);
  return path;
}
