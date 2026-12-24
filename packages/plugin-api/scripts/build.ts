import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import {
  collectRegistryEntries,
  IMPORT_EXTENSIONS,
  readAliases,
  readCompilerOptions,
  type RegistryEntry,
} from "../../../tools/registry/scan.ts";
import { REALMS, REALM_IDS, TYPE_ONLY_SDKS, type RealmId } from "../../../tools/config/realms.ts";
import type { TypeOnlySdkConfig } from "../../../tools/registry/realms.types.ts";

/**
 * Generate the self-contained `@open-orpheus/plugin-api` type package.
 *
 * This pipeline produces the realm declarations plus the small runtime client
 * plugin scripts bundle (`runtime/index.ts`). Each realm's runtime registry is a
 * separate build-time concern (`tools/forge/plugins/RegistryPlugin.ts`, served as
 * `virtual:open-orpheus/registry[/<realm>]`); the two share only the reader in
 * `tools/registry/scan.ts`.
 */
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(SCRIPT_DIR, "..");
const ROOT = path.resolve(PACKAGE_ROOT, "../..");
const DIST = path.join(PACKAGE_ROOT, "dist");

interface RealmBuild {
  id: RealmId;
  /** Contract file rooted in the program. */
  contract: string;
  /** Directory holding `src/**` declarations for this realm. */
  host: string;
  /** Precise `RegistryLoad` map file. */
  registryMap: string;
  /** Package subpath entry point. */
  index: string;
  /** Export lines for `index`. */
  indexExports: string[];
  /** Package subpath declared in `package.json` exports. */
  packageSubpath: string;
}

export function generateApi(): number {
  rmSync(DIST, { recursive: true, force: true });

  let declarations = 0;
  for (const realmId of REALM_IDS) {
    const sdk = REALMS[realmId].sdk;
    if (!sdk) continue;
    declarations += generateRealm({
      id: realmId,
      contract: path.join(ROOT, sdk.contract),
      host: path.join(PACKAGE_ROOT, sdk.host),
      registryMap: path.join(PACKAGE_ROOT, sdk.registryMap),
      index: path.join(PACKAGE_ROOT, sdk.index),
      indexExports: sdk.indexExports,
      packageSubpath: sdk.packageSubpath,
    });
  }

  for (const sdk of Object.values(TYPE_ONLY_SDKS)) {
    declarations += generateTypeOnly(sdk);
  }

  addDeclarationExtensions(DIST);

  generateClient();

  downgradeEnums();

  assertKeyvVersion();
  assertVersionConsistency();
  assertPackageExports();
  assertDeclarationTreesResolve();
  assertConsumable();

  return declarations;
}

/**
 * Emit the reachable declaration tree without `stripInternal`.
 *
 * `@internal` stays in the source as a marker for unstable host internals. It
 * is intentionally not stripped: deep imports are exposed by the package
 * wildcard, and removing a declaration while other declarations still import
 * it leaves the emitted tree inconsistent.
 */
function generateClient(): void {
  const outDir = path.join(DIST, "client");
  const options: ts.CompilerOptions = {
    ...readCompilerOptions(ROOT),
    declaration: true,
    emitDeclarationOnly: false,
    noEmit: false,
    outDir,
    rootDir: path.join(PACKAGE_ROOT, "runtime"),
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: false,
    types: [],
  };

  const program = ts.createProgram([path.join(PACKAGE_ROOT, "runtime/index.ts")], options);
  const blocking = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (blocking.length > 0) throw new Error(formatDiagnostics(blocking));

  const emitResult = program.emit();
  const emitErrors = emitResult.diagnostics.filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error
  );
  if (emitErrors.length > 0) throw new Error(formatDiagnostics(emitErrors));
}

function generateRealm(realm: RealmBuild): number {
  const entries = collectRegistryEntries({ root: ROOT, realm: realm.id });

  const compilerOptions: ts.CompilerOptions = {
    ...readCompilerOptions(ROOT),
    declaration: true,
    emitDeclarationOnly: true,
    noEmit: false,
    outDir: realm.host,
    rootDir: ROOT,
  };

  const rootNames = [
    path.join(ROOT, "forge.env.d.ts"),
    realm.contract,
    ...entries.map((entry) => entry.file),
  ];

  // Declaration emit can reject exported values whose inferred types mention
  // private symbols. Retry with in-memory annotations for exactly those
  // exports; the source files on disk are never modified.
  const overrides = new Map<string, string>();
  let emitted = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const program = createDeclarationProgram(rootNames, compilerOptions, overrides);
    const emitResult = program.emit();
    const blocking = emitResult.diagnostics.filter((diagnostic) => diagnostic.code !== 4023);
    if (blocking.length > 0) {
      throw new Error(formatDiagnostics(blocking));
    }

    const unnameable = emitResult.diagnostics.filter((diagnostic) => diagnostic.code === 4023);
    if (unnameable.length === 0) {
      emitted = true;
      break;
    }

    if (!annotateUnnameableExports(program, unnameable, overrides)) {
      throw new Error(formatDiagnostics(unnameable));
    }
  }
  if (!emitted) {
    throw new Error("Declaration emit still reports unnameable exported types after retries");
  }

  rewriteAliases(realm.host);
  inlineNativeModules(realm.host);
  writeIfChanged(realm.registryMap, renderRegistryMap(entries, realm));
  patchRegistryDeclaration(realm);
  writeIfChanged(realm.index, renderIndex(realm));
  assertDeclaredDependencies(realm.host);

  return countDeclarations(realm.host);
}

