import { MakerBase, type MakerOptions } from "@electron-forge/maker-base";
import type { ForgePlatform } from "@electron-forge/shared-types";

import { toPackageArch } from "../../../packaging/core/arch.ts";
import { artifactDir } from "../../../packaging/core/artifact.ts";
import { runRelease } from "../../../packaging/release.ts";

/** Thin Forge wrapper: all Flatpak bundling lives in the packaging subsystem. */
export default class MakerFlatpak extends MakerBase<Record<string, never>> {
  name = "flatpak";
  defaultPlatforms: ForgePlatform[] = ["linux"];
  requiredExternalBinaries = ["flatpak", "flatpak-builder"];

  isSupportedOnCurrentPlatform(): boolean {
    return process.platform === "linux";
  }

  async make(opts: MakerOptions): Promise<string[]> {
    return runRelease({
      format: "flatpak",
      arch: toPackageArch(opts.targetArch),
      prebuilt: opts.dir,
      outDir: artifactDir(opts.makeDir, "flatpak", toPackageArch(opts.targetArch)),
    });
  }
}
