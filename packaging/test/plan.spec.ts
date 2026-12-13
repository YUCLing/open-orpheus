import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { resolveJob } from "../model.ts";
import { toPackageArch } from "../core/arch.ts";
import { planFor, toolchainPlan, vendorsSource } from "../plan.ts";
import { archivedAxes } from "../sources/generate.ts";
import { toolchainFiles } from "../sources/model.ts";

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Release jobs stage a packaged app, so the path has to exist to resolve. */
async function prebuilt(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oo-prebuilt-"));
  created.push(dir);
  return dir;
}

/** The plan's sources by tool name, which is what an assertion wants. */
function toolNames(job: Awaited<ReturnType<typeof resolveJob>>) {
  const phase = planFor(job).find((candidate) => candidate.kind === "toolchain");
  if (phase?.kind !== "toolchain") throw new Error("no toolchain phase");
  const { node, rust, wasm, pnpm } = phase.plan;
  return { node: node.name, rust: rust.name, wasm: wasm.name, pnpm: pnpm.name };
}

describe("packaging model and plan", () => {
  it("resolves a vendor source job with both architectures", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    expect(job.arches).toEqual(["amd64", "arm64"]);
    expect(job.pins.node).toMatch(/^\d+\./);
    expect(job.pins.rust).toMatch(/^\d+\./);
  });

  it("keeps network source mode without a vendor tree", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "network",
    });
    const phases = planFor(job);
    expect(phases.map((phase) => phase.kind)).toEqual([
      "toolchain",
      "pnpm",
      "modules",
      "package",
      "scaffold",
    ]);
    expect(toolNames(job)).toEqual({
      node: "network",
      rust: "network",
      wasm: "network",
      pnpm: "network",
    });
  });

  it("keeps a pinned wasm-bindgen for the Flathub module", async () => {
    const job = await resolveJob({ format: "flatpak", intent: "source", mode: "flathub" });

    // The Node SDK extension provides Node, and nothing provides wasm-bindgen,
    // which the audio-effect module invokes by name.
    expect(toolNames(job)).toEqual({
      node: "system",
      rust: "vendor",
      wasm: "vendor",
      pnpm: "vendor",
    });
    // Cargo needs the generated source replacement before the module builds.
    expect(planFor(job).map((phase) => phase.kind)).toContain("cargo");
  });

  it("refuses a network toolchain in flathub mode", async () => {
    const job = await resolveJob({
      format: "flatpak",
      intent: "source",
      mode: "flathub",
      tools: { node: "network" },
    });

    // The manifest's commands run in separate shells, and its build is offline:
    // an nvm/rustup install could not survive into the next command.
    expect(() => planFor(job)).toThrow(/flathub mode has no network toolchain for node/);
  });

  it("vendors a source package when one tool is overridden to vendor", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "system",
      tools: { rust: "vendor" },
    });
    // The preset says `system`, but the resolved plan unpacks a Rust archive, so
    // the package has to carry it.
    expect(vendorsSource(job)).toBe(true);
    const plain = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "network",
    });
    expect(vendorsSource(plain)).toBe(false);
  });

  it("resolves archives only for the tools the plan vendors", async () => {
    const mixed = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "system",
      tools: { rust: "vendor" },
    });
    // Node, pnpm and wasm-bindgen come from the host: fetching and archiving
    // their pins would bloat the source package for nothing.
    expect(archivedAxes(toolchainPlan(mixed))).toEqual(["rust"]);

    const vendor = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    expect(archivedAxes(toolchainPlan(vendor))).toEqual(["node", "rust", "wasm", "pnpm"]);
  });

  it("pins the Electron runtime the offline build unpacks", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    expect(job.pins.electron).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("derives matching toolchain filenames for both architectures", () => {
    const pins = {
      node: "24.22.0",
      rust: "1.100.1",
      wasmBindgen: "0.2.130",
      binaryen: "134.a",
      pnpm: "12.23.0",
    };
    expect(toolchainFiles(pins, "amd64").rust).toContain("x86_64-unknown-linux-gnu");
    expect(toolchainFiles(pins, "arm64").rust).toContain("aarch64-unknown-linux-gnu");
    expect(toolchainFiles(pins, "amd64").pnpmNative).toBe("pnpm-exe-x86_64.tgz");
    expect(toolchainFiles(pins, "arm64").pnpmNative).toBe("pnpm-exe-aarch64.tgz");
    expect(toolchainFiles(pins, "amd64").binaryen).toBe(
      "binaryen-version_134.a-x86_64-linux.tar.gz"
    );
    expect(toolchainFiles(pins, "arm64").binaryen).toBe(
      "binaryen-version_134.a-aarch64-linux.tar.gz"
    );
  });

  it("overrides one tool of a preset", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      tools: { node: "system" },
    });

    expect(toolNames(job)).toEqual({
      node: "system",
      rust: "vendor",
      wasm: "vendor",
      pnpm: "vendor",
    });
  });

  it("keys the offline install off the pnpm source, not the preset", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      tools: { pnpm: "network" },
    });

    expect(planFor(job).find((phase) => phase.kind === "pnpm")).toMatchObject({ offline: false });
  });

  it("rejects an unknown tool source", async () => {
    await expect(
      resolveJob({
        format: "rpm",
        intent: "source",
        mode: "source",
        tools: { node: "sdk" as never },
      })
    ).rejects.toThrow(/unknown source for node: sdk/);
  });

  it("defaults a release job to the host architecture", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "binary",
      mode: "release",
      prebuilt: await prebuilt(),
    });

    expect(job.arch).toBe(toPackageArch(undefined));
  });

  it("writes AppImage output under its own directory name", async () => {
    const host = toPackageArch(undefined);
    const job = await resolveJob({
      format: "appimage",
      intent: "binary",
      mode: "release",
      arch: host,
      prebuilt: await prebuilt(),
    });
    // Forge's tree keeps the format's spelling; the makers use the same helper.
    expect(job.outDir.endsWith(`out/make/AppImage/${host}`)).toBe(true);
  });

  it("says a packaged app is needed when the prebuilt tree is missing", async () => {
    await expect(
      resolveJob({
        format: "flatpak",
        intent: "binary",
        mode: "release",
        prebuilt: "/nonexistent/open-orpheus-linux-x64",
      })
    ).rejects.toThrow(
      /packaged app not found: \/nonexistent\/open-orpheus-linux-x64[\s\S]*pnpm package/
    );
  });

  it("refuses a release job for an architecture this host cannot build", async () => {
    const other = toPackageArch(undefined) === "amd64" ? "arm64" : "amd64";

    await expect(
      resolveJob({
        format: "deb",
        intent: "binary",
        mode: "release",
        arch: other,
        prebuilt: await prebuilt(),
      })
    ).rejects.toThrow(/matching architecture/);
  });
});