/** Emit one self-contained type-only entry point (no registry or runtime). */
function generateTypeOnly(sdk: TypeOnlySdkConfig): number {
  const host = path.join(PACKAGE_ROOT, sdk.host);
  const compilerOptions: ts.CompilerOptions = {
    ...readCompilerOptions(ROOT),
    declaration: true,
    emitDeclarationOnly: true,
    noEmit: false,
    outDir: host,
    rootDir: ROOT,
  };

  const program = ts.createProgram(
    [path.join(ROOT, "forge.env.d.ts"), path.join(ROOT, sdk.contract)],
    compilerOptions
  );
  const emitResult = program.emit();
  const blocking = emitResult.diagnostics.filter((diagnostic) => diagnostic.code !== 4023);
  if (blocking.length > 0) throw new Error(formatDiagnostics(blocking));
  const unnameable = emitResult.diagnostics.filter((diagnostic) => diagnostic.code === 4023);
  if (unnameable.length > 0) throw new Error(formatDiagnostics(unnameable));

  rewriteAliases(host, sdk.preserveGlobals ?? false);
  inlineNativeModules(host);
  writeIfChanged(path.join(PACKAGE_ROOT, sdk.index), renderTypeOnlyIndex(sdk));

  return countDeclarations(host);
}

function renderTypeOnlyIndex(sdk: TypeOnlySdkConfig): string {
  return [
    "// AUTO-GENERATED by packages/plugin-api/scripts/build.ts. Do not edit.",
    "// The plugin-facing type surface. Generated from the host; contains no",
    "// references back to the host repository.",
    "",
    ...sdk.indexExports,
    "",
  ].join("\n");
}

function createDeclarationProgram(
  rootNames: string[],
  options: ts.CompilerOptions,
  overrides: ReadonlyMap<string, string>
): ts.Program {
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const override = overrides.get(path.resolve(fileName));
    if (override !== undefined) {
      return ts.createSourceFile(fileName, override, languageVersion, true);
    }
    return getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };

  return ts.createProgram({ rootNames, options, host });
}

/**
 * Add in-memory type annotations to exported variables whose inferred types
 * reference names the declaration emitter cannot write.
 *
 * The unnameable names come from the TS4023 diagnostics themselves, so this is
 * not specific to any library. Type arguments containing those names are
 * dropped from the end, letting the target type's defaults apply.
 */
function annotateUnnameableExports(
  program: ts.Program,
  diagnostics: readonly ts.Diagnostic[],
  overrides: Map<string, string>
): boolean {
  const checker = program.getTypeChecker();
  const unnameableNames = new Set<string>();
  for (const diagnostic of diagnostics) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    for (const match of message.matchAll(/name '([^']+)'/g)) {
      unnameableNames.add(match[1]);
    }
  }
  if (unnameableNames.size === 0) return false;

  const edits = new Map<string, Map<number, string>>();
  for (const diagnostic of diagnostics) {
    if (!diagnostic.file || diagnostic.start === undefined) continue;
    const sourceFile = diagnostic.file;
    const declaration = findExportedVariableDeclaration(sourceFile, diagnostic.start);
    if (!declaration || declaration.type) continue;

    const symbol = checker.getSymbolAtLocation(declaration.name);
    if (!symbol) continue;
    const type = checker.getTypeOfSymbolAtLocation(symbol, declaration.name);
    const annotation = nameableTypeText(type, declaration, sourceFile, checker, unnameableNames);

    let fileEdits = edits.get(sourceFile.fileName);
    if (!fileEdits) {
      fileEdits = new Map();
      edits.set(sourceFile.fileName, fileEdits);
    }
    fileEdits.set(declaration.name.getEnd(), `: ${annotation}`);
  }
  if (edits.size === 0) return false;

  for (const [fileName, fileEdits] of edits) {
    const key = path.resolve(fileName);
    let text = overrides.get(key) ?? readFileSync(fileName, "utf8");
    const sorted = [...fileEdits.entries()].sort((left, right) => right[0] - left[0]);
    for (const [position, insertion] of sorted) {
      text = `${text.slice(0, position)}${insertion}${text.slice(position)}`;
    }
    overrides.set(key, text);
  }
  return true;
}

