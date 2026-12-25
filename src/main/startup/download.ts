import { readdir, rm } from "node:fs/promises";
import path from "node:path";

import { downloadTemp as downloadTempDir } from "@main/folders";
import { toError } from "@shared/util/error";
import { isFileNotFound } from "@main/util/fs";

export async function cleanupDownloadTemp() {
  try {
    const entries = await readdir(downloadTempDir);
    for (const entry of entries) {
      // Fire-and-forget for existing files
      rm(path.resolve(downloadTempDir, entry), {
        force: true,
        recursive: true,
      }).catch((e) =>
        LOGGER.error({ err: toError(e), file: entry }, `Failed to delete download temporary file`)
      );
    }
  } catch (err) {
    if (isFileNotFound(err)) return;
    LOGGER.error({ err: toError(err) }, `Failed to cleanup download temp`);
  }
}
