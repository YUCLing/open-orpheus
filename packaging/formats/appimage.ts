import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

import { coerce } from "semver";

import { runStreaming } from "../../tools/shared/process.ts";
import { toLinuxArch } from "../core/arch.ts";
import { artifact, type Artifact } from "../core/artifact.ts";
import { createSymlink } from "../core/fs.ts";
import { sha256 } from "../core/hash.ts";
import { packagingConfig } from "../config.ts";
import type { Icons } from "../payload/icons.ts";
import { createWorkdir, run } from "../executor.ts";
import type { Job } from "../model.ts";
import { createPrebuiltBundle } from "../payload/prebuilt.ts";
import { planFor } from "../plan.ts";
import { STAGE } from "../render/sequence.ts";
import { buildSequence } from "../render/sequence.ts";
import { fetchBytes } from "../sources/http.ts";

/**
 * A 200 MB runtime on a slow uplink has to finish, not be truncated and retried
 * forever.
 */
const DOWNLOAD_TIMEOUT = 45 * 60 * 1000;

/**
 * The icon file manager thumbnails show: the largest explicitly sized one, or
 * the scalable one when that is all the project has.
 */
function defaultIcon(icons: Icons): { size: string; extension: string } | undefined {
  let largest: { size: string; extension: string; area: number } | undefined;
  for (const [size, source] of Object.entries(icons)) {
    const dimensions = /^(\d+)x(\d+)$/.exec(size);
    if (source === undefined || dimensions === null) continue;
    const area = Number(dimensions[1]) * Number(dimensions[2]);
    if (largest === undefined || area > largest.area) {
      largest = { size, extension: extname(source), area };
    }
  }
  if (largest !== undefined) return largest;
  const scalable = icons.scalable;
  return scalable === undefined ? undefined : { size: "scalable", extension: extname(scalable) };
}

export async function buildAppImage(
  job: Job,
  options: { keep?: boolean } = {}
): Promise<Artifact[]> {
  const work = await createWorkdir(job, options.keep ?? false);
  try {
    if (job.prebuilt === undefined) throw new Error("AppImage requires a prebuilt app");
    const source = join(work.path, "source");
    await mkdir(source, { recursive: true });
    await createPrebuiltBundle(
      job.projectRoot,
      job.prebuilt,
      job.meta.name,
      join(source, "prebuilt")
    );
    await mkdir(join(source, "packaging"), { recursive: true });
    // AppImage is the one consumer that stages in-process instead of handing
    // the sequence to an external build system.
    await run("sh", ["-c", buildSequence(job, planFor(job)).join("\n")], source);

    const stage = join(source, STAGE);
    const appTree = join(work.path, "AppDir");
    await mkdir(appTree, { recursive: true });
    await run("cp", ["-a", join(stage, "usr"), appTree], source);
    await createSymlink(join(appTree, "usr/bin", job.meta.name), join(appTree, "AppRun"));
    await createSymlink(
      join(appTree, "usr/share/applications", `${job.meta.name}.desktop`),
      join(appTree, `${job.meta.name}.desktop`)
    );
    // Integration tooling and file managers read the icon from the AppDir root:
    // `.DirIcon` is the thumbnail, and the bare name is the icon the desktop
    // entry names.
    const icon = defaultIcon(packagingConfig.app.icons);
    if (icon !== undefined) {
      const iconFile = `${job.meta.name}${icon.extension}`;
      const iconPath = join(appTree, "usr/share/icons/hicolor", icon.size, "apps", iconFile);
      await createSymlink(iconPath, join(appTree, ".DirIcon"));
      await createSymlink(iconPath, join(appTree, iconFile));
    }

    const arch = job.arch ?? "amd64";
    const runtime = packagingConfig.appimage.runtime[arch];
    if (!/^[a-f0-9]{64}$/.test(runtime.sha256)) {
      throw new Error(`AppImage runtime for ${arch} has no pinned SHA-256`);
    }
    const runtimePath = resolve(job.projectRoot, "out/.cache/packaging", `runtime-${arch}`);
    const verified = await readFile(runtimePath)
      .then((data) => (sha256(data) === runtime.sha256 ? data : undefined))
      .catch(() => undefined);
    let runtimeData: Buffer | undefined = verified;
    if (runtimeData === undefined) {
      const data = await fetchBytes(runtime.url, {
        what: `AppImage ${arch} runtime`,
        timeoutMs: DOWNLOAD_TIMEOUT,
        attempts: 3,
        hint: "GitHub serves release assets from a separate host that some networks block; behind a proxy run with NODE_USE_ENV_PROXY=1 and HTTPS_PROXY set",
      });
      const digest = sha256(data);
      if (digest !== runtime.sha256) {
        throw new Error(
          `AppImage runtime for ${arch} does not match its pin: got ${digest}, expected ${runtime.sha256}`
        );
      }
      await mkdir(resolve(runtimePath, ".."), { recursive: true });
      await writeFile(runtimePath, data);
      runtimeData = data;
    }
    if (!runtimeData.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
      throw new Error("AppImage runtime is not an ELF binary");
    }

    const image = join(work.path, "app.squashfs");
    const versionOutput =
      execFileSync("mksquashfs", ["-version"], {
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 768,
      }).split("\n")[0] ?? "";
    const version = coerce(/(?<=version )[0-9.]+/.exec(versionOutput)?.[0] ?? "");
    if (!version) throw new Error(`Unable to parse mksquashfs version: ${versionOutput}`);
    const squashfsArgs = [appTree, image, "-noappend", "-all-root"];
    if (version.compare("4.4.0") >= 0 && process.env.SOURCE_DATE_EPOCH === undefined) {
      squashfsArgs.push("-all-time", "0", "-mkfs-time", "0");
    }
    await runStreaming("mksquashfs", squashfsArgs);
    const name = `${job.meta.name}-${job.meta.version}-${toLinuxArch(arch)}.AppImage`;
    const out = join(job.outDir, name);
    await writeFile(out, runtimeData);
    await pipeline(createReadStream(image), createWriteStream(out, { flags: "a" }));
    await chmod(out, 0o755);
    await rm(image, { force: true });
    return [artifact(out, "appimage", "binary", arch)];
  } finally {
    await work.cleanup();
  }
}
