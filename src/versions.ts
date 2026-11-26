/** npm package specs, local installation targets and version comparison; imports
 * core, paths, files and process. */

"use strict";

import * as path from "node:path";

import { VERSION_RE, die, isRecord } from "./core";
import { isDirectory, isFile } from "./paths";
import { parseJson, readTextResult } from "./files";
import { run } from "./process";

// The package a spec names: a scope's own '@' belongs to the name, so the search starts after it.
export function derivePackageName(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
}

export function versionTuple(version: string): number[] {
  const dash = version.indexOf("-");
  const core = dash === -1 ? version : version.slice(0, dash);
  const pre = dash === -1 ? "" : version.slice(dash + 1);
  const parts = core.split(".").map((part) => Number.parseInt(part, 10));
  parts.push(pre ? 0 : 1);
  return parts;
}

export function compareVersions(left: number[], right: number[]): number {
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

// The tuple pair behind isVersionNewer: one place turns version strings into comparable numbers.
function compareVersionStrings(left: string, right: string): number {
  return compareVersions(versionTuple(left), versionTuple(right));
}

export function isVersionNewer(candidate: string, current: string): boolean {
  return compareVersionStrings(candidate, current) > 0;
}

// A version a command prints or stores: the format check with the caller's own noun.
export function assertVersion(value: string, what: string): string {
  if (!VERSION_RE.test(value)) die(`unexpected ${what}: '${value}'`);
  return value;
}

export type LocalSpecKind = "dir" | "tarball" | "file";

// One rule for a local target: the secure router (--local), the user router (node vs
// npx) and the package-name reader all derive from it, so a dir or tarball is not classified twice.
export function localSpecKind(spec: string): LocalSpecKind | null {
  if (isDirectory(spec)) return "dir";
  if (!isFile(spec)) return null;
  return /\.(?:tgz|tar\.gz)$/.test(spec) ? "tarball" : "file";
}

// The one message for a spec with no readable package.json.
function noPackageJson(spec: string): never {
  die(`no package.json in the local spec: ${spec}`);
}

// The package.json of a local spec, with the local-spec wording: an unreadable file is a read
// error, a malformed one names the file or archive it came from, and a value that is not an object
// has no name to give.
function localPackageJson(
  spec: string,
  kind: LocalSpecKind,
): Record<string, any> {
  let text: string;
  let where: string;
  if (kind === "dir") {
    where = path.join(spec, "package.json");
    const read = readTextResult(where);
    if (!read.ok) {
      if (read.missing) noPackageJson(spec);
      die(`cannot read ${where}: ${read.error}`);
    }
    text = read.text;
  } else {
    if (kind !== "tarball") noPackageJson(spec);
    where = spec;
    const result = run(["tar", "-xOzf", spec, "package/package.json"], {
      check: false,
      capture: true,
    });
    if (result.status !== 0 || !result.stdout) noPackageJson(spec);
    text = result.stdout;
  }
  const parsed = parseJson(text);
  if (!parsed.ok) die(`invalid package.json at ${where}: ${parsed.error}`);
  if (!isRecord(parsed.value)) die(`the local spec has no package name: ${spec}`);
  return parsed.value;
}

// The package a local spec installs as; the caller passes the classification it already made.
export function readLocalPackageName(
  spec: string,
  kind: LocalSpecKind | null = localSpecKind(spec),
): string {
  if (kind === null || kind === "file") noPackageJson(spec);
  const name = localPackageJson(spec, kind).name;
  if (!name) die(`the local spec has no package name: ${spec}`);
  return name;
}
