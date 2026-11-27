export * from "./protocol";
export * from "./routes";
export * from "./endpoint";
export * from "./hub";
export * from "./memory";
export * from "./client";
export * from "./constants";
export * from "./realm";

import { createHub } from "./hub";
import type { Realm } from "./realm";

/**
 * The realm-local hub. Each process/context gets its own instance through this
 * module: main has one, each preload has one, and the renderer main world has
 * one.
 */
export const Hub = createHub<Realm>();
