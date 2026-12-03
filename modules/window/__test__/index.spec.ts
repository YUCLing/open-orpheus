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