function findExportedVariableDeclaration(
  sourceFile: ts.SourceFile,
  position: number
): ts.VariableDeclaration | undefined {
  let result: ts.VariableDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (result) return;
    if (ts.isVariableDeclaration(node) && node.name.getStart(sourceFile) === position) {
      result = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
}

function nameableTypeText(
  type: ts.Type,
  declaration: ts.VariableDeclaration,
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  unnameableNames: ReadonlySet<string>
): string {
  const node = checker.typeToTypeNode(
    type,
    declaration,
    ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.UseFullyQualifiedType
  );
  if (!node) return "unknown";

  const printer = ts.createPrinter();
  const print = (current: ts.Node): string =>
    printer.printNode(ts.EmitHint.Unspecified, current, sourceFile);
  const containsUnnameable = (text: string): boolean =>
    [...unnameableNames].some((name) => text.includes(name));

  if (ts.isTypeReferenceNode(node) && node.typeArguments) {
    const kept: ts.TypeNode[] = [];
    for (const argument of node.typeArguments) {
      if (containsUnnameable(print(argument))) break;
      kept.push(argument);
    }
    const filtered = ts.factory.updateTypeReferenceNode(
      node,
      node.typeName,
      kept.length > 0 ? ts.factory.createNodeArray(kept) : undefined
    );
    const text = print(filtered);
    if (!containsUnnameable(text)) return text;
  }

  const text = print(node);
  return containsUnnameable(text) ? "unknown" : text;
}

function renderRegistryMap(entries: RegistryEntry[], realm: RealmBuild): string {
  const hostRelative = path
    .relative(path.dirname(realm.registryMap), realm.host)
    .split(path.sep)
    .join("/");
  const lines: string[] = [];
  lines.push("// AUTO-GENERATED by packages/plugin-api/scripts/build.ts. Do not edit.");
  lines.push("export declare const load: {");
  for (const entry of entries) {
    const relative = path
      .relative(ROOT, entry.file)
      .split(path.sep)
      .join("/")
      .replace(IMPORT_EXTENSIONS, "");
    lines.push(
      `  readonly ${JSON.stringify(entry.key)}: () => Promise<typeof import("./${hostRelative}/${relative}")>;`
    );
  }
  lines.push("};");
  lines.push("");
  lines.push("export type RegistryLoad = typeof load;");
  lines.push("");
  return lines.join("\n");
}

/**
 * Bind the emitted contract's `RegistryLoad` to the generated precise map.
 *
 * The host source declares a deliberately loose alias (`Record<…>`) so the host
 * can type-check without generation. Plugin authors get the precise map here.
 */
function patchRegistryDeclaration(realm: RealmBuild): void {
  const file = path.join(realm.host, "src", "shared", "plugin", "registry.d.ts");
  const source = readFileSync(file, "utf8");
  const relative = path
    .relative(path.dirname(file), realm.registryMap)
    .split(path.sep)
    .join("/")
    .replace(/\.d\.ts$/, "");
  const patched = source.replace(
    /export type RegistryLoad = [^;]+;/,
    `import type { RegistryLoad } from "${relative}";\nexport type { RegistryLoad };`
  );
  if (patched === source) {
    throw new Error(`Failed to bind the generated RegistryLoad in ${path.relative(ROOT, file)}`);
  }
  writeFileSync(file, patched);
}

function renderIndex(realm: RealmBuild): string {
  return [
    "// AUTO-GENERATED by packages/plugin-api/scripts/build.ts. Do not edit.",
    "// The plugin-facing type surface. Generated from the host; contains no",
    "// references back to the host repository.",
    "",
    ...realm.indexExports,
    "",
  ].join("\n");
}

/**
 * Whether the emitted tree declares the module at `targetRelative`.
 *
 * TypeScript resolves a module from either `<path>.d.ts` or `<path>/index.d.ts`,
 * so both have to count. A host module that is a single file and one that is a
 * directory are equally valid aliases; only the emitted shape differs.
 */
function declaresModule(hostDir: string, targetRelative: string): boolean {
  return (
    existsSync(path.join(hostDir, `${targetRelative}.d.ts`)) ||
    existsSync(path.join(hostDir, targetRelative, "index.d.ts"))
  );
}

function rewriteAliases(hostDir: string, preserveGlobals = false): void {
  const aliases = readAliases(ROOT);
  const aliasKeys = aliases.map(({ alias }) => alias).sort((a, b) => b.length - a.length);
  const aliasPattern = aliasKeys.map(escapeRegExp).join("|");
  // The lookahead keeps bare `@scope/pkg` specifiers (e.g. `@keyv/sqlite`) from
  // being mistaken for the `@` path alias.
  const fromPattern = new RegExp(`(\\bfrom\\s*)(["'])(${aliasPattern})(?=/|\\2)([^"']*)\\2`, "g");
  const dynamicImportPattern = new RegExp(
    `(\\bimport\\s*\\(\\s*)(["'])(${aliasPattern})(?=/|\\2)([^"']*)\\2`,
    "g"
  );

  for (const file of walk(hostDir)) {
    if (!file.endsWith(".d.ts")) continue;

    const source = readFileSync(file, "utf8");
    const withoutGlobals = preserveGlobals ? source : stripDeclareGlobal(source);
    const relativeFile = path.relative(hostDir, file);

    const rewrite = (match: string, prefix: string, quote: string, alias: string, rest: string) => {
      const entry = aliases.find((candidate) => candidate.alias === alias);
      if (!entry) return match;
      const target = path.join(entry.target, rest.replace(/\.(?:js|ts)$/, ""));
      const targetRelative = path.relative(ROOT, target);
      // A module can be emitted either as `<name>.d.ts` or as a directory with
      // an `index.d.ts`, and TypeScript resolves both. Checking only the file
      // form would reject every alias that names a directory module — which is
      // what `@main/window` became when `window.ts` was split into a directory.
      if (!declaresModule(hostDir, targetRelative)) {
        throw new Error(
          `Cannot rewrite ${alias}${rest} in ${relativeFile}: missing emitted declaration ` +
            `${targetRelative}.d.ts (or ${targetRelative}/index.d.ts)`
        );
      }
      const relative = path
        .relative(path.dirname(relativeFile), targetRelative)
        .split(path.sep)
        .join("/");
      const specifier = relative.startsWith(".") ? relative : `./${relative}`;
      return `${prefix}${quote}${specifier}${quote}`;
    };

    const rewritten = withoutGlobals
      .replace(fromPattern, rewrite)
      .replace(dynamicImportPattern, rewrite);

    if (rewritten !== source) writeFileSync(file, rewritten);
  }
}

/**
 * Remove `declare global { ... }` augmentations from emitted declarations.
 *
 * Leaking the host's globals (e.g. `LOGGER`) into a plugin project would collide
 * with the host's own declaration when both are in the same program.
 */
function stripDeclareGlobal(source: string): string {
  let result = source;
  const marker = "declare global";
  let index = result.indexOf(marker);
  while (index !== -1) {
    const braceStart = result.indexOf("{", index);
    if (braceStart === -1) break;
    let depth = 0;
    let end = braceStart;
    for (; end < result.length; end++) {
      const character = result[end];
      if (character === "{") depth++;
      else if (character === "}") {
        depth--;
        if (depth === 0) {
          end++;
          break;
        }
      }
    }
    result = result.slice(0, index) + result.slice(end);
    index = result.indexOf(marker);
  }
  return result;
}

function countDeclarations(directory: string): number {
  let count = 0;
  for (const file of walk(directory)) {
    if (file.endsWith(".d.ts")) count++;
  }
  return count;
}

/**
 * Copy `@open-orpheus/*` declarations into the SDK and rewrite the host tree's
 * imports to relative paths.
 *
 * Those workspace modules are not published, so the SDK cannot depend on them.
 * Their `index.d.ts` files are self-contained (napi-generated), which makes them
 * safe to vendor into `dist/host/_native`.
 */
function inlineNativeModules(hostDir: string): void {
  const compilerOptions = readCompilerOptions(ROOT);
  const nativeDir = path.join(hostDir, "_native");
  const copied = new Map<string, string>();
  const queue: string[] = [];

  const ensureCopied = (specifier: string, containingFile: string): void => {
    if (copied.has(specifier)) return;
    const resolved = ts.resolveModuleName(
      specifier,
      containingFile,
      compilerOptions,
      ts.sys
    ).resolvedModule;
    if (!resolved || !resolved.resolvedFileName.endsWith(".d.ts")) {
      throw new Error(`Cannot resolve the declaration file for ${specifier}`);
    }
    const target = path.join(nativeDir, `${sanitizeSpecifier(specifier)}.d.ts`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(resolved.resolvedFileName));
    copied.set(specifier, target);
    queue.push(target);
  };

  for (const file of walk(hostDir)) {
    if (!file.endsWith(".d.ts")) continue;
    if (path.relative(hostDir, file).startsWith("_native")) continue;
    for (const specifier of nativeSpecifiers(readFileSync(file, "utf8"))) {
      ensureCopied(specifier, file);
    }
  }

  while (queue.length > 0) {
    const file = queue.pop()!;
    for (const specifier of nativeSpecifiers(readFileSync(file, "utf8"))) {
      ensureCopied(specifier, file);
    }
  }

  if (copied.size === 0) return;

  for (const file of walk(hostDir)) {
    if (!file.endsWith(".d.ts")) continue;
    const source = readFileSync(file, "utf8");
    const rewritten = source.replace(
      IMPORT_SPECIFIER_PATTERN,
      (match, prefix, quote, specifier) => {
        const target = copied.get(specifier);
        if (!target) return match;
        const relative = path
          .relative(path.dirname(file), target)
          .split(path.sep)
          .join("/")
          .replace(/\.d\.ts$/, "");
        const spec = relative.startsWith(".") ? relative : `./${relative}`;
        return `${prefix}${quote}${spec}${quote}`;
      }
    );
    if (rewritten !== source) writeFileSync(file, rewritten);
  }
}

function nativeSpecifiers(source: string): string[] {
  return importSpecifiers(source).filter((specifier) => specifier.startsWith("@open-orpheus/"));
}

function sanitizeSpecifier(specifier: string): string {
  return specifier.replace(/^@/, "").replaceAll("/", "__");
}

const IMPORT_SPECIFIER_PATTERN = /(\bfrom\s*|\bimport\s*\(\s*)(["'])([^"']+)\2/g;

/** Bare package specifiers used by a declaration file. */
function importSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
    specifiers.add(match[3]);
  }
  return [...specifiers];
}

/** External (non-relative, non-built-in) package specifiers. */
function externalSpecifiers(source: string): string[] {
  return importSpecifiers(source).filter(
    (specifier) =>
      !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")
  );
}

/**
 * Fail the build if the emitted declarations reference a package the SDK does
 * not declare.
 *
 * Without this, a host module that starts using a new dependency would silently
 * make the published SDK unresolvable for plugin authors.
 */
function assertDeclaredDependencies(hostDir: string): void {
  const packageJson = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const declared = new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.peerDependencies ?? {}),
  ]);

  const missing = new Map<string, Set<string>>();
  for (const file of walk(hostDir)) {
    if (!file.endsWith(".d.ts")) continue;
    const source = readFileSync(file, "utf8");
    for (const specifier of externalSpecifiers(source)) {
      if (declared.has(specifier)) continue;
      let files = missing.get(specifier);
      if (!files) missing.set(specifier, (files = new Set()));
      files.add(path.relative(PACKAGE_ROOT, file));
    }
  }

  if (missing.size > 0) {
    const lines = [...missing.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([specifier, files]) => `  ${specifier} (${[...files].sort().join(", ")})`);
    throw new Error(
      "The generated SDK references packages that are not declared in " +
        `packages/plugin-api/package.json:\n${lines.join("\n")}`
    );
  }

  // Declaring the runtime package is not enough when its types live in a
  // separate @types package: an external consumer will not install that
  // package unless it is also a dependency here.
  const compilerOptions = readCompilerOptions(ROOT);
  const missingTypes = new Map<string, Set<string>>();
  for (const file of walk(hostDir)) {
    if (!file.endsWith(".d.ts")) continue;
    const source = readFileSync(file, "utf8");
    for (const specifier of externalSpecifiers(source)) {
      if (!declared.has(specifier) || specifier.startsWith("@types/")) continue;
      if (packageHasTypes(specifier, compilerOptions)) continue;
      const typePackage = typesPackageName(specifier);
      if (declared.has(typePackage)) continue;
      let files = missingTypes.get(typePackage);
      if (!files) missingTypes.set(typePackage, (files = new Set()));
      files.add(path.relative(PACKAGE_ROOT, file));
    }
  }

  if (missingTypes.size === 0) return;

  const typeLines = [...missingTypes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([specifier, files]) => `  ${specifier} (${[...files].sort().join(", ")})`);
  throw new Error(
    "The generated SDK references packages whose types live in undeclared @types packages; " +
      `add them to packages/plugin-api/package.json:\n${typeLines.join("\n")}`
  );
}

