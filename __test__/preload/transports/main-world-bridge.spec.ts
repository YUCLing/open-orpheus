import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
}));

import { createHub } from "@shared/bridge/hub";
import { MainWorldBridge } from "@preload/transports/main-world-bridge";

interface DemoContract {
  echo(value: string): Promise<string>;
  events: {
    tick(callback: (value: number) => void): void;
  };
}

describe("MainWorldBridge", () => {
  it("serves local mounts without tripping loop detection", async () => {
    const hub = createHub();
    hub.mount<DemoContract>("demo", { echo: async (_ctx, value) => value });

    const bridge = new MainWorldBridge();
    hub.attach(bridge);

    await expect(bridge.request("demo.echo", ["hi"])).resolves.toEqual({
      ok: true,
      value: "hi",
    });

    bridge.close();
    hub.dispose();
  });

  it("delivers events to surface subscribers", async () => {
    const hub = createHub();
    const mount = hub.mount<DemoContract>("demo", { echo: async (_ctx, value) => value });

    const bridge = new MainWorldBridge();
    hub.attach(bridge);

    const seen: number[] = [];
    const id = bridge.subscribe("demo.tick", (...args) => {
      seen.push(args[0] as number);
    });
    mount.emit.tick(1);
    expect(seen).toEqual([1]);

    bridge.unsubscribe(id);
    mount.emit.tick(2);
    expect(seen).toEqual([1]);

    bridge.close();
    hub.dispose();
  });
});
