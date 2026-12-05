/**
 * Partial typing shared by every keyv store.
 *
 * A schema lists the keys whose values this build knows; any other key stays
 * `unknown`. Both the main-process store and its IPC contract use these types,
 * so they cannot drift apart.
 */

/** Declared value types for a store. */
export type StoreSchema = Record<string, unknown>;

/** Value of a key, typed by the store schema. */
export type StoreValue<S extends StoreSchema, K extends string> = K extends keyof S
  ? S[K]
  : unknown;

/** Emitted after a successful write or deletion. */
export type StoreEvents = {
  change: { key: string; value: unknown };
  delete: { key: string };
};
