/**
 * Optional realm metadata for transports.
 *
 * The hub core is neutral: it only forwards whatever `BridgeInfo.meta` the
 * transport supplies to `authorize` and diagnostics. Electron transports use
 * this shape to describe the peer a port talks to.
 */

export type BridgeProcess = "main" | "renderer";
export type BridgeWorld = "main" | "isolated";

export interface Realm {
  readonly process: BridgeProcess;
  readonly world: BridgeWorld;
  readonly windowId?: number;
}
