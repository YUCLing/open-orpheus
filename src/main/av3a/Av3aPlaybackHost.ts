import type { AudioPlayInfo } from "@shared/audio/types";
import { mainWindow } from "../window";
import { sendIfAlive } from "../util/send";
import { normalizePath } from "../util/path";
import { toError } from "@shared/util/error";
import LocalByteRangeSource from "../audio/LocalByteRangeSource";
import { StreamedTrack } from "../audio/StreamedTrack";
import { Av3aPlaybackProcess } from "./Av3aPlaybackProcess";
import { isAv3aFile } from "./detect";
import type { Av3aM4aSource } from "./Av3aM4aSession";

type Av3aPlaybackState = {
  playId: string;
  /** The file the decode process reads (a streamed temp file or a local one). */
  source: Av3aM4aSource;
  process: Av3aPlaybackProcess;
  /** Present only when decoding a streamed (URL) temp file. */
  track?: StreamedTrack;
};

/**
 * Main-process manager for AV3A playback: a decode utility process plus the
 * file it reads (a streamed temp file or a local one). Distinct from
 * `MediaSourceService` (the media-element source): AV3A is never served over
 * `audio://audio`; PCM and renderer flow control travel on a direct
 * renderer<->utility channel.
 */
export class Av3aPlaybackHost {
  private state: Av3aPlaybackState | null = null;
  /** Monotonic sequence for AV3A start requests (only the newest may win). */
  private requestSeq = 0;
  /**
   * Track disposals started while retiring a load but not waited for.
   *
   * A song switch must not wait for a completion cache copy to finish writing
   * a large track to disk, so those disposals run unattended — but a shutdown
   * has to wait for them, or the copy is cut off mid-write and the temp file
   * outlives the process.
   */
  private pendingDestructions = new Set<Promise<void>>();

  get active(): boolean {
    return this.state !== null;
  }

  /** Push a fallback `av3a.<event>` to the player window. */
  private sendEvent(event: string, ...args: unknown[]) {
    sendIfAlive(mainWindow, `av3a.${event}`, ...args);
  }

  /** Dispose a retired track without blocking the caller. */
  private destroyTrackInBackground(track: StreamedTrack | undefined): void {
    if (!track) return;
    const done = track.dispose().catch((error: unknown) => {
      LOGGER.error({ err: toError(error) }, `Failed to destroy av3a OnlineStreamer`);
    });
    this.pendingDestructions.add(done);
    void done.finally(() => {
      this.pendingDestructions.delete(done);
    });
  }

  /** Stop the currently active AV3A session. Has no freshness side effects. */
  async stopActive(): Promise<void> {
    const current = this.state;
    if (!current) return;
    this.state = null;
    await current.process.stop().catch((error: unknown) => {
      LOGGER.error({ err: toError(error) }, `Failed to stop av3a decode process`);
    });
    this.destroyTrackInBackground(current.track);
  }

  /**
   * External stop (user stop / play-info change): cancels any pending startup
   * too, by advancing the request sequence before stopping active playback.
   */
  async stop(): Promise<void> {
    this.requestSeq += 1;
    await this.stopActive();
  }

  /**
   * Stop the current session and wait for every retired track's temp file to
   * be deleted, including disposals {@link stop} left running in the
   * background.
   */
  async dispose(): Promise<void> {
    await this.stop();
    const results = await Promise.allSettled(this.pendingDestructions);
    for (const result of results) {
      if (result.status === "rejected") {
        LOGGER.error({ err: toError(result.reason) }, `Failed to destroy av3a OnlineStreamer`);
      }
    }
  }

