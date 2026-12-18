/**
 * Packaging configuration.
 *
 * App identity (`name`, `version`, `description`, `author`) comes from
 * `package.json`. Toolchain pins come from `tools/config/toolchain.ts`. This
 * file owns only the packaging-specific values that neither provides.
 */
import type { Icons } from "./payload/icons.ts";

export type Arch = "amd64" | "arm64";
export type Format = "deb" | "rpm" | "appimage" | "flatpak";
export type Intent = "binary" | "source";
export type Mode = "release" | "source" | "flathub";
export type Toolchain = "vendor" | "network" | "system";
/** Where the install tree is rooted: a distro `/usr` tree or a Flatpak `/app`. */
export type Layout = "fhs" | "flatpak";

export interface PackagingConfig {
  app: {
    id: string;
    homepage: string;
    squirrel: { name: string; title: string; setupIcon: string };
    summary: string;
    description: string;
    icons: Icons;
  };
  flatpak: {
    runtime: string;
    sdk: string;
    base: string;
    runtimeVersion: string;
    baseVersion: string;
    sdkExtension: string;
    finishArgs: string[];
    metainfo: string;
  };
  deb: {
    section: string;
    buildDepends: string[];
    depends: string[];
  };
  rpm: {
    release: string;
    buildRequires: string[];
    requires: string[];
  };
  appimage: {
    runtime: Record<Arch, { url: string; sha256: string }>;
  };
  arches: Arch[];
  /** Source cache and work root live below this directory. */
  workRoot: string;
}

export const packagingConfig: PackagingConfig = {
  app: {
    id: "io.github.yucling.open-orpheus",
    squirrel: {
      name: "OpenOrpheus",
      title: "Open Orpheus",
      setupIcon: "assets/icon_256.ico",
    },
    homepage: "https://github.com/YUCLing/open-orpheus",
    summary: "An open-source Netease Cloud Music client",
    description:
      "An open-source Netease Cloud Music client\n" +
      "An open-source implementation of Netease Cloud Music's Orpheus browser host.",
    icons: {
      "256x256": "assets/icon_256.png",
      "512x512": "assets/icon_512.png",
      scalable: "assets/icon.svg",
    },
  },
  flatpak: {
    runtime: "org.freedesktop.Platform",
    sdk: "org.freedesktop.Sdk",
    base: "org.electronjs.Electron2.BaseApp",
    runtimeVersion: "26.08",
    baseVersion: "26.08",
    sdkExtension: "org.freedesktop.Sdk.Extension.node24",
    finishArgs: [
      "--socket=wayland",
      "--socket=fallback-x11",
      "--share=ipc",
      "--device=dri",
      "--socket=pulseaudio",
      "--share=network",
      "--talk-name=org.kde.StatusNotifierWatcher",
      "--own-name=io.github.yucling.OpenOrpheus",
    ],
    metainfo: "packaging/templates/metainfo.xml",
  },
  deb: {
    section: "sound",
    buildDepends: ["debhelper-compat (= 13)", "dh-apparmor", "build-essential"],
    depends: ["libgtk-3-0", "libnss3"],
  },
  rpm: {
    release: "1%{?dist}",
    buildRequires: ["gcc", "gcc-c++", "make"],
    requires: ["(nss or mozilla-nss)", "gtk3"],
  },
  appimage: {
    runtime: {
      amd64: {
        url: "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64",
        sha256: "617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46",
      },
      arm64: {
        url: "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-aarch64",
        sha256: "9a72a744d221576c9347ec074243acc5c3c7568896b12714e0e82e9f0bf47900",
      },
    },
  },
  arches: ["amd64", "arm64"],
  workRoot: "out/.work",
};
