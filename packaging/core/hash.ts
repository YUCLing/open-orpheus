import { createHash } from "node:crypto";

/** One SHA-256 spelling, so a digest computed here matches one computed there. */
export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
