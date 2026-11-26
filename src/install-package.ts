/** The package side of `mcr install-server`: staging a spec into the service tree, the npm
 * install, entry resolution and sealing. Every entry point is root-only and asserts it itself;
 * install-server.ts is one caller, and install.ts re-exports it for the seam. */

"use strict";

import * as fs from "node:fs";
import * as path from "node:path";

import { die, say, type StdioSpec } from "./core";
import {
  SERVERS_DIR,
  serviceNodePath,
  serviceTmpDir,
} from "./paths";
import {
  accessProblem,
  npmInstallAsRouteruser,
  requireRoot,
  runAsRouteruser,
  sudo,
} from "./process";
import {
  derivePackageName,
  localSpecKind,
  readLocalPackageName,
  type LocalSpecKind,
} from "./config";
import { resolvePath, sealServiceDir, stageAsService } from "./files";
import { registerStdio } from "./install-register";

// The `_priv` boundary, checked by every root-only entry point.
function assertRoot(): void {
  requireRoot("install-server");
}

// npm identifies a tarball by its extension, so the staged copy keeps one.
export function localSpecStageName(
  name: string,
  kind: LocalSpecKind | null,
): string {
  return `${name}-spec${kind === "tarball" ? ".tgz" : ""}`;
}

// One npm or local package to install; the kind travels with the request, so no boolean can drift
// from the choosing flag.
type PackageRequest = {
  name: string;
  description: string;
  spec: string;
  entry: string | undefined;
  envs: string[];
  kind: "npm" | "local";
};

function stagePackageSource(request: PackageRequest): {
  npmSpec: string;
  target: string | null;
  packageName: string;
  installLinks: boolean;
} {
  const { name, spec, kind } = request;
  if (kind !== "local") {
    return {
      npmSpec: spec,
      target: null,
      packageName: derivePackageName(spec),
      installLinks: false,
    };
  }
  if (!fs.existsSync(spec)) die(`nothing to install at: ${spec}`);
  // The package name is read before the copy, so a rejected spec leaves nothing behind in the
  // service tree.
  const localKind = localSpecKind(spec);
  const packageName = readLocalPackageName(spec, localKind);
  const target = path.join(serviceTmpDir(), localSpecStageName(name, localKind));
  stageAsService(spec, target);
  sealServiceDir(path.dirname(target));
  return {
    npmSpec: target,
    target,
    packageName,
    installLinks: localKind === "dir",
  };
}

function readPackageBinEntry(pkgJson: string): string {
  return runAsRouteruser(
    [
      serviceNodePath(),
      "-e",
      `const p=require(${JSON.stringify(pkgJson)});const b=p.bin;` +
        "const v=typeof b==='string'?b:Object.values(b??{})[0];" +
        "if(!v){console.error('no bin entry');process.exit(1)}process.stdout.write(v)",
    ],
    { capture: true },
  ).stdout.trim();
}

// The one containment rule, for the --entry the operator types and for the bin entry an installed
// package records for itself. The recorded value is the package's own words, and registering it is
// persistence the stack cannot see anywhere else: the router re-launches that argument, and it sits
// outside every sealed tree the checks cover. An absolute value goes with the `..` hops: it stays
// inside only because the join swallows it, a rule that rests on the caller, not on the value.
// A value that passes is still only words: `test -f` follows symlinks, so the file it opens is
// contained too, against the package's own real path, where an npm bin's link into bin/ stays in.
// The value joins onto that real path, not the spelled tree: resolvePath returns a path with a
// missing final component as it was given, so a symlinked prefix would read here as an escape.
export function rejectEscapingEntry(value: string, source: string, packagePath: string): void {
  const root = resolvePath(packagePath);
  const file = resolvePath(path.join(root, value));
  const escapes =
    path.isAbsolute(value) ||
    value.split(path.sep).includes("..") ||
    path.relative(root, file).split(path.sep)[0] === "..";
  if (escapes) die(`invalid ${source}: ${value}`);
}

function resolveEntryPoint(
  targetDir: string,
  packageName: string,
  entry: string | undefined,
): string {
  const packagePath = path.join(targetDir, "node_modules", packageName);
  // The package check comes before the resolution, so a package npm never installed is named by
  // its package.json path and its bin entry is never read.
  const pkgJson = path.join(packagePath, "package.json");
  const missingPackage = accessProblem("-f", pkgJson, `installed package not found at ${pkgJson}`);
  if (missingPackage !== null) die(missingPackage);
  const value = entry || readPackageBinEntry(pkgJson);
  rejectEscapingEntry(value, entry ? "--entry" : "bin entry", packagePath);
  const entryPath = path.join(packagePath, value);
  const missingEntry = accessProblem("-f", entryPath, `entry point not found: ${entryPath}`);
  if (missingEntry !== null) die(missingEntry);
  return entryPath;
}

function installNpmPackage(request: PackageRequest): string {
  assertRoot();
  const { name, spec, entry } = request;
  const staged = stagePackageSource(request);
  const targetDir = path.join(SERVERS_DIR, name);
  say(`installing ${spec} as ${name}`);
  try {
    npmInstallAsRouteruser(targetDir, staged.npmSpec, staged.installLinks);
  } finally {
    if (staged.target !== null) sudo(["rm", "-rf", staged.target]);
  }
  const entryPath = resolveEntryPoint(targetDir, staged.packageName, entry);
  sealServiceDir(targetDir);
  return entryPath;
}

export function installNpm(request: PackageRequest): Promise<void> {
  assertRoot();
  const entryPath = installNpmPackage(request);
  const spec: StdioSpec = {
    name: request.name,
    description: request.description,
    command: serviceNodePath(),
    args: [entryPath],
    envs: request.envs,
  };
  return registerStdio(spec);
}
