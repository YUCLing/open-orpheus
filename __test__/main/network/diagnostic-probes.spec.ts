import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  CAPTIVE_PORTAL_PROBE_URL,
  DNS_TIMEOUT_MS,
  PING_TIMEOUT_MS,
  TRACEROUTE_MAX_HOPS,
  TRACEROUTE_TIMEOUT_MS,
  detectRestricted,
  formatPingResult,
  formatTracerouteHop,
  isValidSpeedUrl,
  measureDownload,
  pingAddress,
  qualityForRtt,
  resolveDomain,
  tracerouteAddress,
} from "@main/network/diagnostic/probes";

describe("resolveDomain", () => {
  it("deduplicates addresses while preserving resolver order", async () => {
    const lookup = vi.fn(async () => [
      { address: "59.111.181.38", family: 4 },
      { address: "59.111.181.35", family: 4 },
      { address: "59.111.181.38", family: 4 },
    ]);
    const addresses = await resolveDomain("163cn.tv", new AbortController().signal, {
      lookup,
    });
    expect(addresses).toEqual(["59.111.181.38", "59.111.181.35"]);
  });

  it("rejects when the lookup fails", async () => {
    const lookup = vi.fn(async () => {
      throw new Error("ENOTFOUND");
    });
    await expect(
      resolveDomain("nope.invalid", new AbortController().signal, { lookup })
    ).rejects.toThrow("ENOTFOUND");
  });

  it("times out a hanging lookup", async () => {
    vi.useFakeTimers();
    try {
      const lookup = vi.fn(() => new Promise<never>(() => undefined));
      const pending = resolveDomain("slow.example", new AbortController().signal, {
        lookup,
        dnsTimeoutMs: DNS_TIMEOUT_MS,
      });
      const assertion = expect(pending).rejects.toThrow("probe timeout");
      await vi.advanceTimersByTimeAsync(DNS_TIMEOUT_MS);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ping result formatting", () => {
  it("formats ping results exactly like the capture", () => {
    expect(formatPingResult("59.111.181.35", 35)).toBe("59.111.181.35|良好|0%|35ms");
    expect(formatPingResult("59.111.181.35", 35.4)).toBe("59.111.181.35|良好|0%|35ms");
    expect(formatPingResult("59.111.181.35", null)).toBe("59.111.181.35|超时|100%|0ms");
    expect(qualityForRtt(100)).toBe("良好");
    expect(qualityForRtt(101)).toBe("一般");
    expect(qualityForRtt(251)).toBe("较差");
  });
});

describe("pingAddress", () => {
  it("runs the injected native probe and formats a reply", async () => {
    const ping = vi.fn(async () => 35.2);
    const signal = new AbortController().signal;
    const result = await pingAddress("59.111.181.35", signal, { ping });
    expect(result).toBe("59.111.181.35|良好|0%|35ms");
    expect(ping).toHaveBeenCalledWith("59.111.181.35", PING_TIMEOUT_MS, signal);
  });

  it("uses the configured ping timeout", async () => {
    const ping = vi.fn(async () => 10);
    await pingAddress("1.2.3.4", new AbortController().signal, { ping, pingTimeoutMs: 1234 });
    expect(ping).toHaveBeenCalledWith("1.2.3.4", 1234, expect.any(AbortSignal));
  });

  it("reports a timeout when the native probe gets no reply", async () => {
    const ping = vi.fn(async () => null);
    await expect(pingAddress("1.2.3.4", new AbortController().signal, { ping })).resolves.toBe(
      "1.2.3.4|超时|100%|0ms"
    );
  });

  it("propagates native failures instead of pretending there was no reply", async () => {
    const error = Object.assign(new Error("ERR_NO_ICMP_PERMISSION: denied"), {
      code: "ERR_NO_ICMP_PERMISSION",
    });
    const ping = vi.fn(async () => {
      throw error;
    });
    await expect(pingAddress("1.2.3.4", new AbortController().signal, { ping })).rejects.toBe(
      error
    );
  });

  it("rejects with AbortError before calling the probe when already aborted", async () => {
    const ping = vi.fn(async () => 1);
    const controller = new AbortController();
    controller.abort();
    await expect(pingAddress("1.2.3.4", controller.signal, { ping })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(ping).not.toHaveBeenCalled();
  });

  it("propagates an AbortError raised while the probe is in flight", async () => {
    const ping = vi.fn(
      (_address: string, _timeoutMs: number, signal?: AbortSignal) =>
        new Promise<number>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const error = new Error("operation aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const controller = new AbortController();
    const pending = pingAddress("1.2.3.4", controller.signal, { ping });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("traceroute", () => {
  it("formats numbered hop lines with the native client indentation", () => {
    expect(
      formatTracerouteHop({
        ttl: 1,
        router: "192.168.90.2",
        rttMs: 0.5,
        timedOut: false,
        target: false,
      })
    ).toBe("  1    <1 ms 192.168.90.2");
    expect(
      formatTracerouteHop({
        ttl: 2,
        router: "172.24.27.254",
        rttMs: 2.3,
        timedOut: false,
        target: false,
      })
    ).toBe("  2    2 ms 172.24.27.254");
    expect(
      formatTracerouteHop({
        ttl: 10,
        router: null,
        rttMs: null,
        timedOut: true,
        target: false,
      })
    ).toBe(" 10    *");
    expect(
      formatTracerouteHop({
        ttl: 3,
        router: "1.1.1.1",
        rttMs: null,
        timedOut: false,
        target: true,
      })
    ).toBe("  3    1.1.1.1");
  });

  it("splits the trace budget across the hops and returns formatted lines", async () => {
    const traceroute = vi.fn(async () => [
      { ttl: 1, router: "192.168.90.2", rttMs: 0.4, timedOut: false, target: false },
      { ttl: 2, router: null, rttMs: null, timedOut: true, target: false },
    ]);
    const signal = new AbortController().signal;
    const lines = await tracerouteAddress("1.2.3.4", signal, { traceroute });
    expect(lines).toEqual(["  1    <1 ms 192.168.90.2", "  2    *"]);
    expect(traceroute).toHaveBeenCalledWith(
      "1.2.3.4",
      TRACEROUTE_MAX_HOPS,
      Math.floor(TRACEROUTE_TIMEOUT_MS / TRACEROUTE_MAX_HOPS),
      signal
    );
  });

  it("uses the configured trace timeout", async () => {
    const traceroute = vi.fn(async () => []);
    await tracerouteAddress("1.2.3.4", new AbortController().signal, {
      traceroute,
      tracerouteTimeoutMs: 4000,
    });
    expect(traceroute).toHaveBeenCalledWith(
      "1.2.3.4",
      TRACEROUTE_MAX_HOPS,
      Math.floor(4000 / TRACEROUTE_MAX_HOPS),
      expect.any(AbortSignal)
    );
  });

  it("returns an empty list when the native trace produced no hops", async () => {
    const traceroute = vi.fn(async () => []);
    await expect(
      tracerouteAddress("1.2.3.4", new AbortController().signal, { traceroute })
    ).resolves.toEqual([]);
  });

  it("propagates native failures instead of falling back", async () => {
    const error = Object.assign(new Error("ERR_NO_ICMP_PERMISSION: denied"), {
      code: "ERR_NO_ICMP_PERMISSION",
    });
    const traceroute = vi.fn(async () => {
      throw error;
    });
    await expect(
      tracerouteAddress("1.2.3.4", new AbortController().signal, { traceroute })
    ).rejects.toBe(error);
  });

  it("rejects with AbortError before calling the probe when already aborted", async () => {
    const traceroute = vi.fn(async () => []);
    const controller = new AbortController();
    controller.abort();
    await expect(
      tracerouteAddress("1.2.3.4", controller.signal, { traceroute })
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(traceroute).not.toHaveBeenCalled();
  });
});

describe("speed measurement", () => {
  it("validates only http/https URLs", () => {
    expect(isValidSpeedUrl("https://d2.music.126.net/x.txt")).toBe(true);
    expect(isValidSpeedUrl("http://d2.music.126.net/x.txt")).toBe(true);
    expect(isValidSpeedUrl("file:///etc/passwd")).toBe(false);
    expect(isValidSpeedUrl("not a url")).toBe(false);
    expect(isValidSpeedUrl(undefined)).toBe(false);
  });

  it("counts bytes and reports rounded bytes/second", async () => {
    const stream = new PassThrough();
    let clock = 1000;
    const promise = measureDownload("https://example.com/speed.txt", new AbortController().signal, {
      now: () => clock,
      openStream: async () => {
        queueMicrotask(() => {
          stream.write(Buffer.alloc(512));
          stream.write(Buffer.alloc(512));
          stream.end();
        });
        return { stream, status: 200 };
      },
    });
    clock = 2000;
    await expect(promise).resolves.toEqual({ bytesPerSecond: 1024 });
  });

  it("stops at the byte cap", async () => {
    const stream = new PassThrough();
    let clock = 1000;
    const promise = measureDownload("https://example.com/speed.txt", new AbortController().signal, {
      now: () => clock,
      speedMaxBytes: 1024,
      openStream: async () => {
        queueMicrotask(() => {
          stream.write(Buffer.alloc(600));
          stream.write(Buffer.alloc(600));
          stream.write(Buffer.alloc(600));
        });
        return { stream, status: 200 };
      },
    });
    clock = 2000;
    await expect(promise).resolves.toEqual({ bytesPerSecond: 1200 });
  });

  it("reports zero when the response is an HTTP error page", async () => {
    for (const status of [403, 404, 500]) {
      const stream = new PassThrough();
      const promise = measureDownload(
        "https://example.com/speed.txt",
        new AbortController().signal,
        {
          openStream: async () => {
            queueMicrotask(() => {
              stream.write(Buffer.alloc(1024));
              stream.end();
            });
            return { stream, status };
          },
        }
      );
      await expect(promise).resolves.toEqual({ bytesPerSecond: 0 });
    }
  });

  it("reports zero on stream error or missing stream factory", async () => {
    const stream = new PassThrough();
    const failing = measureDownload("https://example.com/speed.txt", new AbortController().signal, {
      openStream: async () => {
        stream.destroy(new Error("network down"));
        return { stream, status: 200 };
      },
    });
    await expect(failing).resolves.toEqual({ bytesPerSecond: 0 });
    await expect(
      measureDownload("https://example.com/speed.txt", new AbortController().signal, {})
    ).resolves.toEqual({ bytesPerSecond: 0 });
  });

  it("finishes promptly and destroys the stream when aborted", async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const promise = measureDownload("https://example.com/speed.txt", controller.signal, {
      openStream: async () => ({ stream, status: 200 }),
    });
    await Promise.resolve();
    controller.abort();
    await expect(promise).resolves.toEqual({ bytesPerSecond: 0 });
    expect(stream.destroyed).toBe(true);
  });
});

describe("captive portal detection", () => {
  it("reports restricted when a portal answers anything but 204", async () => {
    const probe = vi.fn(async () => ({ status: 200 }));
    await expect(
      detectRestricted(new AbortController().signal, { captiveProbe: probe })
    ).resolves.toBe(true);
    expect(probe).toHaveBeenCalledWith(
      CAPTIVE_PORTAL_PROBE_URL,
      expect.objectContaining({ timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) })
    );
    await expect(
      detectRestricted(new AbortController().signal, {
        captiveProbe: async () => ({ status: 302 }),
      })
    ).resolves.toBe(true);
  });

  it("reports open when the expected 204 comes back", async () => {
    await expect(
      detectRestricted(new AbortController().signal, {
        captiveProbe: async () => ({ status: 204 }),
      })
    ).resolves.toBe(false);
  });

  it("treats timeouts, failures, and aborts as not restricted", async () => {
    const hanging = vi.fn(() => new Promise<{ status: number }>(() => undefined));
    vi.useFakeTimers();
    try {
      const pending = detectRestricted(new AbortController().signal, {
        captiveProbe: hanging,
        captiveTimeoutMs: 100,
      });
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await expect(
      detectRestricted(new AbortController().signal, {
        captiveProbe: async () => {
          throw new Error("network down");
        },
      })
    ).resolves.toBe(false);
    const controller = new AbortController();
    controller.abort();
    const probe = vi.fn(async () => ({ status: 200 }));
    await expect(detectRestricted(controller.signal, { captiveProbe: probe })).resolves.toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it("skips the probe when no runtime is supplied", async () => {
    await expect(detectRestricted(new AbortController().signal)).resolves.toBe(false);
  });
});
