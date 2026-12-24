/** Where the React DevTools frontend listens for backend connections. */
export const DEVTOOLS_HOST = "127.0.0.1";

/** Registration id used by the DevTools consumer in the renderer shim. */
export const DEVTOOLS_HOOK_ID = "io.github.yucling.devtools";

/** Plugin-local IPC channel: preload realm asks its main realm for its port. */
export const DEVTOOLS_PORT_CHANNEL = "devtools.getPort";

/** Argument prefix used to pass the backend port to a DevTools window preload. */
export const DEVTOOLS_PORT_ARG_PREFIX = "--devtools-port=";

const DEVTOOLS_PORT_MIN = 1024;
const DEVTOOLS_PORT_MAX = 65535;

export function isDevtoolsPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= DEVTOOLS_PORT_MIN &&
    value <= DEVTOOLS_PORT_MAX
  );
}

export function parseDevtoolsPortArg(argv: readonly string[]): number | null {
  const arg = argv.find((value) => value.startsWith(DEVTOOLS_PORT_ARG_PREFIX));
  if (arg === undefined) return null;
  const raw = arg.slice(DEVTOOLS_PORT_ARG_PREFIX.length);
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  return isDevtoolsPort(port) ? port : null;
}

export function isOrpheusPageUrl(url: string | URL): boolean {
  try {
    const parsed = typeof url === "string" ? new URL(url) : url;
    return parsed.protocol === "orpheus:" && parsed.hostname === "orpheus";
  } catch {
    return false;
  }
}
