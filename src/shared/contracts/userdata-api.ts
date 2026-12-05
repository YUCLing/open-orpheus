import type { Userdata } from "@shared/userdata";

import type { StoreContract } from "./store-api";

/** Userdata is exposed over the shared store contract, typed by `Userdata`. */
export type UserdataContract = StoreContract<Userdata>;
