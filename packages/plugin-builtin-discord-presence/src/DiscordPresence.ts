import { isDeepStrictEqual } from "node:util";

import { Events, RPCClient } from "@discordjs/rpc";
import type { LoadedModule } from "@open-orpheus/plugin-api";
import type PlaybackController from "@open-orpheus/plugin-api/host/src/main/playback/PlaybackController.js";
import type { TrackInfo } from "@open-orpheus/plugin-api/host/src/main/playback/types.js";

import { buildActivity, type DiscordActivity } from "./activity";

type HostLogger = LoadedModule<"@main/logger">["default"];
type HostImageSize = LoadedModule<"@shared/util/image">["imageSize"];

const DISCORD_APPLICATION_ID = "1569539057950658691";
const CONNECT_TIMEOUT_MS = 1000;
const ACTIVITY_TIMEOUT_MS = 5000;
const RECONNECT_DELAY_MS = 5000;
/** Quiet window that collapses a burst of state changes into one publish. */
const COALESCE_DELAY_MS = 300;
/** Re-publish an idle activity this often so a silently dropped update cannot stick. */
const REPUBLISH_INTERVAL_MS = 15_000;
const CLOSE_TIMEOUT_MS = 250;

interface DiscordIpcOptions {
  retryDelay?: number;
  requestTimeout?: number;
  coalesceDelay?: number;
  heartbeatDelay?: number;
}

/** Syncs the current track to Discord. No IPC connection is opened without something to publish. */
export default class DiscordPresence {
  private readonly unsubscribe: Array<() => void>;
  private positionTrack: TrackInfo | null;
  private readonly ipc: DiscordIpc;

  constructor(
    private readonly playback: PlaybackController,
    logger: HostLogger,
    private readonly imageSize: HostImageSize,
    ipcOptions?: DiscordIpcOptions
  ) {
    const { track, position } = playback.snapshot;
    this.positionTrack = position === null ? null : track;

    this.ipc = new DiscordIpc(() => this.activity(), logger, ipcOptions);
    const refresh = () => this.ipc.refresh();
    this.unsubscribe = [
      playback.on("trackchanged", refresh),
      playback.on("statuschanged", refresh),
      playback.on("durationchanged", refresh),
      playback.on("ratechanged", refresh),
      playback.on("coverchanged", refresh),
      playback.on("advancingchange", refresh),
      playback.on("timeupdate", () => {
        // Only compute progress once the new track reports a position; otherwise the
        // previous track's position would be reused.
        const { track } = playback.snapshot;
        if (track === this.positionTrack) return;
        this.positionTrack = track;
        refresh();
      }),
      playback.on("positionchanged", ({ data }) => {
        // Only a seek moves the progress origin; ordinary progress needs no republish.
        if (!data.seeked) return;
        refresh();
      }),
    ];
    this.ipc.refresh();
  }

  dispose(): Promise<void> {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    return this.ipc.close();
  }

  private activity(): DiscordActivity | null {
    const snapshot = this.playback.snapshot;
    return buildActivity({
      playback: snapshot,
      // Only compute progress once the new track reports a position; otherwise the
      // previous track's position would be reused.
      positionKnown: snapshot.track !== null && snapshot.track === this.positionTrack,
      now: Date.now() / 1000,
      imageSize: (url, size) => {
        try {
          return this.imageSize(url, size);
        } catch {
          return url; // invalid URL: keep the original artwork
        }
      },
    });
  }
}

/** Publishes playback state through the Discord RPC client, with timeouts on connect and requests. */
class DiscordIpc {
  private client: RPCClient | null = null;
  private desiredActivity: DiscordActivity | null = null;
  // Activity confirmed as published; undefined means the remote state is unknown and a
  // resync is required.
  private published: DiscordActivity | null | undefined = null;
  private syncing: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setTimeout> | null = null;
  private readonly abort = new AbortController();
  private closed = false;

  constructor(
    private readonly activity: () => DiscordActivity | null,
    private readonly logger: HostLogger,
    private readonly options: DiscordIpcOptions = {}
  ) {}

  refresh(): void {
    if (this.closed) return;
    this.desiredActivity = this.activity();
    if (this.syncing || this.retry || this.pending) return;

    // A track change touches several inputs in quick succession; publish the final
    // state once instead of racing a burst of updates against Discord's limit.
    this.pending = setTimeout(() => {
      this.pending = null;
      this.startSync();
    }, this.options.coalesceDelay ?? COALESCE_DELAY_MS).unref();
  }

