import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Display, Rectangle } from "electron";

interface FakeDisplay extends Display {
  workArea: Rectangle;
}

const hoisted = vi.hoisted(() => ({
  dir: "",
  wayland: false,
  x11: true,
  displays: [] as FakeDisplay[],
  primaryId: 1,
  configureSession: vi.fn(() => true),
  sessionName: vi.fn(() => true),
  capability: vi.fn((): { supported: boolean; reason?: string } => ({ supported: true })),
  shutdownTasks: [] as unknown[],
  writeGate: null as { promise: Promise<void>; release: () => void } | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async writeFile(...args: Parameters<typeof actual.writeFile>) {
      const target = args[0];
      if (hoisted.writeGate && typeof target === "string" && target.endsWith(".tmp")) {
        await hoisted.writeGate.promise;
      }
      return actual.writeFile(...args);
    },
  };
});

vi.mock("../../src/main/folders", () => ({ data: hoisted.dir }));

vi.mock("../../src/main/util/platform", () => ({
  isWayland: () => hoisted.wayland,
  isX11: () => hoisted.x11,
}));

vi.mock("../../src/main/util/display", () => ({
  getDisplayUniqueId: (display: { id: number }) => String(display.id),
}));

vi.mock("../../src/main/window/bindings", () => ({
  configureWindowSession: hoisted.configureSession,
  setWindowSessionName: hoisted.sessionName,
  getWindowSessionCapability: hoisted.capability,
}));

vi.mock("../../src/main/lifecycle", () => ({
  registerShutdownTask: (task: unknown) => hoisted.shutdownTasks.push(task),
}));

function intersects(a: Rectangle, b: Rectangle): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

vi.mock("electron", () => ({
  screen: {
    getAllDisplays: () => hoisted.displays,
    getPrimaryDisplay: () =>
      hoisted.displays.find((display) => display.id === hoisted.primaryId) ?? hoisted.displays[0],
    getDisplayMatching: (bounds: Rectangle) =>
      hoisted.displays.find((display) => intersects(display.bounds, bounds)) ??
      hoisted.displays.find((display) => display.id === hoisted.primaryId) ??
      hoisted.displays[0],
  },
}));

