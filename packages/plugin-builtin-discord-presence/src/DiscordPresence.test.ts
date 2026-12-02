import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  PlaybackChange as PlaybackChangeType,
  PlaybackStatus,
  TrackInfo,
} from "@open-orpheus/plugin-api/host/src/main/playback/types.js";

import DiscordPresence from "./DiscordPresence";

const PlaybackChange = {
  Playing: "playing",
  Paused: "paused",
  Stopped: "stopped",
  Stalled: "stalled",
  Seeking: "seeking",
} as const;

type PlaybackListener = (event: { name: string; data: unknown }) => void;

/** Minimal playback surface consumed by the presence adapter. */
class FakePlayback {
  private readonly listeners = new Map<string, Set<PlaybackListener>>();

  readonly snapshot: {
    track: TrackInfo | null;
    cover: string | null;
    status: PlaybackStatus;
    advancing: boolean;
    position: number | null;
    duration: number | null;
    rate: number;
  } = {
    track: null,
    cover: null,
    status: "stopped",
    advancing: false,
    position: null,
    duration: null,
    rate: 1,
  };

  on(event: string, listener: PlaybackListener): () => void {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  emit(event: string, data: unknown): Promise<void> {
    for (const listener of this.listeners.get(event) ?? []) listener({ name: event, data });
    return Promise.resolve();
  }

  setTrack(track: TrackInfo | null): void {
    if (this.snapshot.track?.id === track?.id) return;
    this.snapshot.track = track;
    this.snapshot.cover = null;
    if (track === null && this.snapshot.status !== "stopped") {
      this.snapshot.status = "stopped";
      void this.emit("statuschanged", "stopped");
    }
    void this.emit("trackchanged", track);
  }

  applyCover(artUrl: string | null): void {
    if (this.snapshot.cover === artUrl) return;
    this.snapshot.cover = artUrl;
    void this.emit("coverchanged", artUrl);
  }

  applyDuration(duration: number | null): void {
    this.snapshot.duration = duration;
    void this.emit("durationchanged", duration);
  }

  applyPosition(position: number | null, seeked = false): void {
    const previous = this.snapshot.position;
    this.snapshot.position = position;
    if (position === null) return;
    // Mirrors the controller: a completed seek re-derives progress from status, while a
    // plain progress update only counts when the position actually moved.
    if (seeked) this.setAdvancing(this.snapshot.status === "playing");
    else if (this.snapshot.status === "playing" && previous !== null && position > previous) {
      this.setAdvancing(true);
    }
    void this.emit("timeupdate", position);
    if (seeked) void this.emit("positionchanged", { position, seeked: true });
  }

  applyPlaybackChange(change: PlaybackChangeType): void {
    this.setAdvancing(change === "playing");
    if (change === "stalled" || change === "seeking") return;
    if (this.snapshot.status === change) return;
    this.snapshot.status = change;
    void this.emit("statuschanged", change);
  }

  private setAdvancing(advancing: boolean): void {
    if (this.snapshot.advancing === advancing) return;
    this.snapshot.advancing = advancing;
    void this.emit("advancingchange", advancing);
  }

  applyRate(rate: number): void {
    this.snapshot.rate = rate;
    void this.emit("ratechanged", rate);
  }
}

const applicationId = "1569539057950658691";
const now = 1_760_000_000;
const temporaryRoot = tmpdir();

interface Message {
  client_id?: string;
  v?: number;
  cmd?: string;
  nonce?: string;
  args?: { pid: number; activity: unknown };
}

function sendFrame(opcode: number, payload: object): Buffer {
  const json = Buffer.from(JSON.stringify(payload));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(opcode, 0);
  header.writeUInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

async function mockDiscord(subdir?: string, index = 0) {
  const dir = await mkdtemp(join(temporaryRoot, "oo-discord-"));
  const socketDir = subdir ? join(dir, subdir) : dir;
  if (subdir) await mkdir(socketDir, { recursive: true });
  const path = join(socketDir, `discord-ipc-${index}`);
  const sockets = new Set<Socket>();
  const messages: Array<{
    socket: Socket;
    opcode: number;
    payload: Message;
    receivedAt: number;
  }> = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const opcode = pending.readUInt32LE(0);
        const length = pending.readUInt32LE(4);
        if (pending.length < 8 + length) break;
        const payload = JSON.parse(pending.subarray(8, 8 + length).toString()) as Message;
        messages.push({ socket, opcode, payload, receivedAt: performance.now() });
        pending = pending.subarray(8 + length);
      }
    });
  });
  server.listen(path);
  await once(server, "listening");

  return {
    dir,
    path,
    messages,
    activities: () => messages.filter(({ payload }) => payload.cmd === "SET_ACTIVITY"),
    handshakes: () => messages.filter(({ opcode }) => opcode === 0),
    async close() {
      for (const socket of sockets) socket.destroy();
      const closed = once(server, "close");
      server.close();
      await closed;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function replyToActivity(
  { socket, payload }: { socket: Socket; payload: Message },
  evt: "ERROR" | null = null
): void {
  socket.write(
    sendFrame(1, {
      cmd: "SET_ACTIVITY",
      evt,
      nonce: payload.nonce,
      data: evt === "ERROR" ? { code: 4000, message: "rejected" } : {},
    })
  );
}

const waitFor = (assertion: () => void) => vi.waitFor(assertion, { interval: 5, timeout: 1000 });

/** Mirrors the host `imageSize`: writes the size into the NetEase CDN `param` query. */
const imageSize = (url: string, size: number) => {
  const parsed = new URL(url);
  parsed.searchParams.set("param", `${size}y${size}`);
  return parsed.toString();
};

describe.runIf(process.platform === "linux")("Discord Rich Presence over local IPC", () => {
  let discord: Awaited<ReturnType<typeof mockDiscord>>;
  let presence: DiscordPresence;
  let player: FakePlayback;
  let logger: { debug: ReturnType<typeof vi.fn> };

  const createPresence = (options?: ConstructorParameters<typeof DiscordPresence>[3]) =>
    new DiscordPresence(
      player as unknown as ConstructorParameters<typeof DiscordPresence>[0],
      logger as unknown as ConstructorParameters<typeof DiscordPresence>[1],
      imageSize as unknown as ConstructorParameters<typeof DiscordPresence>[2],
      { retryDelay: 15, coalesceDelay: 30, ...options }
    );

  beforeEach(async () => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    discord = await mockDiscord();
    vi.stubEnv("XDG_RUNTIME_DIR", discord.dir);
    vi.stubEnv("TMPDIR", discord.dir);
    player = new FakePlayback();
    logger = { debug: vi.fn() };
    presence = createPresence({ retryDelay: 15 });
  });

  afterEach(async () => {
    await presence.dispose();
    await discord.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("publishes title, artist and time while playing, keeps the track when paused, and restarts timing on a track change", async () => {
    const debug = logger.debug;
    const acknowledgement = "Discord acknowledged a Rich Presence update";
    // No track exists at activation, so no IPC connection is opened.
    expect(discord.messages).toHaveLength(0);
    player.setTrack({
      id: "/home/example/id",
      title: "First song",
      artist: "Artist",
      album: "/local/album",
    });
    player.applyCover("file:///home/example/cover.png");
    player.applyDuration(180);
    player.applyPosition(15);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    const [{ socket, payload }] = discord.handshakes();
    expect(payload).toEqual({ v: 1, client_id: applicationId });
    expect(discord.activities()).toHaveLength(0);

    const ready = sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} });
    const ping = sendFrame(3, { value: "ping" });
    socket.write(ready.subarray(0, 5));
    await new Promise((resolve) => setTimeout(resolve, 10));
    socket.write(Buffer.concat([ready.subarray(5), ping]));
    await waitFor(() => expect(discord.messages).toHaveLength(3));
    expect(discord.messages.some(({ opcode, payload }) => opcode === 4 && "value" in payload)).toBe(
      true
    );
    expect(discord.activities()[0].payload.args).toEqual({
      pid: process.pid,
      activity: {
        type: 2,
        status_display_type: 2,
        instance: false,
        details: "First song",
        assets: {
          large_image:
            "https://raw.githubusercontent.com/YUCLing/open-orpheus/3a4f5f0ebffac66d7409117409822eb6d8839e50/assets/icon_256.png",
          large_text: "Open Orpheus",
        },
        state: "Artist",
        timestamps: { start: now - 15, end: now + 165 },
      },
    });
    socket.write(
      Buffer.concat([
        sendFrame(1, { cmd: "SET_ACTIVITY", evt: null, nonce: "unrelated" }),
        sendFrame(1, {
          cmd: "SET_ACTIVITY",
          evt: null,
          nonce: discord.activities()[0].payload.nonce,
          data: { details: "private metadata" },
        }),
      ])
    );
    await waitFor(() => {
      expect(debug.mock.calls.filter(([, message]) => message === acknowledgement)).toEqual([
        [{ operation: "publish" }, acknowledgement],
      ]);
    });

    player.applyPosition(45, true);
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).toMatchObject({
      timestamps: { start: now - 45, end: now + 135 },
    });
    replyToActivity(discord.activities()[1]);

    player.applyPlaybackChange(PlaybackChange.Paused);
    await waitFor(() => expect(discord.activities()).toHaveLength(3));
    // Discord has no paused state: keep the track but drop timestamps so the bar stops.
    expect(discord.activities()[2].payload.args?.activity).toMatchObject({
      details: "First song",
      state: "Artist",
      assets: { large_text: "Open Orpheus" },
    });
    expect(discord.activities()[2].payload.args?.activity).not.toHaveProperty("timestamps");
    socket.write(
      sendFrame(1, { cmd: "SET_ACTIVITY", evt: null, nonce: discord.activities()[2].payload.nonce })
    );
    await waitFor(() =>
      expect(debug).toHaveBeenLastCalledWith({ operation: "publish" }, acknowledgement)
    );

    player.setTrack({ id: "2", title: "Second song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.activities()).toHaveLength(4));
    expect(discord.activities()[3].payload.args?.activity).toMatchObject({
      type: 2,
      status_display_type: 2,
      details: "Second song",
      assets: { large_text: "Open Orpheus" },
    });
    expect(discord.activities()[3].payload.args?.activity).not.toHaveProperty("timestamps");
    replyToActivity(discord.activities()[3]);

    player.applyDuration(60);
    player.applyPosition(2);
    await waitFor(() => expect(discord.activities()).toHaveLength(5));
    expect(discord.activities()[4].payload.args?.activity).toMatchObject({
      timestamps: { start: now - 2, end: now + 58 },
    });
    replyToActivity(discord.activities()[4]);

    player.setTrack({ id: "3", title: "   ", artist: "", album: "" });
    await waitFor(() => expect(discord.activities()).toHaveLength(6));
    expect(discord.activities()[5].payload.args?.activity).toBeUndefined();
  });

  it("does not republish when the same state is reported again", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);

    // After a publish the sync loop compares once more; unchanged state must not resend.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(discord.activities()).toHaveLength(1);

    // Duplicate reports of the same state must not consume another update.
    await player.emit("statuschanged", player.snapshot.status);
    await player.emit("durationchanged", player.snapshot.duration);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(discord.activities()).toHaveLength(1);
  });

  it("recovers timestamps from a progress update alone after a stall", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);

    player.applyPlaybackChange(PlaybackChange.Stalled);
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).not.toHaveProperty("timestamps");
    replyToActivity(discord.activities()[1]);

    // A frozen position re-reported while stalled must not restore the bar.
    player.applyPosition(20);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(discord.activities()).toHaveLength(2);

    // The renderer sends no further `playing`; real progress must restore the bar.
    player.applyPosition(25);
    await waitFor(() => expect(discord.activities()).toHaveLength(3));
    expect(discord.activities()[2].payload.args?.activity).toHaveProperty("timestamps", {
      start: now - 25,
      end: now + 155,
    });
    replyToActivity(discord.activities()[2]);
  });

  it("coalesces a burst of state changes into a single publish", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);
    // Let the acknowledged sync settle before opening the burst.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Each event is delivered in its own task, but all land inside one window.
    player.applyDuration(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    player.applyRate(1.5);
    await new Promise((resolve) => setTimeout(resolve, 5));
    player.applyPlaybackChange(PlaybackChange.Stalled);
    await new Promise((resolve) => setTimeout(resolve, 5));
    player.applyPlaybackChange(PlaybackChange.Playing);

    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).toMatchObject({
      details: "Test song",
      timestamps: { start: now - 14, end: now + 120 },
    });
    replyToActivity(discord.activities()[1]);

    // The burst must not trail into more updates.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(discord.activities()).toHaveLength(2);
  });

  it("re-publishes an idle activity so a dropped update cannot stick", async () => {
    await presence.dispose();
    presence = createPresence({ heartbeatDelay: 50 });

    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);

    // Nothing changed, yet the idle interval forces the same payload out again.
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).toEqual(
      discord.activities()[0].payload.args?.activity
    );
    replyToActivity(discord.activities()[1]);

    // Periodic, not one-shot.
    await waitFor(() => expect(discord.activities()).toHaveLength(3));
    replyToActivity(discord.activities()[2]);
  });

  it("keeps the repair chain alive when a heartbeat lands inside the debounce", async () => {
    await presence.dispose();
    presence = createPresence({ heartbeatDelay: 50, coalesceDelay: 400 });

    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);
    // Let the acknowledged publish settle, so the heartbeat is armed and the next
    // refresh really opens a debounce window.
    await new Promise((resolve) => setTimeout(resolve, 20));

    // A refresh that reproduces the published payload: its sync dedupes and never
    // schedules a heartbeat, so the blocked attempt must re-arm the chain itself.
    player.applyDuration(180);

    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    replyToActivity(discord.activities()[1]);
  });

  it("defers a debounced sync to the reconnect backoff after a drop", async () => {
    await presence.dispose();
    presence = createPresence({ retryDelay: 300, coalesceDelay: 50 });

    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);
    // Let the acknowledged publish settle so the next refresh really opens a window.
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Open a coalescing window, then drop the connection before it fires.
    player.applyDuration(200);
    discord.handshakes()[0].socket.destroy();

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(discord.handshakes()).toHaveLength(1);

    await waitFor(() => expect(discord.handshakes()).toHaveLength(2));
  });

  it("does not re-publish a paused card without timestamps", async () => {
    await presence.dispose();
    presence = createPresence({ heartbeatDelay: 50 });

    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Paused);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    expect(discord.activities()[0].payload.args?.activity).not.toHaveProperty("timestamps");
    replyToActivity(discord.activities()[0]);

    // Re-sending it would restart Discord's elapsed-time display.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(discord.activities()).toHaveLength(1);
  });

  it("shrinks http artwork to the profile-card size", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyCover("https://p1.music.126.net/abc/cover.jpg");
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));

    expect(discord.activities()[0].payload.args?.activity).toMatchObject({
      assets: {
        large_image: "https://p1.music.126.net/abc/cover.jpg?param=256y256",
        large_text: "Test song",
      },
    });
  });

  it("truncates titles by UTF-16 code units", async () => {
    player.setTrack({
      id: "/home/example/private/song.flac",
      title: "🎵".repeat(70),
      artist: "",
      album: "file:///home/example/private/album",
    });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));

    // Each emoji takes 2 code units: 140 truncate to 128 without splitting a pair.
    expect(discord.activities()[0].payload.args?.activity).toEqual({
      type: 2,
      status_display_type: 2,
      instance: false,
      details: "🎵".repeat(64),
      assets: {
        large_image:
          "https://raw.githubusercontent.com/YUCLing/open-orpheus/3a4f5f0ebffac66d7409117409822eb6d8839e50/assets/icon_256.png",
        large_text: "Open Orpheus",
      },
    });
    replyToActivity(discord.activities()[0]);
  });

  it("computes progress timestamps from the rate and recomputes after a rate change", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyRate(2);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    expect(discord.activities()[0].payload.args?.activity).toMatchObject({
      timestamps: { start: now - 10, end: now + 80 },
    });
    replyToActivity(discord.activities()[0]);

    player.applyRate(0.5);
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).toMatchObject({
      timestamps: { start: now - 40, end: now + 320 },
    });
    replyToActivity(discord.activities()[1]);
  });

  it("drops timestamps while stalled and recomputes from the latest position on resume", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyDuration(180);
    player.applyPosition(20);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    expect(discord.activities()[0].payload.args?.activity).toMatchObject({
      timestamps: { start: now - 20, end: now + 160 },
    });
    replyToActivity(discord.activities()[0]);

    player.applyPlaybackChange(PlaybackChange.Stalled);
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).toMatchObject({ details: "Test song" });
    expect(discord.activities()[1].payload.args?.activity).not.toHaveProperty("timestamps");
    replyToActivity(discord.activities()[1]);

    vi.mocked(Date.now).mockReturnValue((now + 10) * 1000);
    player.applyPosition(25);
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.activities()).toHaveLength(3));
    expect(discord.activities()[2].payload.args?.activity).toMatchObject({
      timestamps: { start: now - 15, end: now + 165 },
    });
    replyToActivity(discord.activities()[2]);
  });

  it("retries only the latest track after a rejection, and retries a rejected clear", async () => {
    player.setTrack({ id: "1", title: "First song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    const { socket } = discord.handshakes()[0];
    socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);

    player.setTrack({ id: "2", title: "Second song", artist: "", album: "" });
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    player.setTrack({ id: "3", title: "Third song", artist: "", album: "" });
    replyToActivity(discord.activities()[1], "ERROR");
    await waitFor(() => expect(discord.activities()).toHaveLength(3));
    expect(discord.activities()[2].payload.args?.activity).toMatchObject({ details: "Third song" });
    replyToActivity(discord.activities()[2]);

    player.applyPlaybackChange(PlaybackChange.Stopped);
    await waitFor(() => expect(discord.activities()).toHaveLength(4));
    expect(discord.activities()[3].payload.args?.activity).toBeUndefined();
    replyToActivity(discord.activities()[3], "ERROR");
    await waitFor(() => expect(discord.activities()).toHaveLength(5));
    expect(discord.activities()[4].payload.args?.activity).toBeUndefined();
    replyToActivity(discord.activities()[4]);
  });

  it("can clear an activity whose publish ack timed out", async () => {
    await presence.dispose();
    presence = createPresence({ retryDelay: 15, requestTimeout: 50 });
    player.setTrack({ id: "1", title: "First song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    discord.handshakes()[0].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));

    player.applyPlaybackChange(PlaybackChange.Stopped);
    await waitFor(() => expect(discord.activities()).toHaveLength(2));
    expect(discord.activities()[1].payload.args?.activity).toBeUndefined();
    replyToActivity(discord.activities()[1]);
  });

  it("publishes the current track after Discord restarts, and a fresh enable clears the old activity first", async () => {
    player.setTrack({ id: "1", title: "Old song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    const first = discord.handshakes()[0].socket;
    first.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));

    first.destroy();
    player.setTrack({ id: "2", title: "New song", artist: "", album: "" });
    await waitFor(() => expect(discord.handshakes()).toHaveLength(2));
    const second = discord.handshakes()[1].socket;
    second.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => {
      expect(
        discord.activities().find(({ socket }) => socket === second)?.payload.args?.activity
      ).toMatchObject({ details: "New song" });
    });

    await presence.dispose();
    presence = createPresence();
    await waitFor(() => expect(discord.handshakes()).toHaveLength(3));
    expect(
      discord
        .activities()
        .filter(({ socket }) => socket === second)
        .at(-1)?.payload.args?.activity
    ).toBeUndefined();
    const [{ socket: third, payload }] = discord.handshakes().slice(-1);
    expect(payload.client_id).toBe(applicationId);
    third.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => {
      expect(
        discord.activities().find(({ socket }) => socket === third)?.payload.args?.activity
      ).toMatchObject({ details: "New song" });
    });

    await presence.dispose();
    expect(discord.activities().at(-1)?.payload.args?.activity).toBeUndefined();
  });

  it("stays idle when playback stops and disconnects mid-handshake, then recovers on play", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    player.applyPlaybackChange(PlaybackChange.Stopped);
    discord.handshakes()[0].socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(discord.handshakes()).toHaveLength(1);
    expect(discord.activities()).toHaveLength(0);

    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(2));
    discord.handshakes()[1].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);
  });

  it("disposing before the handshake completes cancels the connection", async () => {
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    await presence.dispose();
    await waitFor(() => expect(discord.handshakes()[0].socket.destroyed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(discord.handshakes()).toHaveLength(1);
    expect(discord.activities()).toHaveLength(0);
  });

  it.each(["timeout", "close", "disconnect"])(
    "retries the same address after a %s handshake and syncs the latest track",
    async (failure) => {
      player.setTrack({ id: "1", title: "Old song", artist: "", album: "" });
      player.applyPlaybackChange(PlaybackChange.Playing);
      await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
      const first = discord.handshakes()[0].socket;
      if (failure === "close") first.write(sendFrame(2, { code: 4000, message: "rejected" }));
      if (failure === "disconnect") first.destroy();
      player.setTrack({ id: "2", title: "New song", artist: "", album: "" });

      await vi.waitFor(() => expect(discord.handshakes()).toHaveLength(2), {
        interval: 5,
        timeout: 2000,
      });
      expect(first.destroyed).toBe(true);
      expect(discord.activities()).toHaveLength(0);
      const second = discord.handshakes()[1].socket;
      second.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
      await waitFor(() => expect(discord.activities()).toHaveLength(1));
      expect(discord.activities()[0].payload.args?.activity).toMatchObject({ details: "New song" });
      replyToActivity(discord.activities()[0]);
    }
  );

  it("waits for the backoff after a failed handshake, then reconnects", async () => {
    await presence.dispose();
    const retryDelay = 200;
    presence = createPresence({ retryDelay });
    player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
    player.applyPlaybackChange(PlaybackChange.Playing);
    await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
    const disconnectedAt = performance.now();
    discord.handshakes()[0].socket.destroy();

    await waitFor(() => expect(discord.handshakes()).toHaveLength(2));
    expect(discord.handshakes()[1].receivedAt - disconnectedAt).toBeGreaterThanOrEqual(
      retryDelay - 10
    );
    discord.handshakes()[1].socket.write(sendFrame(1, { cmd: "DISPATCH", evt: "READY", data: {} }));
    await waitFor(() => expect(discord.activities()).toHaveLength(1));
    replyToActivity(discord.activities()[0]);
  });

  it("skips a symlink disguised as the Discord socket", async () => {
    const other = await mockDiscord();
    try {
      await presence.dispose();
      await discord.close();
      discord = await mockDiscord(undefined, 1);
      vi.stubEnv("XDG_RUNTIME_DIR", discord.dir);
      vi.stubEnv("TMPDIR", discord.dir);
      const symlinkPath = join(dirname(discord.path), "discord-ipc-0");
      await symlink(other.path, symlinkPath);
      presence = createPresence();
      player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
      player.applyPlaybackChange(PlaybackChange.Playing);

      await waitFor(() => expect(discord.handshakes()).toHaveLength(1));
      expect(other.handshakes()).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("skips the link in the runtime dir and connects to the Flatpak socket", async () => {
    const flatpak = await mockDiscord(join("app", "com.discordapp.Discord"));
    try {
      await symlink(flatpak.path, join(flatpak.dir, "discord-ipc-0"));
      vi.stubEnv("XDG_RUNTIME_DIR", flatpak.dir);
      // Without a Flatpak socket the connection can only reach the test server.
      vi.stubEnv("TMPDIR", discord.dir);
      await presence.dispose();
      presence = createPresence();
      player.setTrack({ id: "1", title: "Test song", artist: "", album: "" });
      player.applyPlaybackChange(PlaybackChange.Playing);

      await waitFor(() => expect(flatpak.handshakes()).toHaveLength(1));
      expect(discord.handshakes()).toHaveLength(0);
    } finally {
      await presence.dispose();
      await flatpak.close();
    }
  });
});
