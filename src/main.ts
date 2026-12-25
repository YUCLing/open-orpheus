import path from "node:path";
import os from "node:os";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

import { app, dialog, Menu, protocol, session } from "electron";

import started from "electron-squirrel-startup";

// Setup logger as early as possible
import logger from "./main/logger";

// We want to hook compositor connections as early as possible.
import "./main/window/bindings";

// Handle errors as early as possible
import "./main/error";

import {
  data as dataDir,
  disableHardwareAccelerationFlag,
  streamerTemp as streamerTempDir,
  userdata as userdataDir,
} from "./main/folders";
import { prepareDeviceId } from "./main/device";
import packManager from "./main/pack";
import "./main/window/bootstrap";
import registerAsProtocolClient from "./main/protocol";
import { toError } from "@shared/util/error";
import { installLifecycle } from "./main/lifecycle";
import { checkEnvFlagPresent } from "./main/util/env";

import type WebPack from "./main/packs/WebPack";

import showPackageDownloadWindowIfNecessary from "@main/startup/package";
import { setUserAgent, allowDefaultSessionMediaAccess } from "@main/startup/session";
import setupProxy from "@main/startup/proxy";
import { cleanupDownloadTemp } from "@main/startup/download";
import { openFileHandler, openUrlHandler, secondInstanceHandler } from "@main/startup/handler";
import { onWebContentCreated } from "@main/startup/app";

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

// Enforce single instance
if (!("OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE" in process.env) && !app.requestSingleInstanceLock()) {
  app.quit();
}

installLifecycle();

