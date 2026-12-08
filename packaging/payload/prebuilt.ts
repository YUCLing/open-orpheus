import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { createInstallScaffold } from "./scaffold.ts";

/** Copy a packaged app plus its install scaffold into `dest`. */
export async function createPrebuiltBundle(
  projectRoot: string,
  appDir: string,
  name: string,
  dest: string
): Promise<string> {
  await rm(dest, { recursive: true, force: true });
  await mkdir(join(dest, "app"), { recursive: true });
  await cp(appDir, join(dest, "app"), { recursive: true });
  await createInstallScaffold({
    projectRoot,
    outDir: join(dest, "scaffold"),
    name,
  });
  return dest;
}
