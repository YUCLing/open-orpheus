import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PROJECT_ROOT } from "../shared/paths.ts";
import { nativeModulesForPlatform } from "../shared/native-modules.ts";
import { buildNativeAddons } from "./lib/native-addons.ts";

/**
 * Native integration coverage.
 *
 * The native suite calls into the compiled addon, so the Rust code behind the N-API
 * boundary only shows up in coverage when the addon itself is instrumented.
 * This script rebuilds the addons in a dedicated target directory with
 * cargo-llvm-cov's compiler wrapper, runs the native suite, then merges the
 * `.profraw` files the addon wrote when each Node process exited.
 *
 * Works on Linux, macOS, and Windows. The resulting lcov is uploaded under the
 * existing `rust` flag, next to the `cargo llvm-cov nextest` report; Codecov
 * merges the two.
 */

const COVERAGE_DIR = join(PROJECT_ROOT, "coverage", "native");
const LCOV_PATH = join(COVERAGE_DIR, "lcov.info");
const JUNIT_PATH = join(PROJECT_ROOT, "test-report.junit.xml");
const TARGET_DIR = join(PROJECT_ROOT, "target", "native-coverage");
const PROFILE_FILE = join(PROJECT_ROOT, "target", "native-coverage-%p-%32m.profraw");

