import type { ManagedWindow } from "./managed/ManagedWindow";

/**
 * Move a window to the other lifecycle policy.
 *
 * The bound window is dismissed and recreated by `create`; everything the
 * wrapper recorded (`name`, size limits, always-on-top, native input regions)
 * moves to the replacement, and so do the position and size it currently has —
 * a window the user moved or resized comes back where it was. A window that was
 * on screen, or was waiting to appear, is shown again, so the switch is only
 * visible as a re-created window, not as a disappearing one.
 *
 * The layer-shell policy moves with the rest. A window class that registers its
 * own policy does it for the surface it creates, so the replacement is a layer
 * surface right away; policy registered on the discarded wrapper is carried
 * over to the replacement's id, and can only take effect on the surface the
 * replacement creates afterwards, because `create` has already built one by the
 * time the hand-off happens.
 */
export function switchWindowPolicy(
  current: ManagedWindow | null,
  create: () => ManagedWindow
): ManagedWindow {
  const bounds = current?.window?.getBounds();
  const wasVisible = current?.wantsToBeVisible() ?? false;
  current?.destroy();
  const next = create();
  LOGGER.debug(
    { previousWindowId: current?.id, windowId: next.id, wasVisible },
    "Switched window lifecycle policy"
  );
  current?.transferStateTo(next);
  // After the state has moved: the replacement may have been created already.
  if (bounds && next.window) {
    next.window.setBounds(bounds);
    // The replacement was constructed before the hand-off, so record the
    // bounds it just inherited instead of relying on a later move event.
    next.savePlacement();
  }
  if (wasVisible) {
    void next.show();
  }
  return next;
}