function packageHasTypes(specifier: string, options: ts.CompilerOptions): boolean {
  let manifest: { types?: unknown; typings?: unknown; exports?: unknown };
  try {
    manifest = JSON.parse(
      readFileSync(path.join(ROOT, "node_modules", specifier, "package.json"), "utf8")
    ) as typeof manifest;
  } catch {
    // If the package is not installed, the runtime declaration check above is
    // the better place to fail.
    return true;
  }

  if (typeof manifest.types === "string" || typeof manifest.typings === "string") {
    return true;
  }
  if (exportsHaveTypes(manifest.exports)) return true;
  return shipsOwnDeclarations(specifier, options);
}

/**
 * Detect packages that ship declarations without advertising them.
 *
 * `cookie` v2 is the motivating case: its manifest exposes
 * `"exports": "./dist/index.js"` with no `types` entry, but TypeScript resolves
 * the sibling `dist/index.d.ts`. Resolving the specifier the same way the
 * emitted declarations will be consumed is the only reliable check. The
 * resolved file must live inside the package itself, because a fallback hit in
 * `@types/` still means the SDK would need that package declared.
 */
function shipsOwnDeclarations(specifier: string, options: ts.CompilerOptions): boolean {
  const resolved = ts.resolveModuleName(
    specifier,
    path.join(ROOT, "__plugin-api_dependency_probe__.ts"),
    options,
    ts.sys
  ).resolvedModule;
  if (!resolved || !resolved.resolvedFileName.endsWith(".d.ts")) return false;

  try {
    const packageDir = realpathSync(path.join(ROOT, "node_modules", specifier));
    const relative = path.relative(packageDir, realpathSync(resolved.resolvedFileName));
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

function exportsHaveTypes(value: unknown): boolean {
  if (typeof value === "string") return false;
  if (Array.isArray(value)) return value.some(exportsHaveTypes);
  if (value === null || typeof value !== "object") return false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "types" && typeof child === "string") return true;
    if (exportsHaveTypes(child)) return true;
  }
  return false;
}

