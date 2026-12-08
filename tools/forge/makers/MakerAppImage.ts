import { MakerBase, type MakerOptions } from "@electron-forge/maker-base";
import type { ForgePlatform } from "@electron-forge/shared-types";

import { toPackageArch } from "../../../packaging/core/arch.ts";
import { artifactDir } from "../../../packaging/core/artifact.ts";
import { runRelease } from "../../../packaging/release.ts";

/** Thin Forge wrapper: all AppImage assembly lives in the packaging subsystem. */
export default class MakerAppImage extends MakerBase<Record<string, never>> {
  name = "AppImage";
  defaultPlatforms: ForgePlatform[] = ["linux"];
  requiredExternalBinaries = ["mksquashfs"];

  isSupportedOnCurrentPlatform(): boolean {
    return process.platform === "linux";
  }

  async make(opts: MakerOptions): Promise<string[]> {
    return runRelease({
      format: "appimage",
      arch: toPackageArch(opts.targetArch),
      prebuilt: opts.dir,
      outDir: artifactDir(opts.makeDir, "appimage", toPackageArch(opts.targetArch)),
    });
  }
}
