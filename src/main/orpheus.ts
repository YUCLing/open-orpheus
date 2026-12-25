import { basename, dirname, extname, join, resolve } from "node:path";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

import { Protocol } from "electron";
import mime from "mime";
import unzipper from "unzipper";
import { MusicFile } from "music-tag-native";

import packManager from "./pack";
import WebPack from "./packs/WebPack";
import { fileExists, isFileNotFound } from "./util/fs";
import { selectBestMusicPic } from "./util/musicPicture";
import { normalizePath, sanitizeRelativePath } from "./util/path";
import { data as dataDir, storage as storageDir, wasm } from "./folders";
import { client } from "./request";
import { toError } from "@shared/util/error";

/**
 * Names each cache write's temporary file apart from every other one.
 *
 * `Date.now()` alone repeats within a millisecond, and two requests for the
 * same resource would then write and rename the same file: one of them would
 * fail with no file to rename.
 */
let partialCacheWrites = 0;

/** How long a leftover `.part` file is left alone before it is swept. */
const PARTIAL_LIFETIME_MS = 10 * 60 * 1000;

/**
 * Remove partial cache writes a previous run left behind.
 *
 * A data file is published by renaming its `.part` file, so a process that dies
 * mid-write leaves one behind. Only files older than {@link PARTIAL_LIFETIME_MS}
 * are touched, so a write that is still in flight is never taken away.
 */
async function sweepPartialCacheWrites(dir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // nothing cached yet
  }
  const cutoff = Date.now() - PARTIAL_LIFETIME_MS;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await sweepPartialCacheWrites(path);
      continue;
    }
    if (!entry.name.endsWith(".part")) continue;
    try {
      if ((await stat(path)).mtimeMs < cutoff) await unlink(path);
    } catch {
      // Already gone, or not ours to remove.
    }
  }
}

class NetworkError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

class LoadError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message);
    this.name = "LoadError";
  }
}

type SimpleResponse = {
  status?: number;
  content: BodyInit;
  contentType?: string;
  cacheable?: boolean;
};

async function loadFromFilePath(path: string): Promise<SimpleResponse> {
  try {
    const fileContent = await packManager.getPack<WebPack>("web").readFile(path);
    const contentType = mime.getType(extname(path)) || "application/octet-stream";
    return { content: Buffer.from(fileContent), contentType };
  } catch {
    throw new LoadError("Not Found", 404);
  }
}

function getMd5(content: Uint8Array): string {
  return createHash("md5").update(content).digest("hex");
}

/**
 * Parse search params from an orpheus URL, handling `&&` as the parameter
 * separator (rather than `&`) so that values containing `&&` are preserved.
 */
function getSearchParams(url: string): URLSearchParams {
  const rawSearchIndex = url.indexOf("?");
  const rawSearch = rawSearchIndex >= 0 ? url.slice(rawSearchIndex + 1) : "";
  if (rawSearch.includes("&&")) {
    return new URLSearchParams(
      rawSearch
        .replace(/&&/g, "__ORPHEUS_PARAM_SEP__")
        .replace(/&/g, "%26")
        .replace(/__ORPHEUS_PARAM_SEP__/g, "&")
    );
  }
  return new URL(url).searchParams;
}

