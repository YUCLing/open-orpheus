import { execFile as execFileCb } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

/**
 * Materialize `from` at `to` with hard links where possible, falling back to a
 * copy on filesystems that refuse them. Vendor payloads are hundreds of
 * megabytes of immutable, content-addressed files, so a real copy is pure
 * latency.
 *
 * `skip` names top-level entries to leave behind; `cp` has no exclude option,
 * so they are simply not linked.
 */
export async function linkTree(from: string, to: string, skip: string[] = []): Promise<void> {
  await mkdir(to, { recursive: true });
  const entries = (await readdir(from)).filter((entry) => !skip.includes(entry));
  for (const entry of entries) {
    const target = join(to, entry);
    // `cp` copies a directory *into* an existing one, so any leftover would end
    // up nested (`v11/v11`) and the store would no longer resolve.
    await rm(target, { recursive: true, force: true });
    try {
      await execFile("cp", ["-al", join(from, entry), target]);
    } catch {
      // Hard links cannot cross filesystems, and `cp -al` may have created the
      // target before failing: clear it again before copying for real.
      await rm(target, { recursive: true, force: true });
      await execFile("cp", ["-a", join(from, entry), target]);
    }
  }
}
