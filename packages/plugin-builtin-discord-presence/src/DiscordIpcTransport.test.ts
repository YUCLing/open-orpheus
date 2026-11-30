import { EventEmitter, getEventListeners } from "node:events";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { IPCTransport, RPCClient } from "@discordjs/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Candidate {
  kind?: "socket" | "symlink" | "file";
  uid?: number;
  connection?: "error" | "pending";
}

// Only the socket boundary is faked; discovery, framing and cancellation run real code.
class ControlledSocket extends EventEmitter {
  destroyed = false;
  pending = true;
  ended = false;
  readonly writes: Buffer[] = [];
  private readonly incoming: Buffer[] = [];

  write(buffer: Buffer): boolean {
    this.writes.push(buffer);
    return true;
  }

  pause(): this {
    return this;
  }

  read(): Buffer | null {
    return this.incoming.shift() ?? null;
  }

  receive(buffer: Buffer): void {
    this.incoming.push(buffer);
    this.emit("readable");
  }

  end(): this {
    // Keep the connection open to model a peer that ignores the close.
    this.ended = true;
    return this;
  }

  destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => {
      if (error) this.emit("error", error);
      this.emit("close", !!error);
    });
    return this;
  }
}

function rawFrame(payload: Buffer, length = payload.length): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(1, 0);
  header.writeUInt32LE(length, 4);
  return Buffer.concat([header, payload]);
}

