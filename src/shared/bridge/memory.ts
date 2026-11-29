/**
 * In-memory bridge for unit tests and in-process relays.
 *
 * Frames are delivered on a microtask so relay code observes the same
 * asynchronous ordering as a real IPC hop, without Electron.
 */

import type { Bridge, BridgeInfo } from "./hub";
import type { Frame } from "./protocol";

let pairCounter = 0;

export class MemoryBridge<Meta = unknown> implements Bridge<Meta> {
  readonly info: BridgeInfo<Meta>;

  private readonly handlers = new Set<(frame: Frame) => void>();
  private peer: MemoryBridge | null = null;
  private closed = false;

  constructor(info: BridgeInfo<Meta>) {
    this.info = info;
  }

  send(frame: Frame): void {
    const peer = this.peer;
    if (this.closed || !peer) return;
    queueMicrotask(() => {
      if (peer.closed) return;
      for (const handler of peer.handlers) handler(frame);
    });
  }

  onFrame(handler: (frame: Frame) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  close(): void {
    this.closed = true;
    this.handlers.clear();
    this.peer = null;
  }

  /** Link two ends together. Internal to `memoryPair`. */
  static link(left: MemoryBridge, right: MemoryBridge): void {
    left.peer = right;
    right.peer = left;
  }
}

/**
 * Create a connected pair of bridges. The two ends get distinct ids so a
 * hub on either side can mount and attach independently.
 */
export function memoryPair<Meta = undefined>(
  leftMeta?: Meta,
  rightMeta?: Meta
): [MemoryBridge<Meta>, MemoryBridge<Meta>] {
  const id = ++pairCounter;
  const left = new MemoryBridge<Meta>({ id: `memory-${id}-left`, meta: leftMeta as Meta });
  const right = new MemoryBridge<Meta>({ id: `memory-${id}-right`, meta: rightMeta as Meta });
  MemoryBridge.link(left, right);
  return [left, right];
}
