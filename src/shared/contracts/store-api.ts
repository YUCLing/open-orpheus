import type { StoreSchema, StoreValue } from "../store";

/**
 * The IPC shape shared by the app's keyv stores (settings and userdata).
 *
 * The store schema types known keys; keys outside it stay `unknown`. Both
 * stores expose the same commands, so one bridge module serves both.
 */
export interface StoreContract<S extends StoreSchema = StoreSchema> {
  events: {
    change(callback: (key: string, value: unknown) => void): Promise<void>;
    delete(callback: (key: string) => void): Promise<void>;
  };
  get<K extends string>(key: K): Promise<StoreValue<S, K>>;
  get(keys: string[]): Promise<(unknown | undefined)[]>;
  set<K extends string>(key: K, value: StoreValue<S, K>): Promise<boolean>;
  setMany(entries: { key: string; value: unknown }[]): Promise<boolean[]>;
  delete(key: string): Promise<boolean>;
  deleteMany(key: string[]): Promise<boolean[]>;
}
