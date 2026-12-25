import { describe, expect, it } from "vitest";

import { toError } from "@shared/util/error";

describe("toError", () => {
  it("returns the same instance for an Error", () => {
    const err = new Error("boom");
    expect(toError(err)).toBe(err);
  });

  it("wraps non-Error throwables", () => {
    expect(toError("boom").message).toBe("boom");
    expect(toError(42).message).toBe("42");
    expect(toError(undefined).message).toBe("undefined");
  });
});
