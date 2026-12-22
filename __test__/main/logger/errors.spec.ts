import { describe, expect, it } from "vitest";

import { createErrorSerializer, serializeError } from "../../../src/main/logger/errors";

function bigRequestError() {
  const certs = Array.from(
    { length: 50 },
    (_, i) => `-----BEGIN CERTIFICATE-----\nCERT${i}\n-----END CERTIFICATE-----`
  );
  const error = Object.assign(new Error("Client network socket disconnected"), {
    name: "RequestError",
    code: "ECONNRESET",
    options: {
      https: { certificateAuthority: certs },
      body: { data: Array.from({ length: 1000 }, (_, i) => i) },
      method: "POST",
      url: { href: "https://clientlog3.music.163.com/api/clientlog/encrypt/upload" },
    },
    request: { timings: { start: 1, socket: 2 } },
  });
  return error;
}

describe("error log serialization", () => {
  it("drops the TLS certificate chain and request body", () => {
    const error = bigRequestError();
    const serialized = serializeError(error);
    const text = JSON.stringify(serialized);
    expect(text).not.toContain("BEGIN CERTIFICATE");
    expect(text).not.toContain("certificateAuthority");
    expect(text).not.toContain("CERT0");
    expect(text).not.toContain('"data"');
    expect(serialized.message).toBe("Client network socket disconnected");
    expect(serialized.code).toBe("ECONNRESET");
    expect(serialized.stack).toContain("RequestError");
    expect(serialized.request).toMatchObject({
      method: "POST",
      url: "https://clientlog3.music.163.com/api/clientlog/encrypt/upload",
    });
    expect(text.length).toBeLessThan(20000);
  });

  it("keeps causes and aggregate errors bounded", () => {
    const inner = Object.assign(new Error("inner"), {
      code: "ETIMEDOUT",
      options: { https: { ca: ["CERT"] } },
    });
    const outer = Object.assign(new Error("outer", { cause: inner }), {
      errors: [
        Object.assign(new Error("agg"), { options: { https: { certificateAuthority: ["CERT"] } } }),
      ],
    });
    const serialized = serializeError(outer);
    const text = JSON.stringify(serialized);
    expect(text).not.toContain("CERT");
    expect(serialized.cause).toMatchObject({ message: "inner", code: "ETIMEDOUT" });
    expect(Array.isArray(serialized.aggregateErrors)).toBe(true);
  });

  it("never walks non-error structured objects for the err field", () => {
    const serializer = createErrorSerializer();
    const out = serializer({
      message: "not an error",
      options: { https: { certificateAuthority: ["CERT"] } },
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain("certificateAuthority");
    expect(text).not.toContain("CERT");
  });

  it("handles circular objects", () => {
    const value: Record<string, unknown> = { a: "x" };
    value.self = value;
    const out = createErrorSerializer()(value);
    expect(JSON.stringify(out)).toContain("[Circular]");
  });

  it("stops recursing once the depth limit is exhausted on long cause chains", () => {
    let error = Object.assign(new Error("deep-leaf"), { code: "LEAF" });
    for (let i = 0; i < 10; i++) {
      error = Object.assign(new Error(`level-${i}`, { cause: error }), { code: `C${i}` });
    }
    const serialized = serializeError(error);
    const text = JSON.stringify(serialized);
    expect(text).not.toContain("deep-leaf");
    expect(text).toContain("[Max depth]");
    let nodes = 0;
    let node: Record<string, unknown> | undefined = serialized;
    while (node) {
      nodes++;
      node = node.cause as Record<string, unknown> | undefined;
      if (node?.message === "[Max depth]") break;
    }
    expect(nodes).toBeLessThanOrEqual(4);
  });

  it("bounds nested aggregate error trees", () => {
    let aggregate = new AggregateError([new Error("deep-leaf")], "agg-4");
    for (let i = 3; i >= 0; i--) {
      aggregate = new AggregateError([aggregate], `agg-${i}`);
    }
    const serialized = serializeError(aggregate);
    const text = JSON.stringify(serialized);
    expect(text).not.toContain("deep-leaf");
    expect(text).toContain("[Max depth]");
  });
});
