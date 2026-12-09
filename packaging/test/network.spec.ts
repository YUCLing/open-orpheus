import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { at, canonical, origins } from "../sources/endpoints.ts";
import { describeError } from "../core/errors.ts";
import { fetchJson, fetchText } from "../sources/http.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))
  );
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A port that was just closed, so connecting to it is refused. */
/** Run a promise expected to reject and return its error, whatever its shape. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected the promise to reject");
}

async function deadAddress(): Promise<string> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((done) => server.close(() => done()));
  return `http://127.0.0.1:${port}`;
}

describe("packaging http", () => {
  it("returns the body and never touches a mirror while the canonical host works", async () => {
    let hits = 0;
    let mirrorHits = 0;
    const canonicalHost = await serve((_request, response) => {
      hits++;
      response.end("canonical\n");
    });
    const mirror = await serve((_request, response) => {
      mirrorHits++;
      response.end("mirror\n");
    });

    const body = await fetchText(
      { url: `${canonicalHost}/file`, mirrors: [`${mirror}/file`] },
      { what: "test file" }
    );

    expect(body).toBe("canonical\n");
    expect(hits).toBe(1);
    expect(mirrorHits).toBe(0);
  });

  it("retries when the body dies after the headers", async () => {
    let hits = 0;
    const host = await serve((_request, response) => {
      hits++;
      if (hits === 1) {
        response.on("error", () => undefined);
        // Flush the headers first, so the client's `fetch` resolves and the
        // failure lands on the body: ten bytes promised, five sent.
        response.writeHead(200, { "content-length": "10" });
        response.flushHeaders();
        setTimeout(() => {
          response.write("short");
          response.destroy();
        }, 60);
        return;
      }
      response.end("complete\n");
    });

    // A 200 is not a successful fetch until the body arrived: without retrying
    // the read, this rejected with a premature-close error.
    const body = await fetchText(`${host}/file`, { what: "truncated body" });

    expect(body).toBe("complete\n");
    expect(hits).toBe(2);
  });

  it("falls back to a mirror when the canonical host is unreachable", async () => {
    const mirror = await serve((_request, response) => response.end("mirrored\n"));
    const dead = await deadAddress();

    const body = await fetchText(
      { url: `${dead}/file`, mirrors: [`${mirror}/file`] },
      {
        what: "mirrored file",
        attempts: 1,
      }
    );

    expect(body).toBe("mirrored\n");
  });

  it("names the host and the transport reason instead of bare 'fetch failed'", async () => {
    const dead = await deadAddress();

    await expect(
      fetchText(`${dead}/SHASUMS256.txt`, { what: "node checksums", attempts: 1 })
    ).rejects.toThrow(/cannot fetch node checksums \(http:\/\/127\.0\.0\.1:\d+\/SHASUMS256\.txt\)/);

    const error = await rejection(
      fetchText(`${dead}/file`, { what: "node checksums", attempts: 1 })
    );
    expect(error.message).toMatch(/ECONNREFUSED/);
    expect(error.message).not.toBe("cannot fetch node checksums");
  });

  it("retries a transient failure before giving up", async () => {
    let hits = 0;
    const host = await serve((_request, response) => {
      hits++;
      if (hits === 1) {
        // A reset before any header is what a mid-flight network failure looks
        // like to fetch: the request never produced a response.
        response.destroy();
        return;
      }
      response.end("second attempt\n");
    });

    const body = await fetchText(`${host}/file`, { what: "flaky metadata", attempts: 2 });

    expect(body).toBe("second attempt\n");
    expect(hits).toBe(2);
  });

  it("retries a 5xx but not a 4xx", async () => {
    const statuses = [500, 200];
    let hits = 0;
    const host = await serve((_request, response) => {
      response.statusCode = statuses[hits++] ?? 200;
      response.end("body\n");
    });

    const body = await fetchText(`${host}/file`, { what: "flaky metadata", attempts: 2 });

    expect(body).toBe("body\n");
    expect(hits).toBe(2);
  });

  it("reports both locations when every one of them fails", async () => {
    const first = await deadAddress();
    const second = await deadAddress();

    const error = await rejection(
      fetchText(
        { url: `${first}/file`, mirrors: [`${second}/file`] },
        { what: "node checksums", attempts: 1, hint: "check connectivity" }
      )
    );

    expect(error.message).toContain(first);
    expect(error.message).toContain(`mirror ${second}`);
    expect(error.message).toContain("hint: check connectivity");
  });

  it("fails fast on a 4xx that another attempt cannot fix", async () => {
    let hits = 0;
    const host = await serve((_request, response) => {
      hits++;
      response.statusCode = 404;
      response.end("not here");
    });

    const error = await rejection(fetchText(`${host}/missing`, { what: "pin", attempts: 3 }));

    expect(hits).toBe(1);
    expect(error.message).toContain("HTTP 404");
  });

  it("reports a timeout as a timeout", async () => {
    const host = await serve(() => {
      // Never responds.
    });

    const error = await rejection(
      fetchText(`${host}/slow`, { what: "slow metadata", attempts: 1, timeoutMs: 100 })
    );

    expect(error.message).toMatch(/timeout/i);
  });

  it("explains a mirror that answers with HTML instead of JSON", async () => {
    const host = await serve((_request, response) => response.end("<html>login</html>"));

    await expect(fetchJson(`${host}/meta`, { what: "npm metadata" })).rejects.toThrow(
      /expected JSON, got 18 bytes/
    );
  });

  it("does not repeat a cause the message already quotes", () => {
    const inner = Object.assign(new Error("spawn flatpak-builder ENOENT"), { code: "ENOENT" });
    const wrapper = new Error(
      "flatpak-builder failed (ENOENT) in /tmp\nspawn flatpak-builder ENOENT",
      { cause: inner }
    );

    expect(describeError(wrapper).match(/spawn flatpak-builder ENOENT/g)).toHaveLength(1);
  });

  it("unwraps cause chains, including aggregate happy-eyeballs failures", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED ::1:443"), {
      code: "ECONNREFUSED",
    });
    const aggregate = Object.assign(new AggregateError([refused], "connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const failure = new TypeError("fetch failed", { cause: aggregate });

    const described = describeError(failure);
    expect(described).toContain("fetch failed");
    expect(described).toContain("ECONNREFUSED ::1:443");
  });
});

describe("packaging endpoints", () => {
  it("keeps mirrors out of generated metadata", () => {
    const target = at(origins.node, "/v1/SHASUMS256.txt");
    expect(target.url).toBe("https://nodejs.org/dist/v1/SHASUMS256.txt");
    expect(target.mirrors?.length).toBeGreaterThan(0);
    expect(canonical(origins.node, "/v1/node.tar.xz")).toBe(
      "https://nodejs.org/dist/v1/node.tar.xz"
    );
  });

  it("can disable mirrors for a network that prefers the canonical failure", () => {
    const previous = process.env.OO_PACKAGING_MIRRORS;
    process.env.OO_PACKAGING_MIRRORS = "off";
    try {
      expect(at(origins.rust, "/dist/x.sha256")).toEqual({
        url: "https://static.rust-lang.org/dist/dist/x.sha256",
      });
    } finally {
      if (previous === undefined) delete process.env.OO_PACKAGING_MIRRORS;
      else process.env.OO_PACKAGING_MIRRORS = previous;
    }
  });
});