function makeDisplay(id: number, workArea: Rectangle): FakeDisplay {
  return {
    id,
    label: `Display ${id}`,
    bounds: workArea,
    workArea,
    scaleFactor: 1,
    rotation: 0,
    internal: false,
    touchSupport: "unknown",
    monochrome: false,
    colorDepth: 24,
    colorSpace: "srgb",
    depthPerComponent: 8,
    detected: true,
  } as unknown as FakeDisplay;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function fakeWindow(bounds: Rectangle) {
  return {
    isDestroyed: () => false,
    getNormalBounds: () => bounds,
  } as unknown as import("electron").BrowserWindow;
}

let placement: typeof import("../../src/main/window/placement");
const placementPath = () => join(hoisted.dir, "window-placement.json");

beforeAll(async () => {
  hoisted.dir = await mkdtemp(join(tmpdir(), "open-orpheus-placement-"));
  placement = await import("../../src/main/window/placement");
});

afterEach(() => {
  // A failed assertion must not leave the mocked write gate unresolved for the
  // next test's flush.
  hoisted.writeGate?.release();
  hoisted.writeGate = null;
});

afterAll(async () => {
  placement?.__testing.reset();
  await rm(hoisted.dir, { recursive: true, force: true });
});

beforeEach(async () => {
  hoisted.writeGate = null;
  await placement.flushWindowPlacement();
  placement.__testing.reset();
  hoisted.wayland = false;
  hoisted.x11 = true;
  hoisted.primaryId = 1;
  hoisted.displays = [
    makeDisplay(1, { x: 0, y: 0, width: 1920, height: 1080 }),
    makeDisplay(2, { x: 1920, y: 0, width: 1920, height: 1080 }),
  ];
  hoisted.configureSession.mockReset();
  hoisted.configureSession.mockReturnValue(true);
  hoisted.sessionName.mockReset();
  hoisted.sessionName.mockReturnValue(true);
  hoisted.capability.mockReset();
  hoisted.capability.mockReturnValue({ supported: true });
  hoisted.shutdownTasks.length = 0;
  delete process.env.OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE;
  await rm(placementPath(), { force: true });
});

describe("placement geometry", () => {
  it("restores a saved display-relative position", () => {
    const bounds = placement.resolvePlacement(
      {
        schema: 1,
        displayId: "2",
        dx: 100,
        dy: 50,
        width: 800,
        height: 600,
        updatedAt: 1,
      },
      hoisted.displays,
      hoisted.displays[0]
    );

    expect(bounds).toEqual({ x: 2020, y: 50, width: 800, height: 600 });
  });

  it("falls back to the primary display when the saved display is gone", () => {
    const bounds = placement.resolvePlacement(
      {
        schema: 1,
        displayId: "removed",
        dx: 200,
        dy: 100,
        width: 640,
        height: 480,
        updatedAt: 1,
      },
      hoisted.displays,
      hoisted.displays[0]
    );

    expect(bounds).toEqual({ x: 200, y: 100, width: 640, height: 480 });
  });

  it("clamps a window that would otherwise be lost off-screen", () => {
    const bounds = placement.fitBoundsToDisplay(
      { dx: -5000, dy: 5000, width: 3000, height: 2000 },
      hoisted.displays[0]
    );

    expect(bounds.width).toBe(1920);
    expect(bounds.height).toBe(1080);
    expect(bounds.x).toBe(-1920 + 64);
    expect(bounds.y).toBe(1080 - 64);
  });

  it("returns null when there is no display", () => {
    expect(
      placement.resolvePlacement(
        {
          schema: 1,
          displayId: "1",
          dx: 0,
          dy: 0,
          width: 100,
          height: 100,
          updatedAt: 0,
        },
        [],
        undefined
      )
    ).toBeNull();
  });
});

describe("local placement", () => {
  it("loads, restores, records and persists normal bounds", async () => {
    const original = {
      schema: 1,
      sessionId: "session-1",
      windows: {
        main: {
          schema: 1,
          displayId: "2",
          dx: 100,
          dy: 50,
          width: 800,
          height: 600,
          updatedAt: 1,
        },
      },
    };
    await writeFile(placementPath(), JSON.stringify(original), "utf8");

    await placement.initializeWindowPlacement();
    expect(placement.getWindowPlacement().kind).toBe("local-bounds");
    expect(hoisted.configureSession).toHaveBeenCalledWith("session-1", "Launch");

    expect(placement.getWindowPlacement().prepare("window-1", "main", {})).toMatchObject({
      x: 2020,
      y: 50,
      width: 800,
      height: 600,
    });

    placement
      .getWindowPlacement()
      .save("main", fakeWindow({ x: 2000, y: 60, width: 900, height: 700 }));
    await placement.flushWindowPlacement();

    const saved = JSON.parse(await readFile(placementPath(), "utf8")) as {
      sessionId: string;
      windows: Record<string, { displayId: string; dx: number; dy: number }>;
    };
    expect(saved.sessionId).toBe("session-1");
    expect(saved.windows.main).toMatchObject({ displayId: "2", dx: 80, dy: 60 });
  });

  it("creates and persists a session id for a fresh document", async () => {
    await placement.initializeWindowPlacement();
    const saved = JSON.parse(await readFile(placementPath(), "utf8")) as {
      sessionId: string;
    };
    expect(saved.sessionId.length).toBeGreaterThan(0);
    expect(hoisted.configureSession).toHaveBeenCalledWith(saved.sessionId, "Launch");
  });

  it("waits for an in-flight write before a concurrent flush resolves", async () => {
    await placement.initializeWindowPlacement();
    placement
      .getWindowPlacement()
      .save("main", fakeWindow({ x: 1, y: 2, width: 300, height: 200 }));

    const gate = deferred();
    hoisted.writeGate = gate;
    const first = placement.flushWindowPlacement();
    const second = placement.flushWindowPlacement();
    let secondResolved = false;
    void second.then(() => {
      secondResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(secondResolved).toBe(false);

    gate.release();
    hoisted.writeGate = null;
    await Promise.all([first, second]);
    expect(secondResolved).toBe(true);

    const saved = JSON.parse(await readFile(placementPath(), "utf8")) as {
      windows: Record<string, unknown>;
    };
    expect(saved.windows.main).toBeDefined();
  });

  it("ignores a corrupt document and keeps running", async () => {
    await writeFile(placementPath(), "{not json", "utf8");

    await expect(placement.initializeWindowPlacement()).resolves.toBeUndefined();
    expect(placement.getWindowPlacement().kind).toBe("local-bounds");
    const saved = JSON.parse(await readFile(placementPath(), "utf8")) as {
      sessionId: string;
      windows: Record<string, unknown>;
    };
    expect(saved.sessionId.length).toBeGreaterThan(0);
    expect(saved.windows).toEqual({});
  });
});

describe("single-instance guard", () => {
  it("disables placement when single-instance protection is bypassed", async () => {
    const previous = process.env.OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE;
    process.env.OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE = "1";
    try {
      await placement.initializeWindowPlacement();
      expect(placement.getWindowPlacement().kind).toBe("disabled");
      expect(hoisted.configureSession).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) {
        delete process.env.OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE;
      } else {
        process.env.OPEN_ORPHEUS_IGNORE_SINGLE_INSTANCE = previous;
      }
    }
  });
});

describe("Wayland placement", () => {
  it("registers names and leaves bounds to the compositor", async () => {
    hoisted.wayland = true;
    hoisted.x11 = false;

    await placement.initializeWindowPlacement();
    expect(placement.getWindowPlacement().kind).toBe("wayland-session");
    expect(placement.getWindowPlacement().prepare("window-1", "main", { width: 10 })).toEqual({
      width: 10,
    });
    expect(hoisted.sessionName).toHaveBeenCalledWith("window-1", "main");

    placement.getWindowPlacement().release("window-1", "main");
    expect(hoisted.sessionName).toHaveBeenCalledTimes(1);
    expect(hoisted.sessionName).toHaveBeenCalledWith("window-1", "main");
  });

  it("does not record bounds on Wayland", async () => {
    hoisted.wayland = true;
    hoisted.x11 = false;
    await placement.initializeWindowPlacement();

    placement
      .getWindowPlacement()
      .save("main", fakeWindow({ x: 10, y: 20, width: 30, height: 40 }));
    await placement.flushWindowPlacement();

    const saved = JSON.parse(await readFile(placementPath(), "utf8")) as {
      windows: Record<string, unknown>;
    };
    expect(saved.windows).toEqual({});
  });

  it("treats an unknown display server as Wayland when the environment says so", async () => {
    hoisted.wayland = false;
    hoisted.x11 = false;
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    try {
      await placement.initializeWindowPlacement();
      expect(placement.getWindowPlacement().kind).toBe("wayland-session");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
