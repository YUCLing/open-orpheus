import { beforeEach, describe, expect, it, vi } from "vitest";

import { installLoggerStub } from "../helpers/globals";

const hoisted = vi.hoisted(() => ({
  post: vi.fn(),
}));

vi.mock("../../src/main/cookie", () => ({
  getCookies: vi.fn(async () => ({})),
}));
vi.mock("../../src/main/request", () => ({
  client: { post: hoisted.post },
}));

const logger = installLoggerStub();

import { setStatisEndpoint, statisV2, type DawnEntry } from "../../src/main/dawn";

function entries(count: number, marker: string): DawnEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    action: "test",
    data: `${marker}-${i}`,
  }));
}

function filenameOf(body: Buffer): string {
  const match = body.toString("utf8").match(/filename="([^"]+)"/);
  if (!match) throw new Error("filename missing from multipart body");
  return match[1]!;
}

/** Emit enough entries to form one bundle and trigger its upload. */
function enqueueBundle(marker: string): void {
  statisV2("dawn", entries(20, marker));
}

describe("dawn upload failure throttling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setStatisEndpoint("https://example.test/upload");
  });

  it("keeps a failing bundle suppressed after another bundle uploads successfully", async () => {
    const failingFilename = new Set<string>();
    hoisted.post.mockImplementation(async (_url: string, options: { body: Buffer }) => {
      const filename = filenameOf(options.body);
      if (failingFilename.size === 0 || failingFilename.has(filename)) {
        if (failingFilename.size === 0) failingFilename.add(filename);
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
      return {
        statusCode: 200,
        body: JSON.stringify({ code: 200, data: { successfiles: [filename] } }),
      };
    });

    // First bundle fails; the second bundle succeeds and used to clear all
    // throttling state.
    enqueueBundle("first");
    await vi.waitFor(() => expect(hoisted.post).toHaveBeenCalledTimes(1));
    enqueueBundle("second");
    // The next cycle retries the failed bundle, then uploads the new one.
    await vi.waitFor(() => expect(hoisted.post).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 0));
    expect(logger.error).toHaveBeenCalledTimes(1);

    // The failing bundle stays queued and fails again on the next cycle. It is
    // still inside the 60s window, so it must be suppressed rather than logged
    // again.
    enqueueBundle("third");
    await vi.waitFor(() => expect(hoisted.post).toHaveBeenCalledTimes(5));
    await new Promise((r) => setTimeout(r, 0));
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
