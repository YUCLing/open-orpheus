/**
 * Build steps as data.
 *
 * Nothing here is shell. A step says what has to happen — make a directory,
 * unpack a pinned archive, run a command — and a renderer decides how the
 * executor spells it. Quoting, `$$` escaping for make, blank-line rules, and
 * per-command shells therefore never leak into the sequence.
 */
import type { PackageArch } from "../core/arch.ts";
import { unameAlternatives } from "../core/arch.ts";
import { shellQuote } from "../core/scripts.ts";
import type { ToolFile } from "../sources/model.ts";

/** A value the renderer knows how to spell. */
export type Ref =
  | { kind: "tool"; tool: ToolFile }
  /** A path in the build tree; may contain `$PWD`-style shell references. */
  | { kind: "path"; path: string }
  /** The tree `pnpm package` produced. */
  | { kind: "app" }
  /** Where the pnpm native package has to be unpacked; depends on the arch. */
  | { kind: "pnpm-native" };

/** A word in an argument list: a literal, or something the renderer spells. */
export type Word = string | Ref;
/** A filesystem target: the same, but a plain string is a path. */
export type Target = string | Ref;

export type Step =
  | { op: "mkdir"; path: Target }
  | { op: "remove"; path: Target }
  | { op: "copy"; from: Target; to: Target }
  | { op: "move"; from: Target; to: Target }
  | { op: "link"; target: Target; path: Target }
  | { op: "untar"; file: Target; into: Target; "no-same-owner"?: boolean; strip?: boolean }
  | { op: "append"; path: Target; text: string }
  /** Append one build-tree file to another. */
  | { op: "concat"; from: Target; to: Target }
  | { op: "install"; from: Target; to: Target; mode: string }
  | { op: "run"; argv: Word[]; env?: Record<string, string> }
  | { op: "pipe"; from: Word[]; to: Word[] }
  | { op: "source"; path: Target }
  | { op: "export"; name: string; value: string }
  /** Fail unless a directory exists, with a message for the operator. */
  | { op: "require-dir"; path: Target; message: string }
  /** Fail unless a command is on PATH. */
  | { op: "require-tool"; command: string }
  /** Point HOME at `path` only when the inherited HOME is not writable. */
  | { op: "writable-home"; path: string }
  /** Choose the pinned archives for the machine doing the build. */
  | { op: "arch-table"; targets: ArchTableEntry[] };

/** One architecture's entry in a shell `uname -m` table. */
export interface ArchTableEntry {
  arch: PackageArch;
  env: Record<string, string>;
}

/** What a renderer needs from the job: only the tree `pnpm package` produced. */
export interface RenderOptions {
  /** `{kind:"app"}` resolves to this, e.g. `out/open-orpheus-linux-x64/.`. */
  appTree: string;
}

/** How every executor names a pinned archive: the architecture env sets it. */
const TOOL_VARIABLE: Record<ToolFile, string> = {
  node: '"$NODE_FILE"',
  rust: '"$RUST_FILE"',
  rustStd: '"$RUST_STD"',
  wasm: '"$WASM_FILE"',
  binaryen: '"$BINARYEN_FILE"',
  pnpmWrapper: '"./$PNPM_WRAPPER"',
  pnpmNative: '"$PNPM_NATIVE"',
};

/** Where the pnpm native package has to be unpacked; the arch env names it. */
const PNPM_NATIVE_DIR = '"$PWD/.toolchain/.npm-prefix/lib/node_modules/$PNPM_NATIVE_DIR"';

function refName(ref: Ref, options: RenderOptions): string {
  switch (ref.kind) {
    case "tool":
      return TOOL_VARIABLE[ref.tool];
    case "path":
      return quotePath(ref.path);
    case "app":
      return options.appTree;
    case "pnpm-native":
      return PNPM_NATIVE_DIR;
  }
}

/** A path expression is double-quoted once it carries a shell reference. */
export function quotePath(path: string): string {
  return path.includes("$") ? `"${path}"` : path;
}

function target(value: Target, options: RenderOptions): string {
  return typeof value === "string" ? quotePath(value) : refName(value, options);
}

