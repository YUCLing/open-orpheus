import type { ByteRangeSource } from "./ByteRangeSource";

type RequestRange = {
  start: number;
  end: number;
};

class RangeNotSatisfiableError extends Error {}

/**
 * Serve a `ByteRangeSource` as an HTTP response, including single-range
 * requests. Both local files and downloaded temp files go through this helper
 * so range semantics and headers are identical for either.
 */
export async function serveRange(request: Request, source: ByteRangeSource): Promise<Response> {
  try {
    await source.whenReady();
  } catch (error) {
    if (source.destroyed) {
      return new Response("Source has been destroyed", { status: 410 });
    }
    const normalized = error instanceof Error ? error : new Error(String(error));
    return new Response(normalized.message, { status: 500 });
  }
  if (source.destroyed) {
    return new Response("Source has been destroyed", { status: 410 });
  }

  const totalLength = source.totalLength;
  const rangeHeader = request.headers.get("range");
  const isRangeRequest = rangeHeader !== null;

  let range: RequestRange;
  try {
    range = parseRequestRange(rangeHeader, totalLength);
  } catch (error) {
    if (!(error instanceof RangeNotSatisfiableError)) throw error;
    return new Response("Range Not Satisfiable", {
      status: 416,
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${totalLength}`,
      },
    });
  }

  const chunkLength = range.end - range.start;
  const readAbortController = new AbortController();
  const abortRead = () => {
    readAbortController.abort(request.signal.reason);
  };
  if (request.signal.aborted) {
    abortRead();
  } else {
    request.signal.addEventListener("abort", abortRead, { once: true });
  }
  const cleanupRead = () => {
    request.signal.removeEventListener("abort", abortRead);
  };

  let iterator: AsyncIterator<Uint8Array>;
  try {
    iterator = source
      .readRange(range.start, range.end, readAbortController.signal)
      [Symbol.asyncIterator]();
  } catch (error) {
    cleanupRead();
    if (source.destroyed) {
      return new Response("Source has been destroyed", { status: 410 });
    }
    throw error;
  }
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": source.mimeType,
    "Content-Length": chunkLength.toString(),
  });
  if (isRangeRequest) {
    headers.set("Content-Range", `bytes ${range.start}-${range.end - 1}/${totalLength}`);
  }

  return new Response(
    asyncIteratorToReadableStream(iterator, {
      abort: () => readAbortController.abort(),
      cleanup: cleanupRead,
    }),
    {
      status: isRangeRequest ? 206 : 200,
      headers,
    }
  );
}

function parseRequestRange(rangeHeader: string | null, totalLength: number): RequestRange {
  if (!rangeHeader) return { start: 0, end: totalLength };

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) throw new RangeNotSatisfiableError();

  const [, startText, endText] = match;
  if (!startText && !endText) throw new RangeNotSatisfiableError();

  let start: number;
  let end: number;

  if (!startText) {
    const suffixLength = Number.parseInt(endText, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      throw new RangeNotSatisfiableError();
    }
    start = Math.max(0, totalLength - suffixLength);
    end = totalLength;
  } else {
    start = Number.parseInt(startText, 10);
    const parsedEnd = endText ? Number.parseInt(endText, 10) + 1 : undefined;
    end = parsedEnd ?? totalLength;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new RangeNotSatisfiableError();
  }

  start = normalizeBoundary(start);
  end = normalizeBoundary(end);

  if (start >= totalLength || end <= start) {
    throw new RangeNotSatisfiableError();
  }

  return {
    start,
    end: Math.min(end, totalLength),
  };
}

function asyncIteratorToReadableStream(
  iterator: AsyncIterator<Uint8Array>,
  hooks: {
    abort: () => void;
    cleanup: () => void;
  }
) {
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    hooks.cleanup();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel() {
      if (closed) return;
      closed = true;
      hooks.cleanup();
      // Abort the read before awaiting exit, so a pull blocked on the network
      // is interrupted instead of leaving the iterator to finish first.
      hooks.abort();
      await iterator.return?.();
    },
  });
}

function normalizeBoundary(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}
