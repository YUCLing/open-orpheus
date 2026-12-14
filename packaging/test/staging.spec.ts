import { createHash } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { toPackageArch } from "../core/arch.ts";
import { resolveJob } from "../model.ts";
import { planFor } from "../plan.ts";
import { buildSequence } from "../render/sequence.ts";
import { renderDeb } from "../render/deb.ts";
import { renderRpmSpec } from "../render/rpm.ts";
import { FLATPAK_BRANCH, writeFlathubManifest } from "../render/flatpak.ts";
import { bundleManifest, flatpakBundleName } from "../formats/flatpak.ts";
import { dpkgBuildArgs } from "../formats/deb.ts";
import { createSourceArchive } from "../staging.ts";

const execFile = promisify(execFileCb);

async function have(command: string): Promise<boolean> {
  return execFile("sh", ["-c", `command -v ${command}`]).then(
    () => true,
    () => false
  );
}

async function vendorJob() {
  return resolveJob({ format: "deb", intent: "source", mode: "source", toolchain: "vendor" });
}

describe("build sequence", () => {
  it("keeps the vendor sequence offline and architecture-aware", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    expect(sequence).toContain('case "$(uname -m)" in');
    expect(sequence).toContain("node-v24.22.0-linux-x64.tar.xz");
    expect(sequence).toContain("node-v24.22.0-linux-arm64.tar.xz");
    expect(sequence).toContain('echo "missing vendor tree" >&2; exit 1');
    expect(sequence).toContain("pnpm install --offline --frozen-lockfile");
    expect(sequence).not.toContain("rustup.rs");
    expect(sequence).not.toContain("nvm install");
    expect(sequence).not.toContain("cargo install");
  });

  it("keeps the network sequence explicitly online", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "network",
    });
    const sequence = buildSequence(job, planFor(job)).join("\n");

    expect(sequence).toContain("rustup.rs");
    expect(sequence).toContain("cargo install");
    expect(sequence).not.toContain("pnpm install --offline");
  });

  it("stages a prebuilt tree without a toolchain or package manager", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "binary",
      mode: "release",
      arch: toPackageArch(undefined),
      prebuilt: await mkdtemp(join(tmpdir(), "oo-prebuilt-")),
    });
    const sequence = buildSequence(job, planFor(job)).join("\n");

    expect(sequence).toContain("cp -a prebuilt/app/.");
    expect(sequence).not.toContain("pnpm install");
    expect(sequence).not.toContain("rustup");
    expect(sequence).not.toContain("curl");
  });

  it.runIf(process.platform === "linux")(
    "repairs the 0700 app directory the release build starts from",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "oo-release-"));
      const app = join(root, "prebuilt", "app");
      try {
        // The packaged app root is 0700; its contents are not.
        await mkdir(join(app, "resources"), { recursive: true });
        await writeFile(join(app, "open-orpheus"), "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(join(app, "chrome-sandbox"), "", { mode: 0o755 });
        await chmod(join(app, "chrome-sandbox"), 0o4755);
        await chmod(app, 0o700);
        await mkdir(join(root, "prebuilt", "scaffold", "usr", "share"), { recursive: true });

        const job = await resolveJob({
          format: "deb",
          intent: "binary",
          mode: "release",
          arch: toPackageArch(undefined),
          prebuilt: app,
        });
        await execFile("sh", ["-c", buildSequence(job, planFor(job)).join("\n")], { cwd: root });

        const staged = join(root, "packaging", "stage", "usr", "lib", "open-orpheus");
        expect((await stat(staged)).mode & 0o777).toBe(0o755);
        // Directory-only: a recursive chmod here would strip the sandbox's setuid bit.
        expect((await stat(join(staged, "chrome-sandbox"))).mode & 0o7777).toBe(0o4755);
        expect((await stat(join(staged, "open-orpheus"))).mode & 0o777).toBe(0o755);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it("keeps every vendored tool on PATH when pnpm comes from the host", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      tools: { pnpm: "system" },
    });
    const sequence = buildSequence(job, planFor(job)).join("\n");

    // Rust, Node and the wasm toolchain are still unpacked from archives, and
    // the module scripts call them by name.
    expect(sequence).toContain('export PATH="$PWD/.toolchain/.bin:');
    expect(sequence).toContain(".toolchain/.rust/bin");
    expect(sequence).toContain(".toolchain/.binaryen/bin");
    expect(sequence).toContain('tar xf "$BINARYEN_FILE" -C .toolchain --no-same-owner');
    // No pnpm archive is installed in this configuration.
    expect(sequence).not.toContain("npm install -g");
  });

  it("hides Fedora's linker spec from the wasm module build", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    // rust-lld rejects the spec argument for wasm32, and the flag is restored
    // before the app itself is packaged.
    expect(sequence).toContain("redhat-package-notes");
    const strip = sequence.indexOf('export RUSTFLAGS="$(printf');
    const restore = sequence.indexOf('export RUSTFLAGS="$ORIGINAL_RUSTFLAGS"');
    const packageStep = sequence.indexOf("pnpm run package");
    expect(strip).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(strip);
    expect(restore).toBeLessThan(packageStep);
  });

  it("runs only the Rust compiler's installer", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    // `rust-std-*` also ships an install.sh; a bare `rust-*` glob would pass it
    // to the Rust installer as an argument.
    expect(sequence).toContain(".toolchain/rust-[0-9]*/install.sh");
    expect(sequence).not.toContain(".toolchain/rust-*/install.sh");
  });

  it("gives the build a writable HOME without discarding a usable one", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    // sbuild/Copr run the build with HOME=/sbuild-nonexistent, and npm and cargo
    // write caches under it — but a developer's HOME is where rustup keeps its
    // toolchain, so `--toolchain system` must keep it.
    expect(sequence).toContain('[ -w "${HOME:-/nonexistent}" ]');
    expect(sequence).toContain('export HOME="$PWD/.home"');
    expect(sequence).not.toContain("mkdir -p .home\nexport HOME");
  });

  it("stages the Electron runtime in @electron/get's cache layout", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    // One mechanism for both modes: the archive is staged where
    // `@electron/get` looks, and the flag that skips its SHASUMS revalidation
    // is the same one a Flathub build sets.
    expect(sequence).toContain('export XDG_CACHE_HOME="$PWD/vendor/cache"');
    expect(sequence).toContain("export ELECTRON_OFFLINE_BUILD=1");
  });

  it("installs the launch symlink where the FHS packages expect it", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    // Debian and RPM copy packaging/stage/usr; a symlink at bin/ would never
    // ship, and the RPM %files entry would be missing from the build root.
    expect(sequence).toContain("--symlink-path /usr/bin/open-orpheus");
  });

  it("carries no shell-program scaffolding", async () => {
    const job = await vendorJob();
    const sequence = buildSequence(job, planFor(job)).join("\n");

    expect(sequence).not.toContain("main()");
    expect(sequence).not.toContain("detect_arch()");
    // The phases are the plan's, in order: no script hands one to the next.
    expect(planFor(job).map((phase) => phase.kind)).toEqual([
      "toolchain",
      "pnpm",
      "modules",
      "package",
      "scaffold",
    ]);
    expect(sequence).not.toContain("prepare.sh");
  });
});