describe.runIf(process.platform !== "win32")("Discord IPC transport boundaries", () => {
  const runtime = "/rpc-test/runtime";
  const candidates = new Map<string, Candidate>();
  const sockets: ControlledSocket[] = [];
  const attempted: string[] = [];

  beforeEach(() => {
    candidates.clear();
    sockets.length = 0;
    attempted.length = 0;
    vi.stubEnv("XDG_RUNTIME_DIR", runtime);
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, undefined);
    vi.spyOn(fs, "lstat").mockImplementation(async (socketPath) => {
      const candidate = candidates.get(String(socketPath));
      if (!candidate) throw new Error("ENOENT");
      return {
        uid: candidate.uid ?? process.getuid!(),
        isSocket: () => !candidate.kind || candidate.kind === "socket",
      } as Stats;
    });
    vi.spyOn(net, "createConnection").mockImplementation(((socketPath: string) => {
      attempted.push(socketPath);
      const socket = new ControlledSocket();
      sockets.push(socket);
      const candidate = candidates.get(socketPath);
      if (candidate?.connection !== "pending") {
        queueMicrotask(() => {
          if (socket.destroyed) return;
          if (candidate?.connection === "error") {
            socket.emit("error", new Error("ECONNREFUSED"));
          } else {
            socket.pending = false;
            socket.emit("connect");
          }
        });
      }
      return socket as unknown as net.Socket;
    }) as typeof net.createConnection);
    // External ESM deps capture named Node builtin exports, so stub them in sync.
    syncBuiltinESMExports();
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.resolve();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
  });

  async function connect(): Promise<{ transport: IPCTransport; socket: ControlledSocket }> {
    const transport = new IPCTransport(new RPCClient());
    await transport.connect();
    return { transport, socket: sockets.at(-1)! };
  }

  it("rejects other users, symlinks and regular files, connecting only to this user's socket", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, { uid: process.getuid!() + 1 });
    candidates.set(`${runtime}/discord-ipc-1`, { kind: "symlink" });
    candidates.set(`${runtime}/discord-ipc-2`, { kind: "file" });
    candidates.set(`${runtime}/discord-ipc-3`, {});

    await connect();

    expect(attempted).toEqual([`${runtime}/discord-ipc-3`]);
  });

  it("keeps searching other environment dirs after a candidate with the same id fails", async () => {
    vi.stubEnv("TMPDIR", "/rpc-test/tmpdir");
    candidates.set(`${runtime}/discord-ipc-0`, { connection: "error" });
    candidates.set("/rpc-test/tmpdir/discord-ipc-0", {});

    await connect();

    expect(attempted).toEqual([`${runtime}/discord-ipc-0`, "/rpc-test/tmpdir/discord-ipc-0"]);
    expect(sockets[0].destroyed).toBe(true);
  });

  it.each(["TMP", "TEMP"])(
    "rejects relative dirs and finds the snap socket under %s",
    async (name) => {
      vi.stubEnv("XDG_RUNTIME_DIR", "relative/runtime");
      vi.stubEnv(name, "/rpc-test/fallback");
      candidates.set("relative/runtime/discord-ipc-0", {});
      candidates.set("/rpc-test/fallback/snap.discord/discord-ipc-4", {});

      await connect();

      expect(attempted).toEqual(["/rpc-test/fallback/snap.discord/discord-ipc-4"]);
      expect(
        vi.mocked(fs.lstat).mock.calls.every(([socketPath]) => String(socketPath).startsWith("/"))
      ).toBe(true);
    }
  );

  it("handles a complete first frame and keeps the partial header of the next", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, {});
    const { transport, socket } = await connect();
    const message = vi.fn();
    transport.on("message", message);
    const first = { nonce: "first" };
    const second = { nonce: "second" };
    const nextFrame = rawFrame(Buffer.from(JSON.stringify(second)));

    socket.receive(
      Buffer.concat([rawFrame(Buffer.from(JSON.stringify(first))), nextFrame.subarray(0, 5)])
    );
    expect(message.mock.calls).toEqual([[first]]);

    socket.receive(nextFrame.subarray(5));
    expect(message.mock.calls).toEqual([[first], [second]]);
    expect(socket.destroyed).toBe(false);
  });

  it("accepts an exactly 64 KiB payload and drops an over-limit length from the header alone", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, {});
    const { transport, socket } = await connect();
    const message = vi.fn();
    transport.on("message", message);
    const overhead = Buffer.byteLength(JSON.stringify({ value: "" }));
    const payload = Buffer.from(JSON.stringify({ value: "x".repeat(64 * 1024 - overhead) }));

    socket.receive(rawFrame(payload));

    expect(payload.length).toBe(64 * 1024);
    expect(message).toHaveBeenCalledExactlyOnceWith(JSON.parse(payload.toString()));
    expect(socket.destroyed).toBe(false);

    socket.receive(rawFrame(Buffer.alloc(0), 64 * 1024 + 1));

    expect(socket.destroyed).toBe(true);
    expect(message).toHaveBeenCalledTimes(1);
  });

  it("waits for incomplete JSON and drops a complete frame that is still invalid", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, {});
    const { transport, socket } = await connect();
    const message = vi.fn();
    transport.on("message", message);

    socket.receive(rawFrame(Buffer.from("{"), 2));
    expect(socket.destroyed).toBe(false);
    socket.receive(Buffer.from("!"));

    expect(socket.destroyed).toBe(true);
    expect(message).not.toHaveBeenCalled();
  });

  it("cancelling before the connection completes settles the call and destroys the candidate", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, { connection: "pending" });
    const client = new RPCClient();
    const controller = new AbortController();
    const reason = new Error("cancel test connection");
    const settled = expect(client.connect({ signal: controller.signal })).rejects.toBe(reason);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    controller.abort(reason);
    await settled;

    expect(sockets[0].destroyed).toBe(true);
    expect(sockets[0].listenerCount("connect")).toBe(0);
    expect(client.transport.listenerCount("close")).toBe(0);
    expect(client.listenerCount("READY")).toBe(0);
  });

  it("destroys an unresponsive socket after the close timeout and removes its listeners", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, {});
    const { transport, socket } = await connect();
    const closing = transport.close({ signal: AbortSignal.timeout(10) });
    expect(socket.ended).toBe(true);

    await expect(closing).rejects.toMatchObject({ name: "TimeoutError" });

    expect(socket.destroyed).toBe(true);
    expect(transport.listenerCount("close")).toBe(0);
  });

  it("aborting the original signal after login does not drop the established connection", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, {});
    const client = new RPCClient();
    const controller = new AbortController();
    const connecting = client.connect({ signal: controller.signal });
    await vi.waitFor(() => expect(sockets[0]?.listenerCount("readable")).toBe(1));
    const socket = sockets[0];
    socket.receive(
      rawFrame(Buffer.from(JSON.stringify({ cmd: "DISPATCH", evt: "READY", data: {} })))
    );
    await connecting;

    controller.abort();
    await Promise.resolve();

    expect(client.ready).toBe(true);
    expect(socket.destroyed).toBe(false);
  });

  it("sends no close frame when the signal is already aborted and clears the abort listener", async () => {
    candidates.set(`${runtime}/discord-ipc-0`, {});
    const { transport, socket } = await connect();
    const controller = new AbortController();
    const reason = new Error("close deadline elapsed");
    controller.abort(reason);
    const previousWrites = socket.writes.length;

    await expect(transport.close({ signal: controller.signal })).rejects.toBe(reason);

    expect(socket.destroyed).toBe(true);
    expect(socket.writes).toHaveLength(previousWrites);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(transport.listenerCount("close")).toBe(0);
  });
});
