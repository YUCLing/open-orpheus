export interface Disposable {
  dispose(): void;
}

/**
 * Dispose `target` when this document unloads.
 *
 * Returns a function that removes the listener, for tests and HMR. Disposal
 * lives in the preload transport layer so the shared hub stays DOM-agnostic.
 */
export function disposeOnUnload(target: Disposable): () => void {
  const onUnload = (): void => target.dispose();
  window.addEventListener("unload", onUnload);
  return () => window.removeEventListener("unload", onUnload);
}
