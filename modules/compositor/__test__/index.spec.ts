import { expect, test } from "vitest";

test("module can load", async () => {
  const compositor = await import("../index");
  expect(typeof compositor.clearWindowPopupPolicy).toBe("function");
  expect(typeof compositor.cancelWindowPointerAxisCapture).toBe("function");
  expect(typeof compositor.captureCursorEnter).toBe("function");
  expect(typeof compositor.getPopupCapability).toBe("function");
  expect(typeof compositor.isWindowActivated).toBe("function");
  expect(typeof compositor.latestWindowPress).toBe("function");
  expect(typeof compositor.captureWindowNextPointerAxis).toBe("function");
  expect(typeof compositor.drainWindowCallbacks).toBe("function");
  expect(typeof compositor.dragWindow).toBe("function");
  expect(typeof compositor.getUniqueDisplayId).toBe("function");
  expect(typeof compositor.setWindowAsBackground).toBe("function");
  expect(typeof compositor.getWindowOutputDisplayId).toBe("function");
  expect(typeof compositor.isWindowKeyboardFocused).toBe("function");
  expect(typeof compositor.layerShellVersion).toBe("function");
  expect(typeof compositor.setWindowLayerShell).toBe("function");
  expect(typeof compositor.setWindowLayerShellSize).toBe("function");
  expect(typeof compositor.setWindowPopupPolicy).toBe("function");
  expect(typeof compositor.supportsNativeWaylandPopup).toBe("function");
  expect(typeof compositor.configureWindowSession).toBe("function");
  expect(typeof compositor.setWindowSessionName).toBe("function");
  expect(typeof compositor.getWindowSessionCapability).toBe("function");
});

test("reports the display server it detected", async () => {
  const { isWayland, isX11 } = await import("../index");
  expect(typeof isWayland()).toBe("boolean");
  expect(typeof isX11()).toBe("boolean");
  // The proxy only ever sits on one display protocol.
  expect(isWayland() && isX11()).toBe(false);
});

test("reports session-management capability", async () => {
  const { getWindowSessionCapability, configureWindowSession, WindowSessionReason } =
    await import("../index");
  const capability = getWindowSessionCapability();
  expect(typeof capability.supported).toBe("boolean");
  expect(capability.reason === null || typeof capability.reason === "string").toBe(true);
  expect(typeof configureWindowSession("test-session", WindowSessionReason.Launch)).toBe("boolean");
});

test("decorates titles and reports popup capabilities", async () => {
  const { decorateWindowTitle, getPopupCapability, supportsNativeWaylandPopup } =
    await import("../index");
  expect(decorateWindowTitle("window-id", "A title")).toContain("A title");
  expect(typeof supportsNativeWaylandPopup()).toBe("boolean");
  expect(typeof getPopupCapability()).toBe("object");
});
