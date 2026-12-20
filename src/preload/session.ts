/**
 * Per-document identity for messages crossing from a preload to main.
 *
 * A reloaded document gets a new value, so late messages addressed to the
 * previous document cannot match the current one.
 */
export function createSessionId(): string {
  const crypto = globalThis.crypto as Crypto | undefined;
  return (
    crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}
