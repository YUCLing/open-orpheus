import { describe, expect, it } from "vitest";

import { createClient, type BridgeSurface } from "@shared/bridge";

interface DemoContract {
  echo(value: string): Promise<string>;
  fail(): Promise<void>;
  events: {
    tick(callback: (value: number) => void): void;
  };
}

function fakeSurface(): BridgeSurface {
  let nextId = 0;
  const subscriptions = new Map<number, (payload: unknown) => void>();

  return {
    request: async (route, args) => {
      if (route === "demo.echo") return { ok: true, value: args[0] };
      return { ok: false, error: { name: "BridgeError", message: "no", code: "NoRoute" } };
    },
    subscribe: (route, callback) => {
      const id = ++nextId;
      subscriptions.set(id, callback);
      EXPECTED_ROUTE(route);
      return id;
    },
    unsubscribe: (id) => {
      subscriptions.delete(id);
    },
  };
}

function EXPECTED_ROUTE(route: string): void {
  if (route !== "demo.tick") throw new Error(`unexpected route ${route}`);
}

describe("renderer client", () => {
  it("builds method routes and unwraps results", async () => {
    const client = createClient(fakeSurface());
    const demo = client.connect<DemoContract>("demo");

    await expect(demo.echo("hi")).resolves.toBe("hi");
    await expect(demo.fail()).rejects.toMatchObject({ code: "NoRoute" });
  });

  it("builds event routes and unsubscribes", () => {
    const client = createClient(fakeSurface());
    const demo = client.connect<DemoContract>("demo");

    const off = demo.events.tick(() => {});
    off();
  });
});
