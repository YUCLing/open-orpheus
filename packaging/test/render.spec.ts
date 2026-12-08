import { describe, expect, it } from "vitest";

import { renderDeb } from "../render/deb.ts";
import { renderRpmSpec } from "../render/rpm.ts";
import { resolveJob } from "../model.ts";

describe("metadata rendering", () => {
  it("renders Debian control and rules for a vendor source package", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const files = await renderDeb(job);
    expect(files.control).toContain(
      "Build-Depends: debhelper-compat (= 13), build-essential, tar, xz-utils"
    );
    expect(files.control).toContain("Depends: ${misc:Depends}, libgtk-3-0, libnss3");
    expect(files.rules).toContain("override_dh_auto_build:");
    expect(files.rules).not.toContain("build.sh");
    expect(files.rules).toContain("chmod 4755");
    expect(files["source/format"]).toContain("3.0 (quilt)");
  });

  it("renders the network toolchain build dependencies", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "network",
    });
    const files = await renderDeb(job);
    expect(files.control).toContain("curl, git, tar");
    expect(files.control).not.toContain("python3");
  });

  it("names the xz tools the distribution actually packages", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const spec = await renderRpmSpec(job);
    // Fedora calls the package `xz`; the Debian name is rejected before build.
    expect(spec).toContain("xz");
    expect(spec).not.toContain("xz-utils");
  });

  it("keeps cargo's vendored .orig files through dh_clean", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const { rules } = await renderDeb(job);

    // dh_clean deletes `*.orig`; cargo verifies Cargo.toml.orig against the
    // vendored checksums, so the vendor tree has to be excluded.
    expect(rules).toContain("override_dh_clean:");
    expect(rules).toContain("dh_clean -X vendor/cargo");
  });

  it("stops the debian build recipe on the first failure", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const { rules } = await renderDeb(job);
    // `.ONESHELL` runs the whole recipe in one shell, so make would otherwise
    // judge it by its last command alone.
    expect(rules).toContain("override_dh_auto_build:\n\tset -e");
  });

  it("declares the distro packages a system toolchain borrows", async () => {
    const deb = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      tools: { node: "system" },
    });
    // A clean build root installs only what the package declares.
    expect((await renderDeb(deb)).control).toContain("build-essential, nodejs");

    const rpm = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      tools: { node: "system", pnpm: "system" },
    });
    const spec = await renderRpmSpec(rpm);
    expect(spec).toContain("BuildRequires:");
    expect(spec).toContain("nodejs");
    expect(spec).toContain("pnpm");
  });

  it("renders an offline RPM spec with vendor source and no BuildArch", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const spec = await renderRpmSpec(job);
    expect(spec).toContain("%build\nset -eu");
    expect(spec).not.toContain("build.sh");
    expect(spec).toContain("Source1:");
    expect(spec).toContain("BuildRequires:");
    expect(spec).not.toContain("BuildArch:");
    expect(spec).not.toContain("--install-tools");
    expect(spec).not.toContain("rustup");
  });
});