function word(value: Word, options: RenderOptions): string {
  if (typeof value !== "string") return refName(value, options);
  return value.includes("$") ? `"${value}"` : shellQuote(value);
}

function render(step: Step, options: RenderOptions): string {
  switch (step.op) {
    case "mkdir":
      return `mkdir -p ${target(step.path, options)}`;
    case "remove":
      return `rm -rf ${target(step.path, options)}`;
    case "copy":
      return `cp -a ${target(step.from, options)} ${target(step.to, options)}`;
    case "move":
      return `mv ${target(step.from, options)} ${target(step.to, options)}`;
    case "link":
      return `ln -sfn ${target(step.target, options)} ${target(step.path, options)}`;
    case "untar": {
      const flags = [
        step["no-same-owner"] ? "--no-same-owner" : "",
        step.strip ? "--strip-components=1" : "",
      ].filter(Boolean);
      const suffix = flags.map((flag) => ` ${flag}`).join("");
      return `tar xf ${target(step.file, options)} -C ${target(step.into, options)}${suffix}`;
    }
    case "append":
      return `printf ${shellQuote(step.text)} >> ${target(step.path, options)}`;
    case "concat":
      return `cat ${target(step.from, options)} >> ${target(step.to, options)}`;
    case "install":
      return `install -Dm${step.mode} ${target(step.from, options)} ${target(step.to, options)}`;
    case "run": {
      const prefix = Object.entries(step.env ?? {})
        .map(([name, value]) => `${name}=${word(value, options)} `)
        .join("");
      return `${prefix}${step.argv.map((value) => word(value, options)).join(" ")}`;
    }
    case "pipe":
      return `${step.from.map((value) => word(value, options)).join(" ")} | ${step.to.map((value) => word(value, options)).join(" ")}`;
    case "source":
      return `. ${target(step.path, options)}`;
    case "export":
      return `export ${step.name}=${step.value.includes("$") ? `"${step.value}"` : shellQuote(step.value)}`;
    case "require-dir":
      return `[ -d ${target(step.path, options)} ] || { echo "${step.message}" >&2; exit 1; }`;
    case "require-tool":
      return `command -v ${step.command} >/dev/null || { echo "${step.command} is required" >&2; exit 1; }`;
    case "writable-home":
      // Keep a usable HOME: rustup resolves its toolchain through
      // RUSTUP_HOME, which defaults to `$HOME/.rustup`, so relocating HOME
      // unconditionally breaks a host `cargo`.
      return `[ -w "\${HOME:-/nonexistent}" ] || { mkdir -p ${step.path}; export HOME="$PWD/${step.path}"; }`;
    case "arch-table":
      throw new Error("an arch table needs one shell; render it with renderShell");
  }
}

/** One shell for the whole sequence: exports and `$PWD`/`$PATH` stay meaningful. */
export function renderShell(steps: Step[], options: RenderOptions): string[] {
  return [
    "set -eu",
    "",
    ...steps.flatMap((step) =>
      step.op === "arch-table" ? archTable(step.targets) : [render(step, options)]
    ),
  ];
}

/** One command per step: nothing can be exported, so the env comes from outside. */
export function renderCommands(steps: Step[], options: RenderOptions): string[] {
  return steps.map((step) => render(step, options));
}

/** One make recipe line per step: `$` is doubled and blank lines would end it. */
export function renderRecipe(steps: Step[], options: RenderOptions): string[] {
  return steps.flatMap((step) => {
    const lines = step.op === "arch-table" ? archTable(step.targets) : [render(step, options)];
    return lines.map((line) => `\t${line.replaceAll("$", () => "$$")}`);
  });
}

function archTable(targets: ArchTableEntry[]): string[] {
  const lines = ['case "$(uname -m)" in'];
  for (const { arch, env } of targets) {
    lines.push(`  ${unameAlternatives(arch)})`);
    for (const [name, value] of Object.entries(env)) {
      lines.push(`    ${name}=${shellQuote(value)}`);
    }
    lines.push("    ;;");
  }
  lines.push('  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;', "esac");
  return lines;
}
