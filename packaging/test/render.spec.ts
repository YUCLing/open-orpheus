import { describe, expect, it } from "vitest";

import { renderDeb, retagRevision, retargetChangelog } from "../render/deb.ts";
import { dpkgBuildArgs, sourceFiles } from "../formats/deb.ts";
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
      "Build-Depends: debhelper-compat (= 13), dh-apparmor, build-essential, tar, xz-utils"
    );
    expect(files.control).toContain("Depends: ${misc:Depends}, libgtk-3-0, libnss3");
    expect(files.rules).toContain("override_dh_auto_build:");
    expect(files.rules).not.toContain("build.sh");
    expect(files.rules).toContain("chmod 4755");
    expect(files["source/format"]).toContain("3.0 (quilt)");
  });

  it("ships an AppArmor profile that allows unprivileged user namespaces", async () => {
    const job = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const files = await renderDeb(job);

    // Ubuntu 23.10+ restricts unprivileged user namespaces; the Electron
    // sandbox still needs them, so the package ships a userns profile.
    expect(files["apparmor/open-orpheus"]).toContain("abi <abi/4.0>");
    expect(files["apparmor/open-orpheus"]).toContain(
      "profile open-orpheus /usr/lib/open-orpheus/open-orpheus flags=(unconfined)"
    );
    expect(files["apparmor/open-orpheus"]).toContain("userns,");
    expect(files["open-orpheus.install"]).toBe("debian/apparmor/open-orpheus etc/apparmor.d\n");

    expect(files.rules).toContain(
      "override_dh_install:\n\tset -e\n\tdh_install\n\tdh_apparmor --profile-name=open-orpheus -popen-orpheus"
    );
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

    // The wasm tool axis is two binaries, and only the distribution can
    // provide wasm-bindgen and wasm-opt.
    const wasm = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      tools: { wasm: "system" },
    });
    const control = (await renderDeb(wasm)).control;
    expect(control).toContain("wasm-bindgen");
    expect(control).toContain("binaryen");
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

  it("retargets the changelog at an Ubuntu series", () => {
    const changelog = "open-orpheus (0.22.0-1) unstable; urgency=medium\n\n  * Release.\n";
    const retargeted = retargetChangelog(changelog, "noble");

    // The PPA only accepts the series it publishes for.
    expect(retargeted.split("\n")[0]).toBe("open-orpheus (0.22.0-1) noble; urgency=medium");
    expect(retargeted).toContain("  * Release.");
  });

  it("asks dpkg to sign the source package when a key is given", async () => {
    const key = "2F3ABD60AEEC35762552C9DF28602B3B436F6EBE";
    const signed = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
      sign: key,
    });
    // `-us`/`-uc` would suppress the signature, so they must be absent.
    expect(dpkgBuildArgs(signed)).toEqual(["-S", "-sa", `-k${key}`]);

    const unsigned = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    expect(dpkgBuildArgs(unsigned)).toEqual(["-S", "-sa", "-us", "-uc"]);
  });

  it("exports the whole uploadable source package", () => {
    const files = sourceFiles([
      "open-orpheus_0.22.1-1.dsc",
      "open-orpheus_0.22.1.orig.tar.gz",
      "open-orpheus_0.22.1-1.debian.tar.xz",
      "open-orpheus_0.22.1-1_source.changes",
      "open-orpheus_0.22.1-1_source.buildinfo",
      "open-orpheus_0.22.1-1_amd64.deb",
      "open-orpheus_0.22.1.orig.base.tar.gz",
    ]);

    // `dput` needs the .changes, and the .changes lists the .buildinfo.
    expect(files).toEqual([
      "open-orpheus_0.22.1-1.dsc",
      "open-orpheus_0.22.1.orig.tar.gz",
      "open-orpheus_0.22.1-1.debian.tar.xz",
      "open-orpheus_0.22.1-1_source.changes",
      "open-orpheus_0.22.1-1_source.buildinfo",
    ]);
  });

  it("normalizes the mode of the staged app directory", async () => {
    const job = await resolveJob({
      format: "rpm",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    const spec = await renderRpmSpec(job);

    // The staged app dir arrives 0700; rpm has no dh_fixperms to repair it.
    expect(spec).toContain("chmod 0755 packaging/stage/usr/lib/open-orpheus");
    const install = spec.slice(spec.indexOf("%install"));
    expect(install).toContain("find %{buildroot} -type d -exec chmod 0755 {} +");

    // Directory-only, and before the setuid bit is set.
    const sandbox = install.indexOf("chmod 4755 %{buildroot}/usr/lib/%{name}/chrome-sandbox");
    expect(install.indexOf("find %{buildroot} -type d")).toBeLessThan(sandbox);

    const deb = await resolveJob({
      format: "deb",
      intent: "source",
      mode: "source",
      toolchain: "vendor",
    });
    expect((await renderDeb(deb)).rules).toContain(
      "chmod 0755 packaging/stage/usr/lib/open-orpheus"
    );
  });

  it("gives each series its own Debian revision", () => {
    const changelog = "open-orpheus (0.22.1-1) jammy; urgency=medium\n\n  * Release.\n";
    const retagged = retagRevision(changelog, "1~jammy1");

    // Two series may not upload the same `.debian.tar.*` name, so the revision
    // has to carry the series.
    expect(retagged.split("\n")[0]).toBe("open-orpheus (0.22.1-1~jammy1) jammy; urgency=medium");
  });
});
