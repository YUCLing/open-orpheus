import { MakerBase, type MakerOptions } from "@electron-forge/maker-base";
import type { ForgePlatform } from "@electron-forge/shared-types";

import { toPackageArch } from "../../../packaging/core/arch.ts";
import { artifactDir } from "../../../packaging/core/artifact.ts";
import { runRelease } from "../../../packaging/release.ts";

/** Thin Forge wrapper: all deb packaging lives in the packaging subsystem. */
export default class MakerDeb extends MakerBase<Record<string, never>> {
  name = "deb";
  defaultPlatforms: ForgePlatform[] = ["linux"];

  isSupportedOnCurrentPlatform(): boolean {
    return process.platform === "linux";
  }

  async make(opts: MakerOptions): Promise<string[]> {
    return runRelease({
      format: "deb",
      arch: toPackageArch(opts.targetArch),
      prebuilt: opts.dir,
      outDir: artifactDir(opts.makeDir, "deb", toPackageArch(opts.targetArch)),
    });
  }
}
