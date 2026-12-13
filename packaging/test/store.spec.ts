import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fetchPnpmStore, storePlatforms } from "../sources/store.ts";

const execFile = promisify(execFileCb);

/** One package whose install is limited to a single CPU architecture. */
interface FixturePackage {
  name: string;
  cpu: "x64" | "arm64";
}

/** A package that depends on a native package for each architecture. */
const NATIVE = "store-fixture-native";

const FIXTURES: FixturePackage[] = [
  { name: "store-fixture-x64", cpu: "x64" },
  { name: "store-fixture-arm64", cpu: "arm64" },
];

const MANIFESTS: Record<string, object> = {
  [NATIVE]: {
    name: NATIVE,
    version: "1.0.0",
    optionalDependencies: Object.fromEntries(FIXTURES.map((fixture) => [fixture.name, "1.0.0"])),
  },
  ...Object.fromEntries(
    FIXTURES.map((fixture) => [
      fixture.name,
      { name: fixture.name, version: "1.0.0", os: ["linux"], cpu: [fixture.cpu] },
    ])
  ),
};

/** Build the tarball npm expects: one `package/` directory, ustar headers. */
function tarball(manifest: object): Buffer {
  const content = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const header = Buffer.alloc(512);
  header.write("package/package.json", 0);
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.fill(" ", 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  header.write("root", 265);
  header.write("root", 297);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return gzipSync(Buffer.concat([header, content, padding, Buffer.alloc(1024)]));
}

function packument(name: string, base: string): object {
  const archive = tarball(MANIFESTS[name]);
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  return {
    name,
    "dist-tags": { latest: "1.0.0" },
    versions: {
      "1.0.0": {
        ...MANIFESTS[name],
        dist: {
          integrity,
          tarball: `${base}/${name}/-/${name}-1.0.0.tgz`,
        },
      },
    },
    time: { "1.0.0": "2020-01-01T00:00:00.000Z" },
  };
}

describe("vendored pnpm store platforms", () => {
  it("covers every architecture the source package targets", () => {
    expect(JSON.parse(storePlatforms(["amd64", "arm64"]))).toEqual({
      os: ["linux"],
      cpu: ["x64", "arm64"],
      libc: ["glibc"],
    });
  });

  it("does not repeat a platform listed twice", () => {
    expect(JSON.parse(storePlatforms(["arm64", "arm64"])).cpu).toEqual(["arm64"]);
  });
});

describe("vendored pnpm store fetch", () => {
  let root: string;
  let server: Server | undefined;
  let base: string;
  let project: string;
  let previousRuntime: string | undefined;
  let previousPnpm: string | undefined;
  let previousPath: string | undefined;
  const routes = new Map<string, { body: Buffer; type: string }>();

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "oo-store-"));
    project = join(root, "project");
    const runtime = join(root, "runtime");
    await mkdir(project, { recursive: true });
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    // pnpm puts its store operation locks here; a read-only /run/user would
    // otherwise fail every child process.
    previousRuntime = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = runtime;

    server = createServer((request, response) => {
      const route = routes.get(request.url ?? "");
      if (route === undefined) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        "content-type": route.type,
        "content-length": route.body.length,
      });
      response.end(route.body);
    });
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("registry did not bind");
    base = `http://127.0.0.1:${address.port}`;

    for (const name of [NATIVE, ...FIXTURES.map((fixture) => fixture.name)]) {
      routes.set(`/${name}`, {
        body: Buffer.from(JSON.stringify(packument(name, base))),
        type: "application/json",
      });
      routes.set(`/${name}/-/${name}-1.0.0.tgz`, {
        body: tarball(MANIFESTS[name]),
        type: "application/octet-stream",
      });
    }

    // Run the very pnpm that started the tests: resolving `pnpm` on PATH would
    // go through Corepack and may pick (or download) another version outside a
    // project that pins one.
    const pnpm = process.env.npm_execpath;
    if (pnpm !== undefined && basename(pnpm).includes("pnpm")) {
      const bin = join(root, "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "pnpm"), '#!/bin/sh\nexec "$OO_PNPM_EXEC" "$@"\n', {
        mode: 0o755,
      });
      previousPnpm = process.env.OO_PNPM_EXEC;
      previousPath = process.env.PATH;
      process.env.OO_PNPM_EXEC = pnpm;
      process.env.PATH = `${bin}:${process.env.PATH}`;
    }
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({
        name: "store-fixture",
        private: true,
        version: "1.0.0",
        dependencies: { [NATIVE]: "1.0.0" },
      })
    );
    // Hoisted layout lets the test name packages it installed by path; the
    // linker is unrelated to the store contents under test.
    await writeFile(join(project, "pnpm-workspace.yaml"), "nodeLinker: hoisted\n");
    // Only the registry is read from .npmrc; everything else pnpm keeps in
    // pnpm-workspace.yaml.
    await writeFile(join(project, ".npmrc"), `registry=${base}/\n`);
    await execFile("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], { cwd: project });
  }, 120_000);

  afterAll(async () => {
    if (server !== undefined) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previousRuntime;
    if (previousPnpm === undefined) delete process.env.OO_PNPM_EXEC;
    else process.env.OO_PNPM_EXEC = previousPnpm;
    if (previousPath !== undefined) process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });

  it("fetches the native packages of every target architecture", async () => {
    const store = join(root, "store");
    await fetchPnpmStore(project, store, join(root, "cache"), ["amd64", "arm64"]);

    // Installing from the store alone proves both architectures were cached: a
    // host-only fetch would leave the arm64 package out, and pnpm treats an
    // unavailable optional dependency as absent rather than as an error.
    await execFile(
      "pnpm",
      [
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--store-dir",
        store,
        // Without this pnpm re-verifies lockfile entries against the registry
        // even with --offline; the packaging spec disables it for the same
        // reason.
        "--config.minimumReleaseAge=0",
        `--config.supportedArchitectures=${storePlatforms(["amd64", "arm64"])}`,
      ],
      { cwd: project }
    );
    for (const fixture of FIXTURES) {
      await expect(
        stat(join(project, "node_modules", fixture.name, "package.json"))
      ).resolves.toBeDefined();
    }
  }, 120_000);
});