function typesPackageName(specifier: string): string {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.slice(1).split("/");
    return `@types/${scope}__${name}`;
  }
  return `@types/${specifier.split("/")[0]}`;
}

/**
 * Keep the SDK's `keyv` pin in lockstep with the workspace catalog.
 *
 * `keyv` is a runtime class that crosses the plugin/host boundary (the settings
 * store), so a published SDK must pin the exact version the host uses rather
 * than the workspace-only `catalog:` protocol.
 */
function assertKeyvVersion(): void {
  const packageJson = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const pinned = packageJson.dependencies?.keyv;
  if (typeof pinned !== "string" || !/^\d+\.\d+\.\d+$/.test(pinned)) {
    throw new Error(
      'packages/plugin-api/package.json must pin an exact keyv version (e.g. "keyv": "6.1.0")'
    );
  }

  const catalog = readCatalogVersion("keyv");
  if (catalog === null) {
    throw new Error("Could not read keyv from the pnpm workspace catalog");
  }
  if (pinned !== catalog) {
    throw new Error(
      `packages/plugin-api/package.json pins keyv ${pinned}, but the workspace catalog uses ` +
        `${catalog}; update the pin`
    );
  }
}

/** Read an entry from the `catalog:` block of `pnpm-workspace.yaml`. */
function readCatalogVersion(name: string): string | null {
  // Git may check this file out with CRLF on Windows; normalize before parsing.
  const source = readFileSync(path.join(ROOT, "pnpm-workspace.yaml"), "utf8").replace(
    /\r\n?/g,
    "\n"
  );
  const block = source.match(/^catalog:[ \t]*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1];
  if (!block) return null;

  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (!trimmed.startsWith(`${name}:`)) continue;
    return trimmed
      .slice(name.length + 1)
      .trim()
      .replace(/^['"]|['"]$/g, "");
  }
  return null;
}

/**
 * Add `.js` to relative declaration references.
 *
 * The package is ESM. NodeNext consumers require explicit extensions on
 * relative imports, while the host's compiler options permit extensionless
 * imports during declaration emit.
 */
function addDeclarationExtensions(root: string): void {
  for (const file of walk(root)) {
    if (!file.endsWith(".d.ts")) continue;
    const source = readFileSync(file, "utf8");
    const rewritten = source.replace(
      /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(["'])(\.[^"']+)\2/g,
      (match, prefix: string, quote: string, specifier: string) => {
        if (/\.(?:js|mjs|cjs|json|node)$/.test(specifier)) return match;

        const target = path.resolve(path.dirname(file), specifier);
        if (existsSync(`${target}.d.ts`)) {
          return `${prefix}${quote}${specifier}.js${quote}`;
        }
        if (existsSync(path.join(target, "index.d.ts"))) {
          return `${prefix}${quote}${specifier}/index.js${quote}`;
        }
        return match;
      }
    );
    if (rewritten !== source) writeFileSync(file, rewritten);
  }
}

interface EnumMemberInfo {
  name: string;
  value: string | number;
  /** Leading JSDoc/comments for the member, if any. */
  docs: string;
}

interface EnumInfo {
  members: EnumMemberInfo[];
  isConst: boolean;
  isExported: boolean;
}

/**
 * Rewrite enums as literal unions.
 *
 * A normal enum keeps a `const` declaration describing the host's runtime
 * object, so values loaded from the registry retain their literal types:
 *
 *   export declare const E: { readonly A: "a" };
 *   export type E = "a";
 *
 * A `const enum` has no runtime object, so it becomes a union only.
 *
 * Host signatures that mention the enum name automatically switch to the union;
 * enum member references in type positions are rewritten to their literal.
 */
function downgradeEnums(): void {
  const files = [...walk(DIST)].filter((file) => file.endsWith(".d.ts"));
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    noEmit: true,
    types: ["node"],
  });
  const checker = program.getTypeChecker();
  const distRoot = `${path.resolve(DIST)}${path.sep}`;
  const sources = program
    .getSourceFiles()
    .filter((source) => path.resolve(source.fileName).startsWith(distRoot));
  const enums = new Map<ts.Symbol, EnumInfo>();

  for (const source of sources) {
    for (const statement of source.statements) {
      if (!ts.isEnumDeclaration(statement)) continue;
      if (!ts.isSourceFile(statement.parent)) {
        throw new Error(
          `Cannot downgrade a nested enum in ${path.relative(ROOT, source.fileName)}`
        );
      }
      const symbol = checker.getSymbolAtLocation(statement.name);
      if (!symbol) {
        throw new Error(
          `Cannot resolve enum ${statement.name.text} in ${path.relative(ROOT, source.fileName)}`
        );
      }

      let next = 0;
      const members: EnumMemberInfo[] = [];
      for (const member of statement.members) {
        const name =
          ts.isIdentifier(member.name) ||
          ts.isStringLiteral(member.name) ||
          ts.isNumericLiteral(member.name)
            ? member.name.text
            : member.name.getText(source);
        let value = checker.getConstantValue(member);
        if (value === undefined) {
          if (member.initializer) {
            throw new Error(
              `Enum member ${statement.name.text}.${name} in ` +
                `${path.relative(ROOT, source.fileName)} is not a constant`
            );
          }
          value = next;
        }
        if (typeof value === "number" && !Number.isFinite(value)) {
          throw new Error(
            `Enum member ${statement.name.text}.${name} in ` +
              `${path.relative(ROOT, source.fileName)} has a non-finite value`
          );
        }
        members.push({
          name,
          value,
          docs: source.text.slice(member.getStart(source, true), member.getStart(source)),
        });
        next = typeof value === "number" ? value + 1 : Number.NaN;
      }

      enums.set(symbol, {
        members,
        isConst: (statement.modifiers ?? []).some(
          (modifier) => modifier.kind === ts.SyntaxKind.ConstKeyword
        ),
        isExported: (statement.modifiers ?? []).some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
        ),
      });
    }
  }

  for (const source of sources) {
    const text = source.text;
    const edits: Array<{ start: number; end: number; text: string }> = [];

    for (const statement of source.statements) {
      if (!ts.isEnumDeclaration(statement)) continue;
      const symbol = checker.getSymbolAtLocation(statement.name);
      const info = symbol ? enums.get(symbol) : undefined;
      if (!info) continue;

      const start = statement.getStart(source, true);
      const leading = text.slice(start, statement.getStart(source));
      const name = statement.name.text;
      const prefix = info.isExported ? "export " : "";
      const union =
        info.members.length > 0
          ? info.members.map((member) => literal(member.value)).join(" | ")
          : "never";
      const replacement = info.isConst
        ? `${leading}${prefix}type ${name} = ${union};`
        : `${leading}${prefix}declare const ${name}: ${renderConstObject(info.members)};\n` +
          `${leading}${prefix}type ${name} = ${union};` +
          renderEnumNamespace(name, info, prefix);
      edits.push({ start, end: statement.getEnd(), text: replacement });
    }

    const visit = (node: ts.Node): void => {
      if (ts.isTypeReferenceNode(node) && ts.isQualifiedName(node.typeName)) {
        const value = enumMemberValue(node.typeName, checker, enums);
        if (value !== undefined) {
          edits.push({ start: node.getStart(source), end: node.getEnd(), text: literal(value) });
          return;
        }
      }
      if (ts.isTypeQueryNode(node) && ts.isQualifiedName(node.exprName)) {
        const value = enumMemberValue(node.exprName, checker, enums);
        if (value !== undefined) {
          edits.push({ start: node.getStart(source), end: node.getEnd(), text: literal(value) });
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    edits.sort((left, right) => right.start - left.start);
    for (let index = 1; index < edits.length; index++) {
      if (edits[index].end > edits[index - 1].start) {
        throw new Error(`Overlapping enum edits in ${path.relative(ROOT, source.fileName)}`);
      }
    }

    let output = text;
    for (const edit of edits) {
      output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
    }
    if (output !== text) writeFileSync(source.fileName, output);
  }
}

function enumMemberValue(
  name: ts.QualifiedName,
  checker: ts.TypeChecker,
  enums: ReadonlyMap<ts.Symbol, EnumInfo>
): string | number | undefined {
  let symbol = checker.getSymbolAtLocation(name.left);
  if (!symbol) return undefined;
  if (symbol.flags & ts.SymbolFlags.Alias) {
    try {
      symbol = checker.getAliasedSymbol(symbol);
    } catch {
      return undefined;
    }
  }
  return enums.get(symbol)?.members.find((member) => member.name === name.right.text)?.value;
}

function literal(value: string | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function renderConstObject(members: EnumMemberInfo[]): string {
  if (members.length === 0) return "{}";
  const properties = members.map((member) => {
    const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(member.name)
      ? member.name
      : JSON.stringify(member.name);
    const docs = member.docs.trim();
    const comment = docs.length > 0 ? `${indent(docs, 4)}\n` : "";
    return `${comment}    readonly ${key}: ${literal(member.value)};`;
  });
  // Numeric enums expose a reverse mapping at runtime. Keep it addressable so
  // `Enum[value]` keeps the type it had before the enum was downgraded.
  const reverse = members.some((member) => typeof member.value === "number")
    ? "\n    readonly [x: number]: string;"
    : "";
  return `{\n${properties.join("\n")}${reverse}\n}`;
}

function renderEnumNamespace(name: string, info: EnumInfo, prefix: string): string {
  const members = info.members.filter((member) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(member.name));
  if (members.length === 0) return "";
  const lines = members.map((member) => {
    const docs = member.docs.trim();
    const comment = docs.length > 0 ? `${indent(docs, 4)}\n` : "";
    return `${comment}    type ${member.name} = ${literal(member.value)};`;
  });
  return `\n${prefix}declare namespace ${name} {\n${lines.join("\n")}\n}`;
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.trim().length > 0 ? pad + line : line))
    .join("\n");
}

/**
 * Type-check every emitted declaration, not just the reachable entry graph.
 *
 * `@internal` declarations are published, so the whole tree must be
 * self-consistent. Diagnostics inside third-party declarations are ignored:
 * they are not ours and can vary with the consumer's TypeScript version.
 */
function assertDeclarationTreesResolve(): void {
  const rootNames = [...walk(DIST)].filter((file) => file.endsWith(".d.ts"));
  const program = ts.createProgram(rootNames, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: false,
    noEmit: true,
    types: ["node"],
  });
  const distRoot = `${path.resolve(DIST)}${path.sep}`;
  const diagnostics = ts.getPreEmitDiagnostics(program).filter((diagnostic) => {
    if (!diagnostic.file) return true;
    return path.resolve(diagnostic.file.fileName).startsWith(distRoot);
  });
  if (diagnostics.length > 0) {
    throw new Error(
      "Generated declarations do not type-check as a tree:\n" + formatDiagnostics(diagnostics)
    );
  }
}

/** Fail the build if a realm's SDK entry is not exposed by package.json. */
function assertPackageExports(): void {
  const packageJson = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    exports?: Record<string, { types?: string }>;
  };
  for (const realmId of REALM_IDS) {
    const sdk = REALMS[realmId].sdk;
    if (!sdk) continue;
    assertSdkExport(packageJson, sdk, `realm "${realmId}"`);
  }

  for (const [name, sdk] of Object.entries(TYPE_ONLY_SDKS)) {
    assertSdkExport(packageJson, sdk, `type-only entry "${name}"`);
  }

  const wildcard = packageJson.exports?.["./*"];
  if (!wildcard || wildcard.types !== "./dist/*") {
    throw new Error('package.json exports["./*"].types must be "./dist/*"');
  }
}

