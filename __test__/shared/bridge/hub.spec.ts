import { describe, expect, it } from "vitest";

import { createHub, memoryPair } from "@shared/bridge";

interface DemoContract {
  echo(value: string): Promise<string>;
  fail(): Promise<void>;
  slow(): Promise<void>;
  events: {
    tick(callback: (value: number) => void): void;
  };
  nested: {
    sum(a: number, b: number): Promise<number>;
  };
}

const implementation = {
  echo: (_ctx: unknown, value: string) => value,
  fail: () => {
    throw new Error("boom");
  },
  slow: () => new Promise<void>(() => {}),
  nested: { sum: (_ctx: unknown, a: number, b: number) => a + b },
};

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function remoteFixture() {
  const [serverSide, clientSide] = memoryPair();
  const serverHub = createHub();
  const mount = serverHub.mount<DemoContract>("demo", implementation as never);
  serverHub.attach(serverSide, { expose: ["demo.**"] });

  const clientHub = createHub();
  const port = clientHub.attach(clientSide, { expose: [] });

  return { serverHub, clientHub, mount, port };
}

describe("hub mounts and local calls", () => {
  it("serves local mounts through the typed endpoint", async () => {
    const hub = createHub();
    hub.mount<DemoContract>("demo", implementation as never);

    const demo = hub.connect<DemoContract>("demo");
    await expect(demo.echo("hello")).resolves.toBe("hello");
    await expect(demo.nested.sum(2, 3)).resolves.toBe(5);
  });

  it("rejects unknown local routes with NoRoute", async () => {
    const hub = createHub();
    const missing = hub.connect<DemoContract>("missing");
    await expect(missing.echo("x")).rejects.toMatchObject({ code: "NoRoute" });
  });

  it("broadcasts typed events to local subscribers", async () => {
    const hub = createHub();
    const mount = hub.mount<DemoContract>("demo", implementation as never);
    const demo = hub.connect<DemoContract>("demo");

    const seen: number[] = [];
    const off = demo.events.tick((value) => seen.push(value));
    mount.emit.tick(1);
    mount.emit.tick(2);

    expect(seen).toEqual([1, 2]);
    off();
    mount.emit.tick(3);
    expect(seen).toEqual([1, 2]);
  });
});