  async start(playInfo: AudioPlayInfo): Promise<void> {
    // Claim the freshness sequence at request entry, before any await, so the
    // claim order matches request order. Claiming after a (possibly slow) stop
    // of the previous song would let an older request take a larger number and
    // win over a newer request.
    const requestSeq = ++this.requestSeq;
    const isStale = () => requestSeq !== this.requestSeq;

    // Stop whatever is playing WITHOUT invalidating our own claim: this stop is
    // part of starting our song, not an external cancel.
    await this.stopActive();

    // A newer request or an external stop arrived while we were stopping the
    // previous song; abandon quietly (nothing has been created yet).
    if (isStale()) return;

    const isUrlAv3a = playInfo.type === 4 && playInfo.audioFormat === "av3a";
    const isLocal = playInfo.type === 0;
    if (!isUrlAv3a && !isLocal) {
      LOGGER.warn(
        { playId: playInfo.playId, type: playInfo.type },
        "Unsupported play info for AV3A playback"
      );
      this.sendEvent("error", "Unsupported play info for AV3A playback");
      return;
    }

    let source: Av3aM4aSource;
    let track: StreamedTrack | undefined;
    const destroyTrack = async () => {
      this.destroyTrackInBackground(track);
      track = undefined;
    };

    if (isLocal) {
      // A local file's codec is not signalled by playInfo; sniff the container.
      const localPath = normalizePath(playInfo.path);
      if (!(await isAv3aFile(localPath))) {
        if (!isStale()) {
          LOGGER.warn({ path: localPath }, "Selected file does not contain an AV3A track");
          this.sendEvent("error", "Selected file does not contain an AV3A track");
        }
        return;
      }
      if (isStale()) return;
      const localSource = new LocalByteRangeSource(localPath);
      await localSource.whenReady();
      source = localSource;
    } else {
      const songId = playInfo.songId;
      const streamed = new StreamedTrack({
        url: playInfo.musicurl,
        songId,
        md5: playInfo.md5,
        bitrate: playInfo.bitrate,
        playInfoStr: playInfo.playInfoStr,
        onProgress: (loaded, total) => {
          if (this.state?.track !== streamed) return;
          this.sendEvent("progress", loaded, total);
        },
        onError: (error) => {
          LOGGER.error({ err: error }, `Av3a OnlineStreamer errored`);
        },
      });
      track = streamed;

      try {
        await streamed.whenReady();
      } catch (error) {
        // Only the newest request reports its own preparation failure.
        if (!isStale()) {
          this.sendEvent("error", toError(error).message);
        }
        await destroyTrack();
        return;
      }
      if (isStale()) {
        await destroyTrack();
        return;
      }
      source = streamed;
    }

    // A newer request superseded this one — or a stop was requested while this
    // one was still preparing.
    if (isStale()) {
      await destroyTrack();
      return;
    }

    const rendererWebContents = mainWindow?.webContents;
    if (!rendererWebContents || mainWindow?.isDestroyed()) {
      this.sendEvent("error", "Player window is not available");
      await destroyTrack();
      return;
    }

    // Decode + pacing run in a dedicated utility process. PCM and renderer flow
    // control travel on a direct renderer<->utility channel, so playback keeps
    // going even while this (main) process is blocked, e.g. by a window drag.
    const process = new Av3aPlaybackProcess({
      source,
      rendererWebContents,
      sendEvent: (event, ...args) => this.sendEvent(event, ...args),
    });

    this.state = { playId: playInfo.playId, source, process, track };
    try {
      await process.start();
    } catch (error) {
      if (this.state?.process === process) this.state = null;
      await process.stop().catch(() => {});
      await destroyTrack();
      if (!isStale()) {
        LOGGER.error(
          { err: toError(error), playId: playInfo.playId },
          "Failed to start AV3A playback"
        );
        this.sendEvent("error", toError(error).message);
      }
      return;
    }
    if (!isStale()) {
      LOGGER.info(
        {
          playId: playInfo.playId,
          songId: playInfo.songId,
          source: isLocal ? "local" : "stream",
        },
        "AV3A playback started"
      );
    }
    if (isStale()) {
      // Superseded while starting; tear down quietly (the newer request owns it).
      if (this.state?.process === process) this.state = null;
      await process.stop().catch(() => {});
      await destroyTrack();
    }
  }
}
