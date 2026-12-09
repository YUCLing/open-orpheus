import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Job } from "./model.ts";

const execFile = promisify(execFileCb);

export interface Workdir {
  path: string;
  cleanup: () => Promise<void>;
}

export async function createWorkdir(job: Job, keep: boolean): Promise<Workdir> {
  await mkdir(job.workDir, { recursive: true });
  const label = job.intent === "source" ? `${job.format}-source` : `${job.format}-${job.arch}`;
  const path = await mkdtemp(join(job.workDir, `${label}-`));
  return {
    path,
    cleanup: async () => {
      if (keep) {
        console.error(`workdir kept: ${path}`);
        return;
      }
      await rm(path, { recursive: true, force: true });
    },
  };
}

export async function run(command: string, args: string[], cwd: string): Promise<void> {
  try {
    await execFile(command, args, {
      cwd,
      env: { ...process.env, LC_ALL: "C.UTF-8", TZ: "UTC" },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    const detail = [err.stderr, err.stdout].filter(Boolean).join("\n").trim();
    // A missing tool produces no output at all, and its message ("spawn X
    // ENOENT") is the only thing that says so.
    const code = typeof err.code === "string" ? err.code : undefined;
    const summary = detail === "" ? err.message : detail;
    throw new Error(
      `${command} ${args.join(" ")} failed${code ? ` (${code})` : ""} in ${cwd}${summary ? `\n${summary}` : ""}`,
      { cause: error }
    );
  }
}
