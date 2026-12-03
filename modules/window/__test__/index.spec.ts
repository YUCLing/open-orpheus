import { expect, test } from "vitest";

test("module can load", async () => {
  const window = await import("../index");
  expect(typeof window.clearWindowPopupPolicy).toBe("function");
  expect(typeof window.cancelWindowPointerAxisCapture).toBe("function");
  expect(typeof window.captureCursorEnter).toBe("function");
  expect(typeof window.getPopupCapability).toBe("function");
  expect(typeof window.isWindowActivated).toBe("function");
  expect(typeof window.latestWindowPress).toBe("function");
  expect(typeof window.captureWindowNextPointerAxis).toBe("function");
  expect(typeof window.drainWindowCallbacks).toBe("function");
  expect(typeof window.getUniqueDisplayId).toBe("function");
  expect(typeof window.getWindowOutputDisplayId).toBe("function");
  expect(typeof window.isWindowKeyboardFocused).toBe("function");
  expect(typeof window.layerShellVersion).toBe("function");
  expect(typeof window.setWindowLayerShell).toBe("function");
  expect(typeof window.setWindowLayerShellSize).toBe("function");
  expect(typeof window.setWindowPopupPolicy).toBe("function");
  expect(typeof window.supportsNativeWaylandPopup).toBe("function");
});

test("reports the desktop environment for this platform", async () => {
  const { getDesktopEnvironment } = await import("../index");
  const environment = getDesktopEnvironment();
  if (process.platform === "win32") {
    expect(environment).toBe(2);
  } else if (process.platform === "darwin") {
    expect(environment).toBe(3);
  } else {
    expect([0, 1, 4]).toContain(environment);
  }
});

test("decorates titles and reports popup capabilities", async () => {
  const { decorateWindowTitle, getPopupCapability, supportsNativeWaylandPopup } =
    await import("../index");
  expect(decorateWindowTitle("window-id", "A title")).toContain("A title");
  expect(typeof supportsNativeWaylandPopup()).toBe("boolean");
  expect(typeof getPopupCapability()).toBe("object");
});
