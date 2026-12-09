import type { UserdataContract } from "@shared/contracts/userdata-api";
import type { StoreValue } from "@shared/store";
import type { Userdata } from "@shared/userdata";

import { getBridge } from "./bridge";

const api = getBridge<UserdataContract>("userdata");

export async function get<K extends keyof Userdata & string>(key: K): Promise<Userdata[K]> {
  return (await api.get(key)) as Userdata[K];
}

export async function set<K extends keyof Userdata & string>(
  key: K,
  value: Userdata[K]
): Promise<boolean> {
  return await api.set(key, value as StoreValue<Userdata, K>);
}
