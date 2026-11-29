declare global {
  interface Window {
    readonly platform: NodeJS.Platform;
    readonly versions: NodeJS.ProcessVersions;
  }
}

/**
 * Window facts exposed by the preload with `contextBridge.exposeInMainWorld`
 * before the app boots. They are immutable for the lifetime of the document.
 */
export const platform = window.platform;
export const versions = window.versions;