describe("hub over a pair of bridges", () => {
  it("calls a remote mount", async () => {
    const { clientHub, port } = remoteFixture();
    const demo = clientHub.connect<DemoContract>(port, "demo");

    await expect(demo.echo("remote")).resolves.toBe("remote");
    await expect(demo.nested.sum(4, 5)).resolves.toBe(9);
  });

  it("serializes handler errors", async () => {
    const { clientHub, port } = remoteFixture();
    const demo = clientHub.connect<DemoContract>(port, "demo");

    await expect(demo.fail()).rejects.toMatchObject({ code: "RemoteError", message: "boom" });
  });

  it("rejects unexposed routes", async () => {
    const [serverSide, clientSide] = memoryPair();
    const serverHub = createHub();
    serverHub.mount<DemoContract>("demo", implementation as never);
    serverHub.attach(serverSide, { expose: [] });

    const clientHub = createHub();
    const port = clientHub.attach(clientSide, { expose: [] });

    await expect(clientHub.connect<DemoContract>(port, "demo").echo("x")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  it("honours per-mount authorization", async () => {
    const [serverSide, clientSide] = memoryPair();
    const serverHub = createHub();
    serverHub.mount<DemoContract>("demo", implementation as never, { authorize: () => false });
    serverHub.attach(serverSide, { expose: ["**"] });

    const clientHub = createHub();
    const port = clientHub.attach(clientSide, { expose: [] });

    await expect(clientHub.connect<DemoContract>(port, "demo").echo("x")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  it("delivers events to remote subscribers", async () => {
    const { clientHub, port, mount } = remoteFixture();
    const demo = clientHub.connect<DemoContract>(port, "demo");

    const seen: number[] = [];
    const off = demo.events.tick((value) => seen.push(value));
    await flush();

    mount.emit.tick(7);
    await flush();
    expect(seen).toEqual([7]);

    off();
    await flush();
    mount.emit.tick(8);
    await flush();
    expect(seen).toEqual([7]);
  });

  it("keeps id spaces isolated between ports", async () => {
    const [serverA, clientA] = memoryPair();
    const [serverB, clientB] = memoryPair();

    const serverHub = createHub();
    serverHub.mount<DemoContract>("demo", {
      echo: (_ctx: unknown, value: string) => `server:${value}`,
      fail: implementation.fail,
      slow: implementation.slow,
      nested: implementation.nested,
    } as never);
    serverHub.attach(serverA, { expose: ["**"] });
    serverHub.attach(serverB, { expose: ["**"] });

    const hubA = createHub();
    const hubB = createHub();
    const portA = hubA.attach(clientA, { expose: [] });
    const portB = hubB.attach(clientB, { expose: [] });

    const [a, b] = await Promise.all([
      hubA.connect<DemoContract>(portA, "demo").echo("a"),
      hubB.connect<DemoContract>(portB, "demo").echo("b"),
    ]);

    expect(a).toBe("server:a");
    expect(b).toBe("server:b");
  });

  it("rejects pipelined calls through two links as AmbiguousRoute", async () => {
    const [clientSide, relayIn] = memoryPair();
    const [relayOutA] = memoryPair();
    const [relayOutB] = memoryPair();

    const clientHub = createHub();
    const clientPort = clientHub.attach(clientSide, { expose: [] });

    const relay = createHub();
    const down = relay.attach(relayIn, { expose: ["**"] });
    const upA = relay.attach(relayOutA, { expose: [] });
    const upB = relay.attach(relayOutB, { expose: [] });
    relay.bridge(down, upA, { routes: { "**": "$1" } });
    relay.bridge(down, upB, { routes: { "**": "$1" } });

    await expect(
      clientHub.connect<DemoContract>(clientPort, "demo").echo("x")
    ).rejects.toMatchObject({ code: "AmbiguousRoute" });
  });

  it("times out a relayed request that the server never answers", async () => {
    const [clientSide, relayIn] = memoryPair();
    const [relayOut, serverSide] = memoryPair();

    const clientHub = createHub();
    const clientPort = clientHub.attach(clientSide, { expose: [] });

    const relay = createHub();
    const down = relay.attach(relayIn, { expose: ["**"] });
    const up = relay.attach(relayOut, { expose: [] });
    relay.bridge(down, up, { routes: { "demo.**": "demo.$1" }, timeoutMs: 25 });

    const serverHub = createHub();
    serverHub.mount<DemoContract>("demo", implementation as never);
    serverHub.attach(serverSide, { expose: ["demo.**"] });

    await expect(clientHub.connect<DemoContract>(clientPort, "demo").slow()).rejects.toMatchObject({
      code: "Timeout",
    });
  });
});

describe("relay pipeline", () => {
  function relayFixture() {
    const [rendererEnd, preloadDown] = memoryPair();
    const [preloadUp, mainEnd] = memoryPair();

    const renderer = createHub();
    const rendererPort = renderer.attach(rendererEnd, { expose: [] });

    const preload = createHub();
    const downstream = preload.attach(preloadDown, { expose: ["**"] });
    const upstream = preload.attach(preloadUp, { expose: [] });
    const link = preload.bridge(downstream, upstream, {
      routes: {
        "manage.**": "manage.$1",
        "examplePlugin.*": "plugin.example.$1",
      },
    });

    const main = createHub();
    main.mount<DemoContract>("manage", implementation as never);
    const pluginMount = main.mount<DemoContract>("plugin.example", implementation as never);
    main.attach(mainEnd, { expose: ["manage.**", "plugin.example.**"] });

    return { renderer, rendererPort, preload, downstream, upstream, link, main, pluginMount };
  }

  it("relays requests and responses through the middle hub", async () => {
    const { renderer, rendererPort } = relayFixture();
    const manage = renderer.connect<DemoContract>(rendererPort, "manage");

    await expect(manage.echo("through")).resolves.toBe("through");
  });

  it("applies the link route rewrite", async () => {
    const { renderer, rendererPort, pluginMount } = relayFixture();
    const example = renderer.connect<DemoContract>(rendererPort, "examplePlugin");

    await expect(example.echo("rewritten")).resolves.toBe("rewritten");
    pluginMount.emit.tick(1);
  });

  it("relays events back through the link", async () => {
    const { renderer, rendererPort, pluginMount } = relayFixture();
    const example = renderer.connect<DemoContract>(rendererPort, "examplePlugin");

    const seen: number[] = [];
    const off = example.events.tick((value) => seen.push(value));
    await flush();

    pluginMount.emit.tick(42);
    await flush();
    expect(seen).toEqual([42]);

    off();
    await flush();
    pluginMount.emit.tick(43);
    await flush();
    expect(seen).toEqual([42]);
  });

  it("keeps relaying after the link is disposed", async () => {
    const { renderer, rendererPort, link, preload, downstream, upstream } = relayFixture();
    const manage = renderer.connect<DemoContract>(rendererPort, "manage");

    await expect(manage.echo("before")).resolves.toBe("before");
    link.dispose();
    preload.bridge(downstream, upstream, { routes: { "manage.**": "manage.$1" } });

    await expect(manage.echo("after")).resolves.toBe("after");
  });

  it("rejects when a relayed port is disposed", async () => {
    const { renderer, rendererPort, preload, downstream } = relayFixture();
    const manage = renderer.connect<DemoContract>(rendererPort, "manage");

    const call = manage.slow();
    await flush();
    downstream.dispose();

    await expect(call).rejects.toMatchObject({ code: "BridgeClosed" });
    expect(preload).toBeDefined();
  });
});
