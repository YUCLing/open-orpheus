/**
 * URL for a frontend route, honouring the Vite dev server when one is running.
 *
 * `route` is a path within the renderer, e.g. `/mini-player`.
 */
export function guiUrl(route = "/"): string {
  const path = route.startsWith("/") ? route : `/${route}`;
  return GUI_VITE_DEV_SERVER_URL ? `${GUI_VITE_DEV_SERVER_URL}${path}` : `gui://frontend${path}`;
}