  private startSync(force = false): void {
    // A scheduled reconnect owns the next attempt; a debounced refresh must not
    // open a second connection ahead of the backoff.
    if (this.closed || this.syncing || this.retry) return;
    this.syncing = this.sync(force).finally(() => {
      this.syncing = null;
      const desired = this.desiredActivity;
      if ((this.client || desired !== null) && !this.matchesPublished(desired)) {
        this.refresh();
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.pending) clearTimeout(this.pending);
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.retry = null;
    this.pending = null;
    this.heartbeat = null;
    this.abort.abort();
    const client = this.client;
    this.client = null;
    const signal = AbortSignal.timeout(CLOSE_TIMEOUT_MS);
    await this.syncing;
    if (!client) return;
    try {
      if (client.ready) await client.clearActivity(process.pid, { signal });
    } catch {
      // Best effort while shutting down; close the transport even if the clear times out.
    } finally {
      await client.transport.close({ signal }).catch(() => {});
    }
  }

  /** Whether the desired activity is already published; unknown remote state never matches. */
  private matchesPublished(desired: DiscordActivity | null): boolean {
    if (this.published === undefined) return false;
    return isDeepStrictEqual(desired, this.published);
  }

  /** Publish again after an idle interval, ignoring the dedupe check. */
  private republish(): void {
    if (this.closed) return;
    if (this.syncing || this.retry || this.pending) {
      // A queued pass may end up deduped with no publish, which would leave the
      // periodic repair chain dead; re-arm it instead of dropping it.
      this.scheduleHeartbeat();
      return;
    }
    const desired = this.desiredActivity;
    // Re-sending an activity without timestamps would restart Discord's elapsed
    // display, so only repair cards that show a progress bar.
    if (desired == null || desired.timestamps === undefined) return;
    this.startSync(true);
  }

  private scheduleHeartbeat(): void {
    if (this.closed) return;
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = setTimeout(() => {
      this.heartbeat = null;
      this.republish();
    }, this.options.heartbeatDelay ?? REPUBLISH_INTERVAL_MS).unref();
  }

  private async sync(force = false): Promise<void> {
    let client = this.client;
    try {
      if (!client) {
        client = await this.connect();
        if (!client) return;
      }

      while (!this.closed && this.client === client) {
        const activity = this.desiredActivity;
        if (!force && this.matchesPublished(activity)) return;
        force = false;
        const signal = AbortSignal.any([
          this.abort.signal,
          AbortSignal.timeout(this.options.requestTimeout ?? ACTIVITY_TIMEOUT_MS),
        ]);
        if (activity === null) {
          await client.clearActivity(process.pid, { signal });
          this.published = null;
        } else {
          // The client mutates its argument (it fills in `instance`), so send a copy and
          // keep a snapshot taken before the call.
          const snapshot = structuredClone(activity);
          await client.setActivity({ ...activity }, process.pid, { signal });
          this.published = snapshot;
        }
        this.scheduleHeartbeat();
        this.logger.debug(
          { operation: activity === null ? "clear" : "publish" },
          "Discord acknowledged a Rich Presence update"
        );
      }
    } catch {
      if (this.closed) return;
      this.published = undefined;
      if (client && !client.ready) {
        if (this.client === client) this.client = null;
        await client.transport
          .close({ signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS) })
          .catch(() => {});
      }
      this.scheduleRetry();
    }
  }

  private async connect(): Promise<RPCClient | null> {
    if (this.closed || this.desiredActivity === null) return null;
    const client = (this.client = new RPCClient());
    this.published = null;
    let connected = false;
    client.transport.on("error", () => this.logger.debug("Discord IPC connection error"));
    client.on(Events.Disconnected, () => {
      // Login failures are retried by the outer backoff; only a drop after a successful
      // connect schedules a reconnect here.
      if (!connected || this.client !== client) return;
      this.client = null;
      this.published = null;
      this.scheduleRetry();
    });
    try {
      await client.login(
        { clientId: DISCORD_APPLICATION_ID },
        { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]) }
      );
      if (!client.ready) throw new Error("Discord disconnected during login");
      connected = true;
      return client;
    } catch (error) {
      if (this.client === client) this.client = null;
      await client.transport
        .close({ signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS) })
        .catch(() => {});
      throw error;
    }
  }

  private scheduleRetry(): void {
    if (this.closed || this.retry || (!this.client && this.desiredActivity === null)) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.refresh();
    }, this.options.retryDelay ?? RECONNECT_DELAY_MS).unref();
  }
}
