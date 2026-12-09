// Generate the install scaffolding into a target directory.
// Usage: node packaging/scripts/build-scaffold.ts <out-dir> --name <name> [options]
import { resolve } from "node:path";

import { createInstallScaffold } from "../payload/scaffold.ts";
import { flagValue, hasFlag, requireFlag } from "../../tools/shared/cli.ts";

const argv = process.argv.slice(2);
const outDir = resolve(argv[0] ?? ".");
const name = requireFlag(argv, "--name");

await createInstallScaffold({
  outDir,
  name,
  desktopName: flagValue(argv, "--desktop-name"),
  iconAppName: flagValue(argv, "--icon-app-name"),
  appPath: flagValue(argv, "--app-path"),
  iconsPath: flagValue(argv, "--icons-path"),
  desktopPath: flagValue(argv, "--desktop-path"),
  symlinkPath: flagValue(argv, "--symlink-path"),
  withZypakWrapper: hasFlag(argv, "--with-zypak-wrapper"),
});

console.log(`Install scaffolding written to ${outDir}`);
