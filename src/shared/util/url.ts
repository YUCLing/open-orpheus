/**
 * Whether a URL safe internal app URL.
 */
export function isAppUrl(url: string | URL): boolean {
  try {
    const { protocol, hostname } = typeof url === "string" ? new URL(url) : url;
    return protocol === "orpheus:" && hostname === "orpheus";
  } catch {
    return false;
  }
}
