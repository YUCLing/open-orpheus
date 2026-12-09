import { spawn } from "node:child_process";

/** Create a directory tarball with the given directory as top-level entry. */
export function createDirectoryTarball(srcDir: string, dest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", ["czf", dest, "-C", srcDir, "."]);
    tar.on("error", reject);
    tar.on("close", (code) =>
      code === 0 ? resolve(dest) : reject(new Error(`tar exited with code ${code}`))
    );
  });
}
