/**
 * Error reporting shared by the CLI and the source resolver.
 *
 * Node reports every transport failure as the same bare `TypeError: fetch
 * failed` and keeps the actual reason — DNS, refused connection, TLS, timeout —
 * on `cause`. Tool wrappers keep the tool's stderr instead. Printing only
 * `message`, as `error: ${error.message}` does, throws both away.
 */

/**
 * An error and its causes, most specific last.
 *
 * Happy-eyeballs failures arrive as an AggregateError over both address
 * families, and only its members carry the address that was actually tried.
 */
function chain(error: Error): Error[] {
  const links: Error[] = [];
  let current: Error | undefined = error;
  for (let depth = 0; current !== undefined && depth < 4; depth++) {
    links.push(current);
    const aggregate: unknown = (current as { errors?: unknown }).errors;
    if (Array.isArray(aggregate) && aggregate.length > 0) {
      links.push(
        ...aggregate.filter((inner): inner is Error => inner instanceof Error).slice(0, 3)
      );
      break;
    }
    const cause: unknown = (current as { cause?: unknown }).cause;
    current = cause instanceof Error ? cause : undefined;
  }
  return links;
}

function qualifier(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error.message.trim();
  if (message === "") return typeof code === "string" && code !== "" ? code : error.name;
  if (typeof code === "string" && code !== "" && !message.includes(code)) {
    return `${message} (${code})`;
  }
  return message;
}

/** Render an error and its causes as one line. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [];
  for (const part of chain(error).map(qualifier)) {
    // A wrapper that already quotes its inner message ("spawn X ENOENT",
    // "Command failed: ...") should not read as two separate failures.
    const previous = parts[parts.length - 1] ?? "";
    if (part === "" || part === previous || previous.includes(part)) continue;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join(" <- ") : error.name;
}

/** The deepest cause, for a headline that has to pick one. */
export function rootCause(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const links = chain(error);
  return qualifier(links[links.length - 1] ?? error);
}
