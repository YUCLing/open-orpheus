import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  frameListener: null as null | ((event: unknown, frame: unknown) => void),
}));

vi.mock("electron", () => ({
  ipcMain: {
    on: (_channel: string, listener: (event: unknown, frame: unknown) => void) => {
      hoisted.frameListener = listener;
    },
  },
}));

import { windowHub } from "@main/bridge/window";

interface DemoContract {
  echo(value: string): Promise<string>;
  events: {
    tick(callback: (value: number) => void): void;
  };
}

function fakeContents(id: number) {
  const sent: unknown[] = [];
  return {
    contents: {
      id,
      send: (_channel: string, frame: unknown) => sent.push(frame),
      isDestroyed: () => false,
      once: vi.fn(),
    } as never,
    sent,
  };
}

describe("windowHub", () => {
  it("lets the window reach its own mounts", async () => {
    const { contents, sent } = fakeContents(7);
    const hub = windowHub(contents);
    hub.mount<DemoContract>("demo", { echo: async (_ctx, value) => value });

    hoisted.frameListener?.(
      { sender: { id: 7 } },
      {
        t: "req",
        id: 1,
        route: "demo.echo",
        args: ["hi"],
        chain: [],
      }
    );

    await vi.waitFor(() => expect(sent).toContainEqual({ t: "res", id: 1, ok: true, value: "hi" }));
  });

  it("accepts event subscriptions from the window", () => {
    const { contents, sent } = fakeContents(8);
    const hub = windowHub(contents);
    hub.mount<DemoContract>("demo", { echo: async (_ctx, value) => value });

    hoisted.frameListener?.(
      { sender: { id: 8 } },
      {
        t: "sub",
        id: 2,
        route: "demo.tick",
        chain: [],
      }
    );

    expect(sent).toContainEqual({ t: "sres", id: 2, ok: true });
  });
});
