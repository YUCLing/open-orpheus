import { readFile, writeFile } from "node:fs/promises";

import { app, dialog } from "electron";

import type WebPack from "@main/packs/WebPack";

import { toError } from "@shared/util/error";
import { PackageDownloadReason } from "@shared/types/package-download";
import packManager, { NO_WEBPACK_ERROR_MESSAGE } from "@main/pack";
import { isFileNotFound } from "@main/util/fs";
import showPackgeDownloadWindow from "@main/windows/package-download";

import { lastWebpackHash as lastWebpackHashPath } from "../folders";

import versions from "../../../versions.json";

export default async function showPackageDownloadWindowIfNecessary(): Promise<boolean | void> {
  // The versions.commit that we've already installed or offered to the user
  // through the download window. It prevents re-offering the window on every
  // launch for the same version (e.g. after the user cancels). `null` means
  // we've never recorded one yet.
  let offeredWebPackCommit: string | null = await readFile(lastWebpackHashPath, {
    encoding: "utf-8",
  })
    .then((content) => content.trim() || null)
    .catch((err) => {
      if (!isFileNotFound(err)) {
        LOGGER.warn({ err: toError(err) }, "Cannot read last web pack commit hash.");
      }
      return null;
    });

  let shouldRedownload = process.argv.includes("--redownload-package");

  // Make sure the web pack on disk matches versions.commit. Whenever it
  // doesn't — the version changed, or the pack is missing/corrupt — show
  // the download window, then reload the freshly downloaded pack.
  while (true) {
    let downloadReason: PackageDownloadReason | null = null;

    if (shouldRedownload) {
      downloadReason = PackageDownloadReason.UserRequested;
    } else {
      try {
        await packManager.loadWebPack();
        const webPackCommit = await packManager.getPack<WebPack>("web").getCommitHash();
        // Offer the update when the installed pack doesn't match the commit
        // versions.json expects, but only once per commit — once the user
        // has been offered it (or cancelled), don't nag again.
        if (webPackCommit !== versions.commit && offeredWebPackCommit !== versions.commit) {
          downloadReason = PackageDownloadReason.UpdateAvailable;
        }
      } catch (err) {
        LOGGER.error({ err: toError(err) }, "Failed to load web pack.");
        downloadReason =
          err instanceof Error && err.message === NO_WEBPACK_ERROR_MESSAGE
            ? PackageDownloadReason.NotFound
            : PackageDownloadReason.LoadFailed;
      }
    }

    // We have a usable web pack that matches versions.commit
    if (downloadReason === null) break;

    LOGGER.debug(
      {
        expectedCommit: versions.commit,
        offeredCommit: offeredWebPackCommit,
        reason: downloadReason,
      },
      "Checked the web pack"
    );

    // Show the download window. It resolves when the download completes and
    // rejects if the user cancels or the download fails.
    let cancelled = false;
    let failed = false;
    try {
      await showPackgeDownloadWindow(downloadReason);
    } catch (e) {
      cancelled = true;
      if (e !== "CANCEL") {
        failed = true;
        LOGGER.error({ err: toError(e) }, "Failed to download web pack.");
      }
    }

    // Remember this commit so we don't offer the download again on the next
    // launch, whether the user downloaded, cancelled, or the download failed.
    offeredWebPackCommit = versions.commit;

    if (!cancelled) {
      LOGGER.info({ reason: downloadReason }, "Web pack download completed");
    }

    await writeFile(lastWebpackHashPath, offeredWebPackCommit).catch((e) => {
      LOGGER.warn({ err: toError(e) }, "Cannot save current web pack commit hash.");
    });

    if (cancelled) {
      // The download didn't complete (cancelled or failed). If a usable pack
      // is already on disk, keep launching with it; otherwise there is
      // nothing to run with, so exit instead of looping forever.
      const noUsablePack =
        downloadReason === PackageDownloadReason.NotFound ||
        downloadReason === PackageDownloadReason.LoadFailed;
      if (failed) {
        dialog.showErrorBox(
          "Open Orpheus",
          noUsablePack
            ? "资源包下载失败"
            : "资源包下载失败\n可通过 Open Orpheus 管理界面重新尝试下载"
        );
      }
      if (noUsablePack) {
        LOGGER.fatal({ reason: downloadReason, failed }, "No usable web pack, exiting");
        app.exit(1);
        return true;
      }

      LOGGER.warn(
        { reason: downloadReason, failed },
        "Web pack download did not complete, continuing with the installed pack"
      );

      if (shouldRedownload) {
        // Cancelled or failed the forced redownload — drop the flag and use
        // the pack that is already on disk.
        shouldRedownload = false;
        continue;
      }
      // The loaded (even if mismatched) pack is usable; keep launching.
      break;
    }

    if (shouldRedownload) {
      // Download succeeded, drop the flag and restart cleanly
      app.relaunch({
        args: process.argv.filter((v) => v !== "--redownload-package"),
      });
      app.quit();
      return true;
    }
    // Loop to load the freshly downloaded web pack
  }
}
