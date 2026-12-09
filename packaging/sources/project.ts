import { execFile as execFileCb, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const MAX_BUFFER = 10 * 1024 * 1024;

/** What the tarball should leave out: paths relative to the project root. */
function keep(file: string, excludePaths: string[], deleted: Set<string>): boolean {
  if (deleted.has(file)) return false;
  return !excludePaths.some((path) => file === path || file.startsWith(`${path}/`));
}

/**
 * Tracked files plus untracked-but-not-ignored ones, and what git reports as
 * deleted.
 *
 * One `git ls-files` pass serves both the staging copy and the tarball: the same
 * tree has to leave the project, or a source package would differ from the
 * directory it was built in.
 */
async function projectFiles(
  projectRoot: string
): Promise<{ files: string[]; deleted: Set<string> }> {
  const [{ stdout: tracked }, { stdout: untracked }, { stdout: deleted }] = await Promise.all([
    execFile("git", ["-C", projectRoot, "ls-files", "--cached", "--recurse-submodules", "-z"], {
      maxBuffer: MAX_BUFFER,
    }),
    execFile("git", ["-C", projectRoot, "ls-files", "--others", "--exclude-standard", "-z"], {
      maxBuffer: MAX_BUFFER,
    }),
    execFile("git", ["-C", projectRoot, "ls-files", "--deleted", "-z"], { maxBuffer: MAX_BUFFER }),
  ]);
  return {
    files: [...new Set([...tracked.split("\0"), ...untracked.split("\0")].filter(Boolean))],
    deleted: new Set(deleted.split("\0").filter(Boolean)),
  };
}

/** List the files that belong to the project: tracked plus untracked-unignored. */
export async function listProjectFiles(
  projectRoot: string,
  excludePaths: string[] = []
): Promise<string[]> {
  const { files, deleted } = await projectFiles(projectRoot);
  return files.filter((file) => keep(file, excludePaths, deleted));
}

/**
 * Refuse to package submodules that are uninitialized, at another commit, or
 * locally modified: the source package would ship code nobody pinned.
 */
export async function assertSubmodulesClean(projectRoot: string): Promise<void> {
  const { stdout: status } = await execFile(
    "git",
    ["-C", projectRoot, "submodule", "status", "--recursive"],
    { maxBuffer: MAX_BUFFER }
  );
  const tainted = status.split("\n").find((line) => /^[-+U]/.test(line));
  if (tainted !== undefined) {
    throw new Error(`Cannot archive with an uninitialized or mismatched submodule: ${tainted}`);
  }

  const { stdout: changes } = await execFile(
    "git",
    ["-C", projectRoot, "submodule", "foreach", "--quiet", "--recursive", "git status --porcelain"],
    { maxBuffer: MAX_BUFFER }
  );
  if (changes.trim() !== "") {
    throw new Error(`Cannot archive with a dirty submodule:\n${changes.trim()}`);
  }
}

/** Create a gzipped archive of the project tree with a stable top-level dir. */
export async function createProjectTarball(
  projectRoot: string,
  dest: string,
  name: string,
  version: string,
  excludePaths: string[] = []
): Promise<void> {
  const files = await listProjectFiles(projectRoot, excludePaths);
  await assertSubmodulesClean(projectRoot);

  await new Promise<void>((resolve, reject) => {
    const tar = spawn(
      "tar",
      [
        "czf",
        dest,
        "--null",
        "--no-recursion",
        "--transform",
        `s,^,${name}-${version}/,`,
        "-C",
        projectRoot,
        "-T",
        "-",
      ],
      { cwd: projectRoot }
    );
    tar.on("error", reject);
    tar.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}`))
    );
    tar.stdin.end(files.join("\0"));
  });
}

/** A submodule, pinned at the commit the parent tree records. */
export interface SubmoduleSource {
  type: "git";
  url: string;
  commit: string;
  dest: string;
}

/**
 * One pinned git source per submodule.
 *
 * A GitHub tag archive never contains submodule contents, so a manifest that
 * names one has to fetch each submodule separately, at the commit the parent
 * index records rather than at whatever the submodule branch points to now.
 */
export async function createPinnedSubmoduleSources(
  projectRoot: string
): Promise<SubmoduleSource[]> {
  const { stdout: config } = await execFile("git", [
    "-C",
    projectRoot,
    "config",
    "-f",
    ".gitmodules",
    "--get-regexp",
    "^submodule\\..*\\.path$",
  ]).catch(() => ({ stdout: "" }));
  const entries = config
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      // `submodule.<name>.path <path>`
      const match = /^submodule\.(.+)\.path (.+)$/.exec(line);
      if (match === null) throw new Error(`cannot parse .gitmodules entry: ${line}`);
      return { name: match[1]!, path: match[2]!.trim() };
    });

  const sources: SubmoduleSource[] = [];
  for (const entry of entries) {
    const { stdout: tree } = await execFile("git", [
      "-C",
      projectRoot,
      "ls-tree",
      "HEAD",
      "--",
      entry.path,
    ]);
    const commit = tree.trim().split(/\s+/)[2];
    if (commit === undefined) {
      throw new Error(`cannot resolve the gitlink for submodule ${entry.path}`);
    }
    const { stdout: configUrl } = await execFile("git", [
      "-C",
      projectRoot,
      "config",
      "-f",
      ".gitmodules",
      "--get",
      `submodule.${entry.name}.url`,
    ]);
    let url = configUrl.trim();
    if (url.startsWith("./") || url.startsWith("../")) {
      const { stdout: remoteUrl } = await execFile("git", [
        "-C",
        resolve(projectRoot, entry.path),
        "config",
        "--get",
        "remote.origin.url",
      ]);
      url = remoteUrl.trim();
    }
    if (url === "") {
      throw new Error(`cannot resolve the URL for submodule ${entry.path}`);
    }
    sources.push({ type: "git", url, commit, dest: entry.path });
  }
  return sources;
}

/** What the Flathub manifest names as its project source. */
export type ProjectSource =
  | { type: "archive"; url: string; sha256: string }
  | { type: "archive"; path: string };

/**
 * Parse `FLATPAK_SOURCE`, the `url+sha256hex` pair the Flathub workflow exports
 * from the release it just published.
 *
 * A local run has no release to point at, so an unset variable is not an error
 * and the caller builds the tarball instead.
 */
export function parseFlatpakSource(env: string | undefined): ProjectSource | undefined {
  if (env === undefined || env === "") return undefined;
  const match = /^(.+)\+([0-9a-fA-F]{64})$/.exec(env);
  if (match === null) {
    throw new Error(`FLATPAK_SOURCE must be "url+sha256hex", got: ${env}`);
  }
  const [, url, sha256] = match;
  return { type: "archive", url: url!, sha256: sha256!.toLowerCase() };
}

/**
 * The project source the manifest should reference.
 *
 * A published build points at the release asset, so Flathub downloads the same
 * tarball a user can; only a local run builds one and names it by path.
 */
export async function resolveProjectSource(
  projectRoot: string,
  meta: { name: string; version: string },
  outDir: string,
  env: string | undefined = process.env.FLATPAK_SOURCE
): Promise<ProjectSource> {
  const remote = parseFlatpakSource(env);
  if (remote !== undefined) return remote;
  const file = `${meta.name}-${meta.version}.tar.gz`;
  await createProjectTarball(projectRoot, join(outDir, file), meta.name, meta.version);
  return { type: "archive", path: file };
}
