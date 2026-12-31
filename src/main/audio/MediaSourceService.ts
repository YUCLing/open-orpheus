import type { AudioPlayInfo } from "@shared/audio/types";
import { mainWindow } from "../window";
import { sendIfAlive } from "../util/send";
import { normalizePath } from "../util/path";
import { toError } from "@shared/util/error";
import LocalByteRangeSource from "./LocalByteRangeSource";
import { serveRange } from "./serveRange";
import { StreamedTrack } from "./StreamedTrack";

enum MediaType {
  Local,
  URL,
}

type MediaState = { playInfo: AudioPlayInfo } & (
  | {
      type: MediaType.Local;
      source: LocalByteRangeSource;
    }
  | {
      type: MediaType.URL;
      track: StreamedTrack;
    }
);

/**
 * Main-process source service for media-element playback. It never decodes — Chromium
 * plays the `<audio>` element — it only serves that element over `audio://audio`
 * from the current load: a `LocalByteRangeSource` for a local file, or a
 * `StreamedTrack` for a URL (which owns the download and cache-on-complete).
 * Distinct from `Av3aPlaybackHost`, which manages the AV3A
 * decode utility process; exactly one of them is active at a time and the
 * renderer routes which one.
 */
export class MediaSourceService {
  private state: MediaState | null = null;

  /**
   * Deletions `stop()` started but did not wait for.
   *
   * A song switch must not block on deleting the previous file, so those
   * deletions run unattended — but a shutdown has to wait for them, or a file
   * whose deletion was still in flight outlives the process and is only
   * reclaimed by the next launch's cleanup.
   */
  private pendingDestructions = new Set<Promise<void>>();

  get active(): boolean {
    return this.state !== null;
  }

  /** Dispose a retired track without blocking the caller. */
  private destroyInBackground(track: StreamedTrack): void {
    const done = track.dispose().catch((e) => {
      LOGGER.error({ err: toError(e) }, `Failed to destroy previous OnlineStreamer`);
    });
    this.pendingDestructions.add(done);
    // Drop the reference once it settles, so the set tracks only what is still
    // in flight.
    void done.finally(() => {
      this.pendingDestructions.delete(done);
    });
  }

  private sendProgress(prog: number) {
    sendIfAlive(mainWindow, "audio.onProgress", prog);
  }

  /**
   * Register the serving state for a media-element (non-AV3A) play info.
   * Local files are served by path; URLs get a `StreamedTrack` whose
   * completion writes the download into the play cache.
   */
  async activate(playInfo: AudioPlayInfo): Promise<void> {
    if (playInfo.type === 0) {
      // Local File Play
      playInfo.path = normalizePath(playInfo.path);
      LOGGER.info(
        { songId: playInfo.songId, path: playInfo.path },
        "Local media playback activated"
      );
      this.state = {
        type: MediaType.Local,
        playInfo,
        source: new LocalByteRangeSource(playInfo.path),
      };
      return;
    }
    if (playInfo.type !== 4) return;

    // URL Play
    const songId = playInfo.songId;
    LOGGER.info({ songId, bitrate: playInfo.bitrate }, "Online media playback activated");
    const track = new StreamedTrack({
      url: playInfo.musicurl,
      songId,
      md5: playInfo.md5,
      bitrate: playInfo.bitrate,
      playInfoStr: playInfo.playInfoStr,
      onProgress: (loaded, total) => {
        this.sendProgress(loaded / total);
      },
      onError: (error) => {
        LOGGER.error({ err: error }, `OnlineStreamer errored`);
      },
    });

    this.state = { type: MediaType.URL, playInfo, track };
  }

  /**
   * Retire the current serving state. Any streamed track is disposed in the
   * background (its file deletion must not block a fast song switch).
   */
  async stop(): Promise<void> {
    const current = this.state;
    this.state = null;
    if (current) {
      LOGGER.debug(
        { source: current.type === MediaType.URL ? "url" : "local" },
        "Media source service stopped"
      );
    }
    if (current?.type === MediaType.URL) {
      this.destroyInBackground(current.track);
    }
  }

  /**
   * Retire the current serving state and wait for every streamer's file to be
   * deleted, including deletions {@link stop} left running.
   *
   * Distinct from {@link stop}, which deliberately does not wait: a song switch
   * must not block on deleting the previous file, but a shutdown has nothing
   * after it and wants the temp file gone rather than left for the next launch.
   */
  async dispose(): Promise<void> {
    const current = this.state;
    this.state = null;

    const deletions = [...this.pendingDestructions];
    if (current?.type === MediaType.URL) {
      deletions.push(current.track.dispose());
    }

    // Every deletion has to settle, and one failing must not skip the rest or
    // stop disposal — but a failure must not be swallowed either. The
    // deletions `stop()` left running already log themselves; inspecting the
    // results covers the current stream, whose `destroy()` is awaited here.
    const results = await Promise.allSettled(deletions);
    for (const result of results) {
      if (result.status === "rejected") {
        LOGGER.error({ err: toError(result.reason) }, `Failed to destroy OnlineStreamer`);
      }
    }
  }

  /** Serve an `audio://audio` request (the `<audio>` element) for this state. */
  async serve(request: Request): Promise<Response> {
    const current = this.state;
    if (!current) return new Response("No play info yet", { status: 400 });

    if (current.type === MediaType.Local) {
      this.sendProgress(1);
      return serveRange(request, current.source);
    }

    return serveRange(request, current.track);
  }
}
