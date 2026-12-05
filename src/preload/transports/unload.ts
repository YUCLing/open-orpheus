export interface Disposable {
  dispose(): void;
}

/**
 * Dispose `target` once this document is actually going away.
 *
 * `pagehide` replaces the deprecated `unload` event. A persisted (`bfcache`)
 * page can be restored, so keep its bridge alive until a non-persisted hide.
 */
export function disposeOnPageHide(target: Disposable): () => void {
  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    target.dispose();
  };
  window.addEventListener("pagehide", onPageHide);
  return () => window.removeEventListener("pagehide", onPageHide);
}
