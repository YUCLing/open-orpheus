/**
 * Managed windows: one wrapper per Electron window.
 *
 * Importing this module has no side effects. The application-wide hooks (the
 * callback reaper, the quitting hide, the external-window safety net and the
 * layer-shell refusal report) live in [`./bootstrap`], which `src/main.ts`
 * imports once.
 */
export { guiUrl } from "./guiUrl";
export { mainWindow, setMainWindow } from "./mainWindow";
export { layerShellVersion } from "./native";
export type { LayerShellOptions } from "./native";
export { BasicManagedWindow } from "./managed/BasicManagedWindow";
export { BaseWindowManagedWindow } from "./managed/BaseWindowManagedWindow";
export { LayerCaptureWindow } from "./managed/LayerCaptureWindow";
export { ManagedWindow } from "./managed/ManagedWindow";
export type { AnyManagedWindow, BrowserManagedWindow } from "./managed/ManagedWindow";
export { OnDemandWindow } from "./managed/OnDemandWindow";
export { SimpleManagedWindow } from "./managed/SimpleManagedWindow";
export { switchWindowPolicy } from "./switchWindowPolicy";
export type { InputRegion } from "@shared/types/input-region";
export type { OnDemandWindowState, WindowData, WindowEvents } from "./types";