describe("format splicing", () => {
  it("skips the build-dependency check for a binary package", async () => {
    const release = await resolveJob({
      format: "deb",
      intent: "binary",
      mode: "release",
      arch: toPackageArch(undefined),
      prebuilt: await mkdtemp(join(tmpdir(), "oo-prebuilt-")),
    });
    // A prebuilt tree compiles nothing, and CI has no build-essential.
    expect(dpkgBuildArgs(release)).toContain("-d");

    const source = await vendorJob();
    // A source package's Build-Depends is what its consumers must satisfy.
    expect(dpkgBuildArgs(source)).not.toContain("-d");
  });

  it("hands debian/rules a make-safe copy of the sequence", async () => {
    const job = await vendorJob();
    const { rules } = await renderDeb(job);

    expect(rules).not.toContain("packaging/build.sh");
    // Make would expand a bare `$`, so the recipe carries `$$`.
    expect(rules).toContain("$$PWD/.toolchain/.rust/bin");
    expect(rules).toContain("override_dh_auto_build:");

    if (!(await have("make"))) return;
    const dir = await mkdtemp(join(tmpdir(), "oo-rules-"));
    try {
      await writeFile(join(dir, "rules"), rules);
      const { stdout } = await execFile("make", ["-f", "rules", "-n", "override_dh_auto_build"], {
        cwd: dir,
      });
      // `-n` prints the recipe after make's own expansion: a surviving `$PWD`
      // proves the escaping, since a bare `$P` would have been eaten.
      expect(stdout).toContain("$PWD");
      expect(stdout).toContain("$(uname -m)");
      expect(stdout).not.toContain("$$");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("hands the RPM spec a %build section instead of a script call", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const spec = await renderRpmSpec(job);

    expect(spec).not.toContain("packaging/build.sh");
    expect(spec).toContain("%build\nset -eu");

    if (!(await have("rpmspec"))) return;
    const dir = await mkdtemp(join(tmpdir(), "oo-spec-"));
    try {
      const path = join(dir, "open-orpheus.spec");
      await writeFile(path, spec);
      await execFile("rpmspec", ["-P", path]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exports and bundles the flatpak on the same branch", async () => {
    const job = await resolveJob({
      format: "flatpak",
      intent: "binary",
      mode: "release",
      arch: toPackageArch(undefined),
      prebuilt: await mkdtemp(join(tmpdir(), "oo-prebuilt-")),
    });
    const manifest = bundleManifest(job);

    // Without this field flatpak-builder exports `master`, and the bundle step
    // then fails with "Refspec 'app/…/x86_64/stable' not found".
    expect(manifest.branch).toBe("stable");

    const module = (manifest.modules as Array<{ "build-commands": string[] }>)[0]!;
    // A bundle installs the app tree as-is; see `appSteps`.
    expect(module["build-commands"]).toContain("chmod 0755 /app/lib/open-orpheus");
    expect(FLATPAK_BRANCH).toBe(manifest.branch);
    expect(flatpakBundleName("io.github.yucling.open-orpheus", "amd64")).toBe(
      "io.github.yucling.open-orpheus_stable_x86_64.flatpak"
    );
  });

  it("writes the flatpak module with explicit commands and no duplicated sources", async () => {
    const job = await resolveJob({ format: "flatpak", intent: "source", mode: "flathub" });
    const outDir = await mkdtemp(join(tmpdir(), "oo-flathub-"));
    try {
      const path = await writeFlathubManifest(
        job,
        [
          {
            id: "node",
            kind: "file",
            tool: "node",
            origins: ["nodejs.org v1"],
            url: "https://nodejs.org/dist/v1/node-v1-linux-x64.tar.xz",
            filename: "node-v1-linux-x64.tar.xz",
            onlyArches: ["amd64"],
            declaredDigests: [{ algorithm: "sha256", value: "a".repeat(64) }],
          },
          {
            id: "rust",
            kind: "file",
            tool: "rust",
            origins: ["rust-lang.org 1.0"],
            url: "https://static.rust-lang.org/dist/rust-1.0-x86_64.tar.xz",
            filename: "rust-1.0-x86_64.tar.xz",
            onlyArches: ["amd64"],
            declaredDigests: [{ algorithm: "sha256", value: "c".repeat(64) }],
          },
          {
            // The second archive of the wasm tool axis: Binaryen's release
            // travels with the manifest so the module can run wasm-opt offline.
            id: "binaryen",
            kind: "file",
            tool: "wasm",
            origins: ["binaryen 134.a"],
            url: "https://github.com/WebAssembly/binaryen/releases/download/version_134.a/binaryen-version_134.a-x86_64-linux.tar.gz",
            filename: "binaryen-version_134.a-x86_64-linux.tar.gz",
            onlyArches: ["amd64"],
            declaredDigests: [{ algorithm: "sha256", value: "e".repeat(64) }],
          },
          {
            // Already shipped as generated-node-sources.json; inlining it too
            // is what used to bloat the manifest with every npm tarball.
            id: "generated",
            kind: "file",
            origins: ["generated-node-sources.json[0]"],
            url: "https://registry.npmjs.org/@babel/types/-/types-7.0.0.tgz",
            filename: "@babel__types-7.0.0.tgz",
            declaredDigests: [{ algorithm: "sha512", value: "b".repeat(128) }],
          },
          {
            // Published under its package name, unpacked under the pinned one:
            // the manifest has to carry `dest-filename` or the build looks for
            // a file that is not there.
            id: "pnpm-native",
            kind: "file",
            tool: "pnpm",
            origins: ["pnpm native amd64"],
            url: "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.23.0.tgz",
            filename: "pnpm-exe-x86_64.tgz",
            onlyArches: ["amd64"],
            declaredDigests: [{ algorithm: "sha512", value: "d".repeat(128) }],
          },
        ],
        {
          projectSource: { type: "archive", path: "project.tar.gz" },
          submodules: [],
          generatedNodeSources: "generated-node-sources.json",
          generatedCargoSources: "generated-cargo-sources.json",
        },
        outDir
      );

      const yaml = (await import("yaml")).default;
      const text = await readFile(path, "utf-8");
      const manifest = yaml.parse(text) as {
        modules: Array<{
          "build-commands": string[];
          "build-options": {
            env: Record<string, string>;
            "append-path": string;
            arch: Record<string, { env: Record<string, string> }>;
          };
          sources: Array<string | { url?: string }>;
        }>;
      };
      const module = manifest.modules[0]!;
      const commands = module["build-commands"];

      // Explicit steps, one per entry: no script to call, no `>-` block. The
      // archive name comes from the per-architecture environment.
      expect(commands).toContain('tar xf "$RUST_FILE" -C .toolchain --no-same-owner');
      expect(commands).toContain('tar xf "$BINARYEN_FILE" -C .toolchain --no-same-owner');
      expect(commands).toContain(
        'pnpm install --offline --frozen-lockfile --store-dir "$PWD/flatpak-node/pnpm-store"'
      );
      // The generated sources only download crates; Cargo has to be pointed at
      // them, or an offline module build resolves nothing.
      expect(commands).toContain("cat cargo/config >> .cargo/config.toml");
      // The generated install tree (desktop entry, icons, /bin symlink and the
      // zypak wrapper the manifest's `command:` names) has to reach /app; the
      // app tree is already inside it, so it is not copied a second time.
      expect(commands).toContain("cp -a packaging/stage/. /app/");
      expect(commands.join("\n")).not.toContain("/app/lib/");
      expect(commands.join("\n")).not.toContain("build.sh");
      expect(commands.join("\n")).not.toContain("set -eu");
      expect(text).not.toContain(">-");
      // Every command is a single line in the file, including the long ones.
      expect(text).toContain(
        "      - install -Dm644 packaging/templates/metainfo.xml /app/share/metainfo/io.github.yucling.open-orpheus.metainfo.xml"
      );

      // Each entry needs its environment from the manifest, not from an export.
      expect(module["build-options"].env.HOME).toContain("/.home");
      // The generated sources cache Electron under XDG_CACHE_HOME, where
      // `@electron/get` looks — the same mechanism a source package uses.
      expect(module["build-options"].env.XDG_CACHE_HOME).toBe(
        "/run/build/open-orpheus/flatpak-node/cache"
      );
      expect(module["build-options"].env.ELECTRON_OFFLINE_BUILD).toBe("1");
      // Cargo only understands `true`/`false`: `1` fails dependency resolution.
      expect(module["build-options"].env.CARGO_NET_OFFLINE).toBe("true");
      // Neither mode names a zip directory any more.
      expect(module["build-options"].env.ELECTRON_ZIP_DIR).toBeUndefined();
      // Every vendored tool contributes its directory, wasm-bindgen and
      // wasm-opt included: the audio-effect module invokes both by name.
      expect(module["build-options"]["append-path"]).toContain(".toolchain/.rust/bin");
      expect(module["build-options"]["append-path"]).toContain(".toolchain/.bin");
      expect(module["build-options"]["append-path"]).toContain(".toolchain/.binaryen/bin");

      // The generated files are included by name; their contents are not inlined.
      const sources = module.sources;
      expect(sources).toContain("generated-node-sources.json");
      expect(sources).toContain("generated-cargo-sources.json");
      expect(sources.map((entry) => (typeof entry === "string" ? entry : entry.url))).not.toContain(
        "https://registry.npmjs.org/@babel/types/-/types-7.0.0.tgz"
      );
      // Only the archives the plan unpacks are listed — Node comes from the
      // SDK — and they keep their published names, which the per-arch
      // environment supplies to the commands.
      const urls = sources.map((entry) => (typeof entry === "string" ? entry : entry.url));
      expect(urls).not.toContain("https://nodejs.org/dist/v1/node-v1-linux-x64.tar.xz");
      expect(sources).toContainEqual(
        expect.objectContaining({ url: "https://static.rust-lang.org/dist/rust-1.0-x86_64.tar.xz" })
      );
      expect(sources).toContainEqual(
        expect.objectContaining({
          url: "https://github.com/WebAssembly/binaryen/releases/download/version_134.a/binaryen-version_134.a-x86_64-linux.tar.gz",
          sha256: "e".repeat(64),
          "only-arches": ["x86_64"],
        })
      );
      // flatpak-node-generator ships the Electron runtime itself; listing it
      // again would put a second copy in the manifest.
      expect(urls.join("\n")).not.toContain("electron-v");
      // A published name that differs from the pinned one keeps the pinned one.
      expect(sources).toContainEqual(
        expect.objectContaining({
          url: "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.23.0.tgz",
          "dest-filename": "pnpm-exe-x86_64.tgz",
        })
      );

      const arch = module["build-options"].arch as Record<string, { env: Record<string, string> }>;
      // The names come from the pins, not from the (fake) sources above.
      expect(arch.x86_64!.env.RUST_FILE).toMatch(/^rust-.*-x86_64-unknown-linux-gnu\.tar\.xz$/);
      expect(arch.aarch64!.env.RUST_FILE).toMatch(/^rust-.*-aarch64-unknown-linux-gnu\.tar\.xz$/);
      expect(arch.x86_64!.env.BINARYEN_FILE).toMatch(/^binaryen-version_.*-x86_64-linux\.tar\.gz$/);
      expect(arch.aarch64!.env.BINARYEN_FILE).toMatch(
        /^binaryen-version_.*-aarch64-linux\.tar\.gz$/
      );
      expect(arch.x86_64!.env.PNPM_NATIVE_DIR).toBe("@pnpm/exe.linux-x64");

      // Nothing but the manifest is written.
      expect((await readdir(outDir)).sort()).toEqual(["io.github.yucling.open-orpheus.yaml"]);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === "linux")("execution", () => {
  it("stages a prebuilt tree when the sequence is actually run", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "binary",
      mode: "release",
      arch: toPackageArch(undefined),
      prebuilt: await mkdtemp(join(tmpdir(), "oo-prebuilt-")),
    });
    const dir = await mkdtemp(join(tmpdir(), "oo-run-"));
    try {
      await mkdir(join(dir, "prebuilt", "app", "resources"), { recursive: true });
      await writeFile(join(dir, "prebuilt", "app", "resources", "app.asar"), "x");
      await mkdir(join(dir, "prebuilt", "scaffold", "usr", "bin"), { recursive: true });
      await writeFile(
        join(dir, "prebuilt", "scaffold", "usr", "bin", job.meta.name),
        "#!/bin/sh\n"
      );
      await writeFile(join(dir, "seq.sh"), buildSequence(job, planFor(job)).join("\n"));

      await execFile("sh", ["seq.sh"], { cwd: dir });

      const staged = join(dir, "packaging", "stage");
      expect(await readdir(join(staged, "usr", "lib", job.meta.name, "resources"))).toEqual([
        "app.asar",
      ]);
      expect(await readdir(join(staged, "usr", "bin"))).toEqual([job.meta.name]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("installs exactly the pinned Node for a network toolchain", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "network",
    });
    const installs = buildSequence(job, planFor(job)).filter((line) =>
      line.startsWith("nvm install ")
    );

    // A second, major-only install would switch to the newest patch of that
    // major and build with a Node the pins do not name.
    expect(installs).toEqual([`nvm install ${job.pins.node}`]);
  });

  it("stops at the first missing input", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const dir = await mkdtemp(join(tmpdir(), "oo-run-"));
    try {
      await writeFile(join(dir, "seq.sh"), buildSequence(job, planFor(job)).join("\n"));
      const failure = await execFile("sh", ["seq.sh"], { cwd: dir }).then(
        () => undefined,
        (error: { stderr: string }) => error.stderr
      );
      expect(failure).toContain("missing vendor tree");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("builds the same upstream tarball every time", async () => {
    const root = await mkdtemp(join(tmpdir(), "oo-source-"));
    const source = join(root, "open-orpheus-0.22.1");
    await mkdir(join(source, "debian"), { recursive: true });
    await writeFile(join(source, "debian/changelog"), "open-orpheus (0.22.1-1) noble;\n");
    await writeFile(join(source, "README"), "hello\n");

    const first = join(root, "first.tar.gz");
    const second = join(root, "second.tar.gz");
    await createSourceArchive(source, first);
    // A different mtime must not change the bytes: the same tarball is uploaded
    // once per Ubuntu series, and the archive compares checksums.
    await utimes(join(source, "README"), new Date(0), new Date(1_000_000));
    await createSourceArchive(source, second);

    const digest = async (path: string) =>
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    expect(await digest(first)).toBe(await digest(second));
    await rm(root, { recursive: true, force: true });
  });
});