protocol.registerSchemesAsPrivileged([
  {
    scheme: "orpheus",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: "gui",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: "audio",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      bypassCSP: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: "assets",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

app.setPath("userData", userdataDir);

app.setAppUserModelId("com.squirrel.OpenOrpheus.OpenOrpheus");

// Allow NCM to hack on `window.channel`
// see https://github.com/electron/electron/blob/c2a0ec9931096ec83441521c8a75449cae96cd85/shell/renderer/api/electron_api_context_bridge.cc#L37
// see https://github.com/YUCLing/open-orpheus/pull/105#issue-4520228513
app.commandLine.appendSwitch("enable-features", "ContextBridgeMutability");
app.commandLine.appendSwitch("disable-features", "MediaSessionService");

if (existsSync(disableHardwareAccelerationFlag)) {
  app.disableHardwareAcceleration();
}

if (app.isPackaged && !checkEnvFlagPresent("ENABLE_ELECTRON_MENUS"))
  // Tell Electron we don't need a menu before Electron tries to create one,
  // this benefits the startup time
  Menu.setApplicationMenu(null);

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.on("ready", async () => {
  try {
    LOGGER.info({ version: app.getVersion(), packaged: app.isPackaged }, "Application ready");

    // Make sure data directory exists
    await mkdir(path.join(dataDir), { recursive: true });

    setUserAgent();
    allowDefaultSessionMediaAccess();

    const openOrpheusSession = session.fromPartition("open-orpheus");

    await import("./main/gui").then((m) => {
      // Register GUI scheme for Open Orpheus session now, package download window might need it
      m.default(openOrpheusSession.protocol);
    });

    if (await showPackageDownloadWindowIfNecessary()) {
      // Returning `true` means the app should quit
      return;
    }

    // See main/startup/app.ts for details
    app.on("web-contents-created", onWebContentCreated);

    // Initialize schemes and get registrars
    const [registerOrpheusScheme, registerAudioScheme, registerAssetsScheme] = await Promise.all([
      import("./main/orpheus").then((m) => m.default),
      import("./main/audio").then((m) => m.default),
      import("./main/assets").then((m) => m.default),
    ]);

    // Register for default session
    registerOrpheusScheme(protocol);
    registerAudioScheme(protocol);
    registerAssetsScheme(protocol);

    // Register for Open Orpheus session
    registerOrpheusScheme(openOrpheusSession.protocol);
    registerAssetsScheme(openOrpheusSession.protocol);

    LOGGER.info({ schemes: ["orpheus", "audio", "assets"] }, "Protocol schemes registered");

    await import("./main/database").then(async (m) => {
      await m.initializeDatabases();
      await import("./main/settings").then((m) => m.initialize());
      await import("./main/userdata").then((m) => m.initialize());
      await import("./main/startup/logging").then((m) => m.initializeLogSettings());
    });

    LOGGER.info("Databases and stores initialized");

    // Load saved window placements and claim ownership before any managed
    // window exists. The Wayland session must know its stable id first.
    await import("./main/window/placement").then((m) => m.initializeWindowPlacement());

    // Publish lyrics on D-Bus. Linux-only and fire-and-forget: the native
    // module is loaded lazily, and startup must not wait for the session bus.
    if (os.platform() === "linux") {
      void import("./main/lyrics/dbus")
        .then((m) => m.createDbusLyricsService())
        .catch((err) =>
          logger.warn(
            { name: "dbus-lyrics", err: toError(err) },
            "Failed to start the D-Bus lyrics service"
          )
        );
    }

    await Promise.all([
      // Install the tray icon
      import("./main/tray"),
      // Set temp dir for streamer and run cleanup
      import("./main/audio/OnlineStreamer").then(async (m) => {
        m.OnlineStreamer.tempDir = streamerTempDir;
        // This will be done in the background, the OnlineStreamer will know what files are
        // currently being used, cleanup will only clean the leftovers from previous usages.
        m.OnlineStreamer.cleanup().catch((e) => {
          logger.error(
            { name: "loader", err: toError(e) },
            `Failed to cleanup OnlineStreamer temporary files`
          );
        });
      }),
      cleanupDownloadTemp(),
      import("./main/afp"),
      import("./main/fonts"),
      import("./main/mediaSession").then((m) => m.createMediaSession()),
      import("./main/channel"),
      import("./main/request").then(async (m) => {
        m.setupRequestInterceptors();

        await setupProxy(m, [session.defaultSession, openOrpheusSession]);
      }),
      prepareDeviceId().then(async () => {
        // Initialize initial cookies
        await (await import("./main/cookie")).default();
      }),
      packManager.getPack<WebPack>("web").readPack(),
      import("./main/windows/desktop-lyrics").then(async (m) => {
        // Create desktop lyrics window
        await m.default();
      }),
      import("./main/windows/mini-player").then(async (m) => {
        // Create mini player window
        await m.default();
      }),
    ]);

    LOGGER.info("Startup services initialized");

    // Discover plugins and register preload IPC before creating the main window.
    // Main-process plugins are activated after the main window is created.
    const pluginSystem = await import("./main/plugin").then((m) => m.installPluginSystem());

    // Create main window
    await (await import("./main/windows/main")).default();

    LOGGER.info("Main window created");

    void pluginSystem?.activateAll().catch((error: unknown) => {
      LOGGER.error({ err: error }, "Plugin activation failed");
    });

    // TODO: Maybe only do this on first launch?
    // Register as orpheus:// clent
    registerAsProtocolClient();

    // Run a update check
    void import("./main/update")
      .then((m) => m.checkUpdate())
      .catch((err) => LOGGER.warn({ err: toError(err) }, "Failed to check for updates"));
  } catch (error) {
    LOGGER.fatal({ err: toError(error) }, "Failed to initialize the application");
    if (error) {
      dialog.showErrorBox(
        "Initialization Failed",
        "An error occurred during application initialization. Open Orpheus will now exit.\n\nDetails:\n" +
          (toError(error).stack ?? toError(error).message)
      );
    }
    app.exit(1);
  }
});

app.on("open-file", openFileHandler);
app.on("open-url", openUrlHandler);
app.on("second-instance", secondInstanceHandler);
