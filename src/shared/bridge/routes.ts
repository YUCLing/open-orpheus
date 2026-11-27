/**
 * Route pattern compilation for bridge mount ACLs and link rewrites.
 *
 * Patterns are dot-separated segments:
 *   - a literal segment matches itself,
 *   - `*` matches exactly one non-empty segment,
 *   - `**` matches the remainder of the route and is only valid as the last
 *     segment.
 *
 * Rewrite targets refer to captures with `$1`, `$2`, ... in source order.
 */

import { BridgeError } from "./protocol";

export interface RouteMatch {
  /** The pattern that matched. */
  readonly pattern: string;
  /** The route the frame carried when it entered the link. */
  readonly route: string;
  /** The route the frame must carry when it leaves the link. */
  readonly to: string;
}

export interface RouteMatcher {
  matches(route: string): boolean;
}

interface CompiledRule {
  readonly from: string;
  readonly to: string;
  readonly re: RegExp;
  readonly captures: number;
}

const escapeSegment = (segment: string): string => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Compile one pattern. Throws `InvalidRoutePattern` for empty segments and for
 * a `**` that is not the final segment.
 */
export function compilePattern(pattern: string): { re: RegExp; captures: number } {
  if (!pattern) throw new BridgeError("InvalidRoutePattern", "Route pattern must not be empty");

  const segments = pattern.split(".");
  if (segments.some((segment) => segment.length === 0)) {
    throw new BridgeError("InvalidRoutePattern", `Route pattern "${pattern}" has an empty segment`);
  }

  let source = "^";
  let captures = 0;

  segments.forEach((segment, index) => {
    if (index > 0) source += "\\.";
    if (segment === "**") {
      if (index !== segments.length - 1) {
        throw new BridgeError(
          "InvalidRoutePattern",
          `Route pattern "${pattern}" uses "**" before the last segment`
        );
      }
      source += "(.+)";
      captures += 1;
      return;
    }
    if (segment === "*") {
      source += "([^.]+)";
      captures += 1;
      return;
    }
    source += escapeSegment(segment);
  });

  return { re: new RegExp(`${source}$`), captures };
}

/** Matcher used for per-port ingress ACLs (`attach({ expose })`). */
export function compileMatcher(patterns: readonly string[]): RouteMatcher {
  const compiled = patterns.map((pattern) => compilePattern(pattern).re);
  return {
    matches(route: string): boolean {
      return compiled.some((re) => re.test(route));
    },
  };
}

/**
 * Ordered rewrite table. The first matching rule wins; a route that matches
 * none is not allowed through the link.
 */
export class RouteTable {
  private constructor(private readonly rules: readonly CompiledRule[]) {}

  static from(routes: Readonly<Record<string, string>>): RouteTable {
    const rules: CompiledRule[] = [];

    for (const [from, to] of Object.entries(routes)) {
      const { re, captures } = compilePattern(from);
      if (!to) throw new BridgeError("InvalidRouteTarget", `Route target for "${from}" is empty`);

      for (const match of to.matchAll(/\$(\d+)/g)) {
        const reference = Number(match[1]);
        if (reference < 1 || reference > captures) {
          throw new BridgeError(
            "InvalidRouteTarget",
            `Route target "${to}" references $${reference} but "${from}" only captures ${captures} segment(s)`
          );
        }
      }

      rules.push({ from, to, re, captures });
    }

    if (rules.length === 0) {
      throw new BridgeError("EmptyRouteTable", "A link needs at least one route rule");
    }

    return new RouteTable(rules);
  }

  rewrite(route: string): RouteMatch | null {
    for (const rule of this.rules) {
      const match = rule.re.exec(route);
      if (!match) continue;
      const to = rule.to.replace(/\$(\d+)/g, (_whole, index: string) => match[Number(index)] ?? "");
      return { pattern: rule.from, route, to };
    }
    return null;
  }
}
