import { describe, expect, it } from "vitest";

import { BridgeError, RouteTable, compileMatcher, compilePattern } from "@shared/bridge";

describe("route patterns", () => {
  it("matches single-segment and remainder globs", () => {
    expect(compilePattern("manage.*").re.test("manage.echo")).toBe(true);
    expect(compilePattern("manage.*").re.test("manage.a.b")).toBe(false);
    expect(compilePattern("manage.**").re.test("manage.a.b")).toBe(true);
    expect(compilePattern("**").re.test("anything.at.all")).toBe(true);
  });

  it("rejects invalid patterns", () => {
    expect(() => compilePattern("manage.**.echo")).toThrowError(BridgeError);
    expect(() => compilePattern("")).toThrowError(BridgeError);
    expect(() => compilePattern("manage..echo")).toThrowError(BridgeError);
  });

  it("matches literal routes in an ingress ACL", () => {
    const matcher = compileMatcher(["manage.**", "plugin.*.events"]);
    expect(matcher.matches("manage.cache.getStats")).toBe(true);
    expect(matcher.matches("plugin.example.events")).toBe(true);
    expect(matcher.matches("lyrics.timeUpdate")).toBe(false);
    expect(compileMatcher([]).matches("anything")).toBe(false);
  });
});

describe("route tables", () => {
  it("rewrites captures in declaration order", () => {
    const table = RouteTable.from({
      manage: "manage",
      "plugin.*": "plugin.example.$1",
      "**": "$1",
    });

    expect(table.rewrite("manage")).toEqual({ pattern: "manage", route: "manage", to: "manage" });
    expect(table.rewrite("plugin.echo")).toEqual({
      pattern: "plugin.*",
      route: "plugin.echo",
      to: "plugin.example.echo",
    });
    // The catch-all is last, so it only sees routes the earlier rules missed.
    expect(table.rewrite("other.route")?.to).toBe("other.route");
  });

  it("returns null when no rule matches", () => {
    const table = RouteTable.from({ "manage.**": "manage.$1" });
    expect(table.rewrite("lyrics.timeUpdate")).toBeNull();
  });

  it("validates target captures", () => {
    expect(() => RouteTable.from({ "manage.*": "manage.$2" })).toThrowError(BridgeError);
    expect(() => RouteTable.from({})).toThrowError(BridgeError);
  });
});
