import Emittery from "emittery";
import { Keyv, KeyvHooks } from "keyv";
import { KeyvSqlite } from "@keyv/sqlite";

import type { StoreEvents, StoreSchema, StoreValue } from "@shared/store";
import { nativeDb } from "../database";
import createKeyvSqliteDriver from "./KeyvSqliteDriver";

export type { StoreEvents, StoreSchema, StoreValue };

/**
 * A `Keyv` store with typed reads and writes.
 *
 * Like `Keyv`, unknown keys stay usable; only the keys in the schema are typed.
 */
export type Store<S extends StoreSchema> = {
  get(keys: string[]): Promise<(unknown | undefined)[]>;
  get<K extends string>(key: K): Promise<StoreValue<S, K>>;
  getMany<K extends string>(keys: K[]): Promise<(StoreValue<S, K> | undefined)[]>;
  set<K extends string>(key: K, value: StoreValue<S, K>, ttl?: number): Promise<boolean>;
} & Omit<Keyv, "get" | "set" | "getMany">;

/**
 * A default only counts when the key is declared on the defaults object itself.
 * Inherited keys (`constructor`, `toString`, `__proto__`, ...) must read as
 * "no default", otherwise a store without defaults returns functions or the
 * prototype object for them.
 */
function defaultFor(defaults: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(defaults, key) ? defaults[key] : undefined;
}

export interface StoreOptions {
  /** Value returned for a key that is not stored yet. */
  defaults?: Record<string, unknown>;
}

export interface CreatedStore<S extends StoreSchema> {
  kv: Store<S>;
  events: Emittery<StoreEvents>;
}

/**
 * Creates a store for one namespace, on the shared native connection.
 *
 * Each namespace gets its own adapter: the namespace lives on the adapter, so
 * two namespaces cannot share one. The native database itself is shared, and
 * every statement is serialized by it.
 */
export function createKeyvStore<S extends StoreSchema>(
  namespace: string,
  options: StoreOptions = {}
): CreatedStore<S> {
  const { defaults = {} } = options;
  const keyv = new Keyv({
    namespace,
    store: new KeyvSqlite({ driver: createKeyvSqliteDriver(nativeDb) }),
  });
  const events = new Emittery<StoreEvents>();

  const get = keyv.get.bind(keyv);
  keyv.get = async (keyOrKeys) => {
    if (Array.isArray(keyOrKeys)) return get(keyOrKeys);
    const value = await get(keyOrKeys);
    const fallback = defaultFor(defaults, keyOrKeys);
    return value === undefined && fallback !== undefined ? fallback : value;
  };

  const getMany = keyv.getMany.bind(keyv);
  keyv.getMany = async (keys) => {
    const values = await getMany(keys);
    keys.forEach((key, index) => {
      const fallback = defaultFor(defaults, key);
      if (values[index] === undefined && fallback !== undefined) values[index] = fallback;
    });
    return values;
  };

  const set = keyv.set.bind(keyv);
  keyv.set = async (key, value, ttl) => {
    const result = await set(key, value, ttl);
    if (result) void events.emit("change", { key, value });
    return result;
  };

  keyv.onHook(KeyvHooks.AFTER_SET_MANY, ({ entries, values }) => {
    for (const [index, { key, value }] of entries.entries()) {
      if (values[index] !== true) continue;
      void events.emit("change", { key, value });
    }
  });
  keyv.onHook(KeyvHooks.AFTER_DELETE, ({ key, value }) => {
    const keys = Array.isArray(key) ? key : [key];
    const results = Array.isArray(value) ? value : [value];
    keys.forEach((deletedKey, index) => {
      if (results[index] === true) void events.emit("delete", { key: deletedKey });
    });
  });

  return { kv: keyv as unknown as Store<S>, events };
}
