import { describe, expect, it, vi } from "vitest";

import type { Bridge, BridgeInfo } from "@shared/bridge/hub";
import { createHub } from "@shared/bridge/hub";
import type { Frame } from "@shared/bridge/protocol";

interface DemoContract {
  echo(value: string): Promise<string>;
  slow(): Promise<void>;
  events: {
    tick(callback: (value: number) => void): void;
  };
}

class FakeBridge implements Bridge<unknown> {
  readonly info: BridgeInfo<unknown>;
  readonly sent: Frame[] = [];
  private readonly handlers = new Set<(frame: Frame) => void>();

  constructor(id: string) {
    this.info = { id, meta: {} };
  }

  send(frame: Frame): void {
    this.sent.push(frame);
  }

  onFrame(handler: (frame: Frame) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  close(): void {
    this.handlers.clear();
  }

  inject(frame: Frame): void {
    for (const handler of this.handlers) handler(frame);
  }
}

function createDemoHub() {
  const hub = createHub();
  const mount = hub.mount<DemoContract>("demo", {
    echo: async (_ctx: unknown, value: string) => `echo:${value}`,
    slow: () => new Promise<void>(() => {}),
  } as never);
  return { hub, mount };
}

describe("hub safety", () => {
  it("keeps local and remote subscriptions in separate id spaces", () => {
    const { hub, mount } = createDemoHub();
    const bridge = new FakeBridge("peer");
    const port = hub.attach(bridge);

    const seen: number[] = [];
    const unsubscribe = hub.connect<DemoContract>(port, "remote").events.tick((value: number) => {
      seen.push(value);
    });

    // Incoming subscription uses the same numeric id as the local one.
    bridge.inject({ t: "sub", id: 1, route: "demo.tick", chain: [] });
    bridge.inject({ t: "evt", id: 1, payload: [42] });

    expect(seen).toEqual([42]);

    const before = bridge.sent.filter((frame) => frame.t === "evt").length;
    mount.emit.tick(7);
    expect(bridge.sent.filter((frame) => frame.t === "evt")).toHaveLength(before + 1);

    unsubscribe();
    port.dispose();
  });

  it("cancels remote work when a link is disposed", () => {
    const hub = createHub();
    const client = new FakeBridge("client");
    const server = new FakeBridge("server");
    const clientPort = hub.attach(client);
    const serverPort = hub.attach(server);
    const link = hub.bridge(clientPort, serverPort, { routes: { "**": "$1" } });

    client.inject({ t: "sub", id: 1, route: "lyrics.tick", chain: [] });
    client.inject({ t: "req", id: 2, route: "lyrics.load", args: [], chain: [] });

    link.dispose();

    expect(server.sent).toContainEqual(expect.objectContaining({ t: "unsub", id: 1 }));
    expect(server.sent).toContainEqual(expect.objectContaining({ t: "cancel", id: 2 }));
  });

  it("rejects calls made through a port or hub that is already closed", async () => {
    const hub = createHub();
    const bridge = new FakeBridge("peer");
    const port = hub.attach(bridge);
    const endpoint = hub.connect<DemoContract>(port, "remote");

    port.dispose();
    await expect(endpoint.echo("x")).rejects.toMatchObject({ code: "BridgeClosed" });

    const secondHub = createHub();
    const secondPort = secondHub.attach(new FakeBridge("second-peer"));
    const secondEndpoint = secondHub.connect<DemoContract>(secondPort, "remote");
    secondHub.dispose();
    await expect(secondEndpoint.echo("x")).rejects.toMatchObject({ code: "BridgeClosed" });
  });

  it("does not let a stale mount handle remove a replacement mount's subscriptions", () => {
    const hub = createHub();
    const first = hub.mount<DemoContract>("demo", {
      echo: async (_ctx: unknown, value: string) => value,
      slow: () => new Promise<void>(() => {}),
    } as never);
    first.dispose();

    const second = hub.mount<DemoContract>("demo", {
      echo: async (_ctx: unknown, value: string) => `new:${value}`,
      slow: () => new Promise<void>(() => {}),
    } as never);
    const seen: number[] = [];
    const off = hub.connect<DemoContract>("demo").events.tick((value: number) => {
      seen.push(value);
    });

    first.dispose();
    second.emit.tick(3);
    expect(seen).toEqual([3]);

    off();
    second.dispose();
    hub.dispose();
  });

  it("turns a malformed request into an error response", () => {
    const { hub } = createDemoHub();
    const bridge = new FakeBridge("peer");
    hub.attach(bridge);

    expect(() =>
      bridge.inject({ t: "req", id: 1, route: {}, args: [], chain: [] } as never)
    ).not.toThrow();

    const response = bridge.sent.find((frame) => frame.t === "res");
    expect(response).toMatchObject({
      t: "res",
      id: 1,
      ok: false,
      error: { code: "InvalidFrame" },
    });
  });

  it("drops stale state and late frames when the document session changes", async () => {
    const { hub, mount } = createDemoHub();
    const bridge = new FakeBridge("peer");
    hub.attach(bridge);

    bridge.inject({ t: "sub", id: 1, route: "demo.tick", chain: [], session: "a" });
    mount.emit.tick(1);
    expect(bridge.sent.some((frame) => frame.t === "evt" && frame.session === "a")).toBe(true);

    bridge.inject({ t: "req", id: 1, route: "demo.echo", args: ["x"], chain: [], session: "b" });
    await vi.waitFor(() => {
      expect(
        bridge.sent.some(
          (frame) => frame.t === "res" && frame.id === 1 && frame.session === "b" && frame.ok
        )
      ).toBe(true);
    });

    bridge.sent.length = 0;
    mount.emit.tick(2);
    expect(bridge.sent.filter((frame) => frame.t === "evt")).toHaveLength(0);

    bridge.inject({ t: "evt", id: 1, payload: [99], session: "a" });
    expect(bridge.sent.filter((frame) => frame.t === "res")).toHaveLength(0);
  });

  it("drops a response from a request that belonged to the previous session", async () => {
    const hub = createHub();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hub.mount("slow", {
      slow: async () => {
        await gate;
        return "late";
      },
    } as never);
    const bridge = new FakeBridge("peer");
    hub.attach(bridge);

    bridge.inject({ t: "req", id: 1, route: "slow.slow", args: [], chain: [], session: "a" });
    bridge.inject({ t: "req", id: 2, route: "slow.slow", args: [], chain: [], session: "b" });

    release();
    await vi.waitFor(() => {
      expect(bridge.sent.some((frame) => frame.t === "res" && frame.id === 2)).toBe(true);
    });
    expect(
      bridge.sent.some((frame) => frame.t === "res" && frame.id === 1 && frame.session === "a")
    ).toBe(false);
  });
});