export async function loadFromOrpheusUrl(url: string): Promise<SimpleResponse> {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "orpheus:") {
    throw new NetworkError(`Invalid URL protocol: ${parsedUrl.protocol}`);
  }

  LOGGER.debug({ host: parsedUrl.hostname, path: parsedUrl.pathname }, "Routing orpheus request");

  switch (parsedUrl.hostname) {
    case "orpheus":
      // #region orpheus://orpheus/storage/local
      if (parsedUrl.pathname === "/storage/local") {
        const path = parsedUrl.searchParams.get("file");
        if (!path) {
          throw new LoadError("Bad Request: Missing file parameter", 400);
        }
        const filePath = sanitizeRelativePath(storageDir, path);
        if (filePath === false) {
          throw new LoadError("Bad Request: Invalid file path", 400);
        }
        return {
          content: await readFile(filePath),
          contentType: mime.getType(extname(filePath)) || "application/octet-stream",
          cacheable: false,
        };
      }
      // #endregion

      // #region orpheus://orpheus/wasm/
      if (parsedUrl.pathname.startsWith("/wasm/")) {
        const type = parsedUrl.pathname.slice("/wasm/".length);
        const wasmParams = getSearchParams(url);
        const wasmUrl = wasmParams.get("url");
        const md5 = wasmParams.get("MD5");
        const fetchFromServer = wasmParams.get("fetchFromServer") === "true";

        if (!wasmUrl || !md5) {
          throw new LoadError("Bad Request: Missing url or MD5 parameter for wasm", 400);
        }
        let fileExt: string;
        try {
          fileExt = extname(new URL(wasmUrl).pathname);
        } catch {
          fileExt = extname(wasmUrl);
        }
        const cachedPath = resolve(wasm, md5 + fileExt);
        let shouldWriteCache = fetchFromServer;
        let buf!: Buffer<ArrayBuffer>;
        const doFetch = async () => {
          const res = await client(wasmUrl, { throwHttpErrors: false });
          if (res.statusCode < 200 || res.statusCode >= 300) {
            throw new LoadError(
              `Failed to fetch wasm from url: ${res.statusMessage}`,
              res.statusCode
            );
          }
          buf = Buffer.from(res.rawBody) as Buffer<ArrayBuffer>;
        };
        if (!fetchFromServer) {
          try {
            buf = (await readFile(cachedPath)) as Buffer<ArrayBuffer>;
            const actualMd5 = getMd5(buf);
            if (md5 !== actualMd5) {
              LOGGER.warn(
                { expected: md5, actual: actualMd5 },
                "Cached wasm MD5 mismatch, refetching"
              );
              await doFetch();
              shouldWriteCache = true;
            }
          } catch (err) {
            if (isFileNotFound(err)) {
              await doFetch();
              shouldWriteCache = true;
            } else {
              throw err;
            }
          }
        } else {
          await doFetch();
        }
        const actualMd5 = getMd5(buf);
        if (md5 !== actualMd5) {
          throw new LoadError(`Wasm MD5 mismatch: expected ${md5} but got ${actualMd5}`, 400);
        }
        if (shouldWriteCache) {
          await mkdir(wasm, { recursive: true });
          await writeFile(cachedPath, buf);
        }
        if (type === "SDK") {
          const name = wasmParams.get("name");
          if (!name) {
            throw new LoadError("Bad Request: Missing name parameter for wasm SDK", 400);
          }
          const zipper = await unzipper.Open.buffer(buf);
          const file = zipper.files.find((f) => f.path.toLowerCase() === name.toLowerCase());
          if (!file) {
            throw new LoadError(`Wasm SDK zip did not contain the requested file: ${name}`, 404);
          }
          return {
            content: Buffer.from(await file.buffer()),
            contentType: mime.getType(extname(name)) || "application/octet-stream",
          };
        } else if (type === "resource") {
          return {
            content: buf,
            contentType: mime.getType(fileExt) || "application/octet-stream",
          };
        }
        throw new LoadError(`Bad Request: Unsupported wasm type: ${type}`, 400);
      }
      // #endregion

      // #region orpheus://orpheus/customskin
      if (parsedUrl.pathname === "/customskin") {
        const skinParams = getSearchParams(url);
        const id = skinParams.get("id");
        const type = skinParams.get("type");
        const fileUrl = skinParams.get("url");
        const name = skinParams.get("name");
        const fetchFromServer = skinParams.get("fetchFromServer") !== "false";

        // 1. Validate required parameters
        if (!id) {
          throw new LoadError("Bad Request: Missing id parameter for custom skin", 400);
        }
        if (!name) {
          throw new LoadError("Bad Request: Missing name parameter for custom skin", 400);
        }

        // Validate id does not escape the skin base directory
        const skinBaseDir = resolve(dataDir, "wasm/skin");
        const skinPath = sanitizeRelativePath(skinBaseDir, id);
        if (skinPath === false) {
          throw new LoadError("Bad Request: Invalid id parameter for custom skin", 400);
        }

        // Validate name does not escape skinPath
        const filePath = sanitizeRelativePath(skinPath, name);
        if (filePath === false) {
          throw new LoadError("Bad Request: Invalid name parameter for custom skin", 400);
        }
        const isImage = type === "image";

        // 2. Determine if we need to fetch (check if filePath exists)
        const needsFetch = fetchFromServer || !(await fileExists(filePath));

        if (needsFetch) {
          if (!fileUrl) {
            throw new LoadError("Bad Request: Missing url parameter to fetch custom skin", 400);
          }

          // Verify fileUrl is a valid URL
          try {
            new URL(fileUrl);
          } catch {
            throw new LoadError(
              `Bad Request: Invalid url parameter for custom skin: ${fileUrl}`,
              400
            );
          }

          // Fetch from server
          const res = await client(fileUrl, { throwHttpErrors: false });
          if (res.statusCode < 200 || res.statusCode >= 300) {
            throw new LoadError(
              `Failed to fetch custom skin from url: ${res.statusMessage}`,
              res.statusCode
            );
          }

          const rawBuf = Buffer.from(res.rawBody) as Buffer<ArrayBuffer>;

          if (isImage) {
            // Write raw content directly to filePath
            await mkdir(dirname(filePath), { recursive: true });
            await writeFile(filePath, rawBuf);
          } else {
            // Extract ZIP contents into skinPath
            await mkdir(skinPath, { recursive: true });
            const directory = await unzipper.Open.buffer(rawBuf);
            await Promise.all(
              directory.files.map(async (file) => {
                const extractPath = sanitizeRelativePath(skinPath, file.path);
                if (extractPath === false) return; // skip paths that escape skinPath (Zip Slip)
                if (file.type === "Directory") {
                  await mkdir(extractPath, { recursive: true });
                } else {
                  await mkdir(dirname(extractPath), { recursive: true });
                  await writeFile(extractPath, await file.buffer());
                }
              })
            );
          }
          LOGGER.debug(
            { id, name, mode: isImage ? "image" : "archive" },
            "Fetched custom skin asset"
          );
        }

        // 3. Read the requested file from skinPath
        let buf: Buffer<ArrayBuffer>;
        try {
          buf = (await readFile(filePath)) as Buffer<ArrayBuffer>;
        } catch (err) {
          if (isFileNotFound(err)) {
            throw new LoadError(`Not Found: Custom skin file does not exist: ${name}`, 404);
          }
          throw err;
        }

        // 4. Respond with the read data
        return {
          content: buf,
          contentType: mime.getType(extname(name)) || "application/octet-stream",
        };
      }
      // #endregion

      // #region orpheus://orpheus/cacheresource
      if (parsedUrl.pathname === "/cacheresource") {
        // TODO: Index by `id` query, verify against `md5` query
        const id = parsedUrl.searchParams.get("id");
        if (!id) {
          throw new LoadError("Bad Request: Missing ID parameter", 400);
        }
        const md5 = parsedUrl.searchParams.get("md5");
        if (!md5) {
          throw new LoadError("Bad Request: Missing MD5 parameter", 400);
        }

        const cacheResourceDir = join(dataDir, "cacheresource");
        const baseDir = sanitizeRelativePath(cacheResourceDir, md5);
        if (!baseDir) {
          throw new LoadError("Bad file path", 400);
        }
        const fileDir = sanitizeRelativePath(baseDir, md5);
        if (!fileDir) {
          throw new LoadError("Bad file path", 400);
        }

        const path = parsedUrl.searchParams.get("path");
        if (path) {
          // Direct pack file read.
          const filePath = sanitizeRelativePath(fileDir, path);
          if (!filePath) throw new LoadError("Bad file path", 400);
          const contentType = mime.getType(path) ?? "application/octet-stream";
          return {
            content: await readFile(filePath),
            contentType,
          };
        }

        const url = parsedUrl.searchParams.get("url");
        if (!url) {
          throw new LoadError("Bad Request: Missing URL parameter", 400);
        }
        const unpack = parsedUrl.searchParams.get("unpack");

        const cfgPath = sanitizeRelativePath(baseDir, `${id}.cfg`);
        if (!cfgPath) {
          throw new LoadError("Bad file path", 400);
        }

        try {
          if (unpack) {
            const cfg = await readFile(cfgPath, { encoding: "utf-8" });
            const json = JSON.parse(cfg);
            json["code"] = 200;
            return {
              content: JSON.stringify(json),
              contentType: "application/json",
            };
          } else {
            const filePath = join(fileDir, `${md5}.dat`);
            const cachedFile = await readFile(filePath);
            const contentType = mime.getType(url) ?? "application/octet-stream";
            return {
              content: cachedFile,
              contentType,
            };
          }
        } catch {
          // Fail silently, let's try refetching the files.
          LOGGER.debug({ id, md5 }, "Orpheus cacheresource cache miss");
        }

        // Create the most nested dir recursively is enough
        await mkdir(fileDir, { recursive: true });

        const cacheStorage = (await import("./cache")).httpCacheStorage;
        if (!cacheStorage) {
          throw new LoadError("URL cache storage is unavailable", 500);
        }
        const response = await client(url, {
          throwHttpErrors: false,
          cache: cacheStorage,
        });
        if (response.statusCode < 200 || response.statusCode >= 300) {
          throw new LoadError(
            `Failed to fetch resource: ${response.statusMessage}`,
            response.statusCode
          );
        }

        const hash = createHash("md5");
        hash.update(response.rawBody);
        const actualMd5 = hash.digest("hex");
        if (md5 !== actualMd5) throw new LoadError("Bad MD5", 500);

        if (unpack) {
          const zipper = await unzipper.Open.buffer(
            Buffer.from(
              response.rawBody.buffer,
              response.rawBody.byteOffset,
              response.rawBody.byteLength
            )
          );
          const cfg = {
            file: "",
            files: [] as string[],
            filesdir: md5,
            id,
            md5,
          };
          await Promise.all(
            zipper.files.map(async (file) => {
              cfg.files.push(file.path);
              const path = sanitizeRelativePath(fileDir, file.path);
              if (!path) return Promise.resolve(); // Skip
              await mkdir(dirname(path), { recursive: true });
              await writeFile(path, await file.buffer());
            })
          );
          await writeFile(cfgPath, JSON.stringify(cfg));
          return {
            content: JSON.stringify({
              code: 200,
              ...cfg,
            }),
            contentType: "application/json",
          };
        } else {
          const cfg = JSON.stringify({
            file: `${md5}.dat`,
            files: [],
            filesdir: md5,
            id,
            md5,
          });
          // Write the body aside and publish it by rename, so a reader that
          // arrives while it is being written sees either nothing (and
          // refetches) or the whole file — never a truncated one. The config is
          // the pointer to it, so it lands last.
          const dataPath = join(fileDir, `${md5}.dat`);
          const partialPath = `${dataPath}.${process.pid}.${++partialCacheWrites}.part`;
          try {
            await writeFile(partialPath, response.rawBody);
            await rename(partialPath, dataPath);
          } catch (error) {
            // A write that did not land must not leave its temp file behind; a
            // crash is covered by the sweep at startup.
            await unlink(partialPath).catch(() => {});
            throw error;
          }
          await writeFile(cfgPath, cfg);
          const contentType = response.headers["content-type"] || "application/octet-stream";
          return {
            content: response.rawBody,
            contentType,
          };
        }
      }
      // #endregion

      // #region orpheus://orpheus/* (default)
      return await loadFromFilePath(parsedUrl.pathname);
    // #endregion
    // #region orpheus://cache
    case "cache": {
      const url = parsedUrl.search.substring(1); // remove leading '?'
      if (!url) {
        throw new LoadError("Bad Request: Missing URL parameter", 400);
      }
      if (url.startsWith("orpheus:")) {
        return loadFromOrpheusUrl(url);
      }
      const cacheStorage = (await import("./cache")).httpCacheStorage;
      if (!cacheStorage) {
        throw new LoadError("URL cache storage is unavailable", 500);
      }
      const response = await client(url, {
        throwHttpErrors: false,
        cache: cacheStorage,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new LoadError(
          `Failed to fetch resource: ${response.statusMessage}`,
          response.statusCode
        );
      }
      const contentType = response.headers["content-type"] || "application/octet-stream";
      return {
        content: response.rawBody,
        contentType,
      };
    }
    // #endregion
    case "localmusic": {
      // #region orpheus://localmusic/pic
      if (parsedUrl.pathname === "/pic") {
        const path = normalizePath(decodeURIComponent(parsedUrl.search.substring(1))); // remove leading '?'
        try {
          const taggedFile = await MusicFile.load(path);
          const pictures = taggedFile.pictures;
          if (!pictures) {
            throw new LoadError("No pictures for this media", 404);
          }
          const pic = selectBestMusicPic(pictures);
          if (!pic) {
            throw new LoadError("No pictures for this media", 404);
          }
          return {
            // SAFETY: Uint8Array created by NAPI-RS
            content: pic.data.buffer as unknown as ArrayBuffer,
            contentType: pic.mimeType ?? "image/png",
          };
        } catch (err) {
          if (err instanceof LoadError) throw err;
          throw new LoadError("Failed to load the file", 404);
        }
      }
      // #endregion

      // #region orpheus://localmusic/lyric
      if (parsedUrl.pathname === "/lyric") {
        const path = normalizePath(decodeURIComponent(parsedUrl.search.substring(1))); // remove leading '?'
        try {
          const taggedFile = await MusicFile.load(path);
          const lyrics = taggedFile.lyrics;
          if (lyrics) {
            return {
              content: lyrics,
              contentType: "text/plain",
            };
          }
        } catch {
          /* empty */
        }
        try {
          // No embedded lyrics: try the .lrc file sitting next to the music file
          LOGGER.debug({ path }, "Falling back to sidecar lyric file");
          const lrcPath = join(dirname(path), basename(path, extname(path)) + ".lrc");
          const lrcContent = await readFile(lrcPath, "utf8");
          return {
            content: lrcContent,
            contentType: "text/plain",
          };
        } catch {
          // NCM accepts everything, must return with hard error
          throw new NetworkError("No lyrics");
        }
      }
      // #endregion

      throw new LoadError("Not Found", 404);
    }
    default:
      throw new NetworkError(`Unknown URL hostname: ${parsedUrl.hostname}`);
  }
}

export default function registerOrpheusScheme(protocol: Protocol) {
  // Before anything can be served: leftovers from a run that died mid-write.
  void sweepPartialCacheWrites(join(dataDir, "cacheresource"));
  protocol.handle("orpheus", async (request) => {
    try {
      const {
        status = 200,
        content,
        contentType,
        cacheable,
      } = await loadFromOrpheusUrl(request.url);
      const headers: Record<string, string> = {};
      if (contentType) {
        headers["Content-Type"] = contentType;
      }
      if (!cacheable) {
        headers["Cache-Control"] = "no-store";
      }
      return new Response(content, {
        status,
        headers,
      });
    } catch (error) {
      if (error instanceof LoadError) {
        LOGGER.warn({ status: error.status }, "Orpheus request rejected");
        return new Response(error.message, { status: error.status });
      } else if (error instanceof NetworkError) {
        LOGGER.warn({ err: toError(error) }, "Orpheus request rejected with network error");
        return Response.error();
      }
      LOGGER.error({ err: toError(error) }, "Orpheus protocol handler failed");
      return new Response("Internal Server Error", { status: 500 });
    }
  });
}