function assertSdkExport(
  packageJson: { exports?: Record<string, { types?: string }> },
  sdk: { index: string; packageSubpath: string },
  label: string
): void {
  const entry = packageJson.exports?.[sdk.packageSubpath];
  const expected = `./${sdk.index}`;
  if (!entry || entry.types !== expected) {
    throw new Error(
      `package.json exports["${sdk.packageSubpath}"].types must be "${expected}" for ${label}`
    );
  }
}

/**
 * Type-check the packed SDK from outside the repository.
 *
 * A check compiled inside this repo can see hoisted @types packages that an
 * external consumer never installs. Copy the package to a temp directory and
 * link only its declared dependencies, then compile a consumer there.
 */
function assertConsumable(): void {
  const root = mkdtempSync(path.join(tmpdir(), "open-orpheus-plugin-api-"));
  try {
    const packageDir = path.join(root, "node_modules", "@open-orpheus", "plugin-api");
    mkdirSync(packageDir, { recursive: true });
    cpSync(DIST, path.join(packageDir, "dist"), { recursive: true });
    copyFileSync(path.join(PACKAGE_ROOT, "package.json"), path.join(packageDir, "package.json"));

    const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    for (const name of [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]) {
      const target = path.join(ROOT, "node_modules", name);
      const destination = path.join(root, "node_modules", name);
      mkdirSync(path.dirname(destination), { recursive: true });
      symlinkSync(target, destination, process.platform === "win32" ? "junction" : "dir");
    }

    writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    const consumerPath = path.join(root, "consumer.ts");
    writeFileSync(
      consumerPath,
      [
        'import type * as main from "@open-orpheus/plugin-api";',
        'import type * as preload from "@open-orpheus/plugin-api/preload";',
        'import type * as pluginManager from "@open-orpheus/plugin-api/plugin-manager";',
        'import type * as configuration from "@open-orpheus/plugin-api/configuration";',
        'import type { ReactHookApi } from "@open-orpheus/plugin-api/renderer";',
        'import * as client from "@open-orpheus/plugin-api/client";',
        'import type { LoadedModule, RegistryLoad } from "@open-orpheus/plugin-api";',
        'import type { PlaybackMode } from "@open-orpheus/plugin-api/host/src/shared/types/playback-mode.js";',
        'import type { PlaybackStatus } from "@open-orpheus/plugin-api/host/src/main/playback/types.js";',
        'import type { AegisEncryptState } from "@open-orpheus/plugin-api/host/src/main/xeapi.js";',
        'import type { RealmLifecycle } from "@open-orpheus/plugin-api/host/src/shared/plugin/lifecycle.js";',
        'import { LifecycleState, state } from "@open-orpheus/plugin-api/host/src/main/lifecycle.js";',
        'import type PlaybackController from "@open-orpheus/plugin-api/host/src/main/playback/PlaybackController.js";',
        'import type { AudioPlayerState } from "@open-orpheus/plugin-api/preload/host/src/preload/Player.js";',
        'import type { PluginManagerState } from "@open-orpheus/plugin-api/plugin-manager/host/src/shared/contracts/plugin-manager-api.js";',
        "export type Main = typeof main;",
        "export type Preload = typeof preload;",
        "export type PluginManager = typeof pluginManager;",
        "export type Configuration = typeof configuration;",
        "export type RendererApi = ReactHookApi;",
        'export type GlobalRendererApi = Window["OpenOrpheus"]["ReactHook"];',
        "export type RendererApiMatchesGlobal = Assert<RendererApi extends GlobalRendererApi ? true : false>;",
        "export type GlobalRendererApiMatches = Assert<GlobalRendererApi extends RendererApi ? true : false>;",
        "export type Client = typeof client;",
        "export type MainPluginModule = main.PluginModule;",
        "export type PreloadPluginModule = preload.PluginModule;",
        "export type PluginManagerPluginModule = pluginManager.PluginModule;",
        'export type Logger = LoadedModule<"@main/logger">;',
        'export type LoggerViaLoad = Awaited<ReturnType<RegistryLoad["@main/logger"]>>;',
        "type Assert<T extends true> = T;",
        "export type LoggerMatches = Assert<Logger extends LoggerViaLoad ? true : false>;",
        "export type DirectPlaybackMode = PlaybackMode;",
        "export type DirectLifecycle = RealmLifecycle<unknown>;",
        "export type DirectPlaybackController = PlaybackController;",
        "export type DirectAudioPlayerState = AudioPlayerState;",
        "export type DirectPluginManagerState = PluginManagerState;",
        "export const lifecycleStateName: string = LifecycleState[state];",
        'export const playbackLiteral: PlaybackStatus = "playing";',
        "export const constEnumLiteral: AegisEncryptState = 0;",
        "// @ts-expect-error invalid enum literal",
        'export const invalidPlaybackLiteral: PlaybackStatus = "invalid";',
        "// @ts-expect-error invalid const enum value",
        "export const invalidConstEnumLiteral: AegisEncryptState = 9;",
        'export type PlaybackStatusIsUnion = Assert<PlaybackStatus extends "playing" | "paused" | "stopped" ? true : false>;',
        "export type PlaybackMemberType = PlaybackStatus.Playing;",
        'export type PlaybackMemberTypeIsLiteral = Assert<PlaybackMemberType extends "playing" ? true : false>;',
        'type PlaybackMember = typeof import("@open-orpheus/plugin-api/host/src/main/playback/types.js").PlaybackStatus.Playing;',
        'export type PlaybackMemberIsLiteral = Assert<PlaybackMember extends "playing" ? true : false>;',
        'type PlaybackValues = LoadedModule<"@main/playback/types">["PlaybackStatus"];',
        'export type PlaybackHasValues = Assert<"Playing" extends keyof PlaybackValues ? true : false>;',
        'export type PlaybackValueIsLiteral = Assert<PlaybackValues["Playing"] extends "playing" ? true : false>;',
        "",
      ].join("\n")
    );

    const checks: Array<{ name: string; options: ts.CompilerOptions }> = [
      {
        name: "Bundler",
        options: {
          module: ts.ModuleKind.Preserve,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
        },
      },
      {
        name: "NodeNext",
        options: {
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
        },
      },
    ];

    const clientModule = path.join(packageDir, "dist", "client", "index.js");
    if (!existsSync(clientModule)) {
      throw new Error("Packed plugin API is missing the ./client runtime entry");
    }
    try {
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            "const m = await import(process.argv[1]);",
            'if (typeof m.connect !== "function" || typeof m.createClient !== "function" || typeof m.BridgeRequestError !== "function") {',
            '  console.error("missing client exports", Object.keys(m));',
            "  process.exit(3);",
            "}",
          ].join("\n"),
          pathToFileURL(clientModule).href,
        ],
        { stdio: "pipe" }
      );
    } catch (error) {
      throw new Error(
        "Packed plugin API ./client entry cannot be loaded outside the repository:\n" +
          (error instanceof Error ? error.message : String(error))
      );
    }

    // Only the copied package and the consumer file are ours to fix. A
    // dependency's own declarations are not, and their diagnostics vary with
    // the consumer's TypeScript version: `keyv` 6.1.0, for example, overrides
    // `Hookified.stats` with an unrelated `KeyvStats` shape, which no released
    // `hookified` accepts. Same policy as assertDeclarationTreesResolve().
    const ownedRoot = `${path.resolve(root)}${path.sep}`;
    for (const check of checks) {
      const program = ts.createProgram([consumerPath], {
        ...check.options,
        target: ts.ScriptTarget.ESNext,
        noEmit: true,
        skipLibCheck: false,
        strict: true,
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        types: ["node"],
      });
      const diagnostics = ts.getPreEmitDiagnostics(program).filter((diagnostic) => {
        if (!diagnostic.file) return true;
        return path.resolve(diagnostic.file.fileName).startsWith(ownedRoot);
      });
      if (diagnostics.length > 0) {
        throw new Error(
          `Packed plugin API is not consumable outside the repository (${check.name}):\n` +
            formatDiagnostics(diagnostics)
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Keep the SDK version in lockstep with the application version.
 *
 * The SDK is released alongside the host; a mismatch would make it unclear
 * which host a plugin was type-checked against.
 */
function assertVersionConsistency(): void {
  const rootVersion = readPackageVersion(ROOT);
  const apiVersion = readPackageVersion(PACKAGE_ROOT);
  if (rootVersion !== apiVersion) {
    throw new Error(
      `packages/plugin-api/package.json version ${apiVersion} does not match the root ` +
        `project version ${rootVersion}; bump it with the host`
    );
  }
}

function readPackageVersion(directory: string): string {
  const manifestPath = path.join(directory, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    version?: unknown;
  };
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error(`Missing version in ${manifestPath}`);
  }
  return manifest.version;
}

function* walk(directory: string): Generator<string> {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walk(entryPath);
    } else if (entry.isFile()) {
      yield entryPath;
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): string {
  return ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => ROOT,
    getNewLine: () => "\n",
  });
}

function writeIfChanged(file: string, content: string): void {
  try {
    if (readFileSync(file, "utf8") === content) return;
  } catch {
    // The file does not exist yet; write it below.
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const declarations = generateApi();
  console.log(`Built @open-orpheus/plugin-api: ${declarations} declaration files + client runtime`);
}