/** Windows tool names carry `.exe`; pnpm is a `.cmd` shim handled by the shell. */
function executable(name: string): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): number {
  const result = spawnSync(command, args, {
    cwd: PROJECT_ROOT,
    env,
    stdio: "inherit",
    // pnpm is a `.cmd` shim on Windows and cannot be spawned directly.
    shell: process.platform === "win32" && command === "pnpm",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function output(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync(command, args, {
    cwd: PROJECT_ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function rustHost(): string {
  const host = /^host: (\S+)$/m.exec(output(executable("rustc"), ["-vV"]))?.[1];
  if (!host) throw new Error("cannot determine the Rust host triple");
  return host;
}

function llvmTool(name: "llvm-profdata" | "llvm-cov"): string {
  const sysroot = output(executable("rustc"), ["--print", "sysroot"]).trim();
  const binary = process.platform === "win32" ? `${name}.exe` : name;
  const tool = join(sysroot, "lib", "rustlib", rustHost(), "bin", binary);
  if (!existsSync(tool)) {
    throw new Error(`${name} is missing; install the llvm-tools-preview component`);
  }
  return tool;
}

/** Undo the POSIX single-quote escaping cargo-llvm-cov emits. */
function shellValue(value: string): string {
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  }
  return value;
}

/**
 * Read cargo-llvm-cov's environment without a shell, so the same code path
 * works on Windows. The wrapper and coverage flags are inherited by the
 * nested `napi build` invocations.
 */
function coverageEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const dump = output(executable("cargo"), ["llvm-cov", "show-env", "--sh"]);
  for (const line of dump.split(/\r?\n/)) {
    const match = /^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) env[match[1]] = shellValue(match[2]);
  }
  // A dedicated target directory keeps instrumented artifacts away from the
  // regular debug/release builds, and guarantees the addons are rebuilt with
  // the coverage wrapper instead of reusing an uninstrumented artifact.
  env.CARGO_TARGET_DIR = TARGET_DIR;
  env.CARGO_INCREMENTAL = "0";
  env.LLVM_PROFILE_FILE = PROFILE_FILE;
  return env;
}

function profiles(): string[] {
  const target = join(PROJECT_ROOT, "target");
  if (!existsSync(target)) return [];
  return readdirSync(target)
    .filter((file) => file.startsWith("native-coverage-") && file.endsWith(".profraw"))
    .map((file) => join(target, file));
}

/** Instrumented cdylibs produced by the napi builds. */
function objects(): string[] {
  const candidates = [join(TARGET_DIR, rustHost(), "debug"), join(TARGET_DIR, "debug")];
  const pattern =
    process.platform === "win32" ? /\.dll$/i : process.platform === "darwin" ? /\.dylib$/ : /\.so$/;
  const found: string[] = [];
  for (const directory of candidates) {
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory)) {
      // Windows cdylibs have no `lib` prefix; build scripts are executables.
      if (pattern.test(file) && !file.startsWith("build_script")) {
        found.push(join(directory, file));
      }
    }
  }
  return found;
}

/**
 * Normalize lcov paths and drop everything outside `modules/`, so the upload
 * only contains the Rust sources under test (not registry dependencies).
 */
function filterLcov(lcov: string): string {
  const sections: string[] = [];
  const records = lcov.split("end_of_record");
  for (const record of records) {
    const lines = record.split("\n").filter((line) => line.length > 0);
    const sourceLine = lines.find((line) => line.startsWith("SF:"));
    if (!sourceLine) continue;
    let source = sourceLine.slice(3).replace(/\\/g, "/");
    const root = PROJECT_ROOT.replace(/\\/g, "/");
    if (source.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      source = source.slice(root.length + 1);
    }
    if (!source.startsWith("modules/")) continue;
    sections.push(lines.map((line) => (line.startsWith("SF:") ? `SF:${source}` : line)).join("\n"));
  }
  return (
    sections.map((section) => `${section}\nend_of_record`).join("\n") +
    (sections.length ? "\n" : "")
  );
}

function generateReport(): void {
  mkdirSync(COVERAGE_DIR, { recursive: true });
  const profraw = profiles();
  if (profraw.length === 0) {
    throw new Error(
      "no .profraw files were produced; the addons were not built with coverage instrumentation"
    );
  }

  const merged = join(COVERAGE_DIR, "native.profdata");
  const profdata = llvmTool("llvm-profdata");
  run(profdata, ["merge", "-sparse", ...profraw, "-o", merged], process.env);

  const instrumented = objects();
  if (instrumented.length === 0) {
    throw new Error("no instrumented addon objects found; was the build instrumented?");
  }

  // llvm-cov only exports the first positional object, so each addon is
  // exported on its own and the resulting records are concatenated.
  const llvmCov = llvmTool("llvm-cov");
  const sections: string[] = [];
  for (const object of instrumented) {
    const args = [
      "export",
      `-instr-profile=${merged}`,
      "-format=lcov",
      `--compilation-dir=${PROJECT_ROOT}`,
    ];
    // MSVC coverage records reference the neighboring PDB directory.
    if (process.platform === "win32") {
      args.push(`--debug-file-directory=${join(TARGET_DIR, rustHost(), "debug")}`);
    }
    args.push(object);
    const exported = output(llvmCov, args, process.env);
    const filtered = filterLcov(exported).trim();
    if (filtered.length > 0) sections.push(filtered);
  }
  const lcov = sections.length > 0 ? `${sections.join("\n")}\n` : "";
  if (!lcov.includes("SF:modules/")) {
    throw new Error("the coverage report contains no modules/ sources");
  }
  writeFileSync(LCOV_PATH, lcov);
  rmSync(merged, { force: true });
  console.log(`Native coverage written to ${LCOV_PATH}`);
}

function commandExists(command: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where.exe" : "which", [command], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

const modules = nativeModulesForPlatform();
if (modules.length === 0) {
  console.error("No native modules are available on this platform.");
  process.exit(1);
}

// Stale profiles from an earlier run would be merged into this one.
for (const file of profiles()) rmSync(file, { force: true });
rmSync(JUNIT_PATH, { force: true });

const env = coverageEnvironment();
const build = buildNativeAddons({ modules, env });
let testStatus = 1;
let reportError: unknown = null;

try {
  const testArgs = [
    "exec",
    "vitest",
    "run",
    "--config",
    "vitest.native.config.ts",
    "--reporter=junit",
    "--outputFile=test-report.junit.xml",
  ];
  const useBus =
    process.platform === "linux" &&
    !process.env.DBUS_SESSION_BUS_ADDRESS &&
    commandExists("dbus-run-session");
  testStatus = useBus
    ? run("dbus-run-session", ["--", "pnpm", ...testArgs], env)
    : run("pnpm", testArgs, env);
} finally {
  try {
    generateReport();
  } catch (error) {
    reportError = error;
  }
  // Always put the original addons back, even if reporting failed.
  build.restore();
}

if (reportError) {
  if (testStatus === 0) throw reportError;
  console.error(reportError);
}

process.exitCode = testStatus;
