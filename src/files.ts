/** File writes, installs, digests, JSON files, the router version pin and the service-tree
 * primitives. Imports core, pins, paths and process. */

"use strict";

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  RGROUP,
  RUSER,
  VERSION_RE,
  die,
  isRecord,
  jsonText,
  messageOf,
  type McpConfig,
} from "./core";
import { DEFAULT_ROUTER_VERSION } from "./pins";
import { isDirectory, mcrConfigDir, versionFile } from "./paths";
import { sudo, sudoProbe } from "./process";

// A staged write: the text lands in a fresh directory beside the target, the action moves it
// into place, and the directory is removed either way.
function withStagedFile<T>(
  {
    baseDir,
    name,
    text,
    prefix = `.${name}.`,
  }: { baseDir: string; name: string; text: string; prefix?: string },
  action: (file: string) => T,
): T {
  const dir = fs.mkdtempSync(path.join(baseDir, prefix));
  try {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return action(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function writeAtomic(file: string, text: string, mode = 0o600): void {
  const parent = path.dirname(file);
  fs.mkdirSync(parent, { recursive: true });
  // A directory in the destination's place: `rename` answers for files.ts, naming the staged file.
  if (isDirectory(file)) die(`cannot write ${file}: it is a directory`);
  withStagedFile(
    { baseDir: parent, name: path.basename(file), text },
    (tmp) => {
      fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, file);
    },
  );
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700);
}

export type FileMode = 0o600 | 0o644 | 0o700 | 0o755;

type SudoInstallOptions = {
  mode: FileMode;
  owner: string;
  group: string;
};

export function sudoInstallText(
  text: string,
  dest: string,
  opts: SudoInstallOptions,
): void {
  withStagedFile(
    {
      baseDir: os.tmpdir(),
      name: path.basename(dest),
      text,
      prefix: "mcr-install-",
    },
    (file) => {
      sudoInstallFile(file, dest, opts);
    },
  );
}

// --- the service tree ---
// A path copied into the service tree, the one owner rule and the seal. The package and the
// registration steps both need them, so they live below both: no two install modules import each
// other, and a new staged tree ends at the same sealer.

// Copy a path into the service tree; the destination directory is created here, and the caller
// seals it once every entry is in place.
export function stageAsService(src: string, dest: string): void {
  sudo(["mkdir", "-p", path.dirname(dest)]);
  sudo(["rm", "-rf", dest]);
  sudo(["cp", "-R", src, dest]);
}

export function chownService(...targets: string[]): void {
  sudo(["chown", "-R", `${RUSER}:${RGROUP}`, ...targets]);
}

// The one sealer: the service tree belongs to the service user and is not writable by the group or
// by others. Every staged tree ends here, so no call site can pick a weaker variant.
export function sealServiceDir(dir: string): void {
  chownService(dir);
  sudo(["chmod", "-R", "go-w", dir]);
}

export function sudoInstallFile(
  src: string,
  dest: string,
  { mode, owner, group }: SudoInstallOptions,
): void {
  // install takes the mode as octal digits ("755"), not a number.
  sudo(["install", "-m", mode.toString(8), "-o", owner, "-g", group, src, dest]);
}

export function resolvePath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

// A digest this program compares with another one; `unverified` means sudo needs a password,
// so the caller must report a skip rather than a mismatch.
export type FileDigest =
  | { kind: "ok"; digest: string }
  | { kind: "unreadable" }
  | { kind: "unverified" };

// The one digest entry point: a local read, or `sudo shasum` for a file only root can see. The
// sudo branch goes through the bounded probe the doctor uses for every other sudo read: `-n`, a
// 10 s timeout and the run directory as cwd, so it never waits on a password or a hung child, and
// a prompt or a timeout is a skip rather than a mismatch.
export function fileSha256(
  file: string,
  { via = "fs" }: { via?: "fs" | "sudo" } = {},
): FileDigest {
  if (via === "sudo") {
    const probe = sudoProbe(["/usr/bin/shasum", "-a", "256", file]);
    if (probe.status === "unavailable" || probe.status === "timedout") {
      return { kind: "unverified" };
    }
    if (probe.status !== "ok") return { kind: "unreadable" };
    const digest = probe.result.stdout.trim().split(/\s+/)[0] ?? "";
    return HEX_SHA256.test(digest)
      ? { kind: "ok", digest }
      : { kind: "unreadable" };
  }
  try {
    return {
      kind: "ok",
      digest: crypto.hash("sha256", fs.readFileSync(file), "hex"),
    };
  } catch {
    return { kind: "unreadable" };
  }
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

export function sameDigest(left: FileDigest, right: FileDigest): boolean {
  return (
    left.kind === "ok" && right.kind === "ok" && left.digest === right.digest
  );
}

// --- JSON files ---

type JsonResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

// A text file: the text, or why it could not be read; a missing file is a normal state.
type TextRead =
  | { ok: true; text: string }
  | { ok: false; missing: boolean; error: string };

export function readTextResult(file: string): TextRead {
  try {
    return { ok: true, text: fs.readFileSync(file, "utf8") };
  } catch (err) {
    return {
      ok: false,
      missing: (err as NodeJS.ErrnoException).code === "ENOENT",
      error: messageOf(err),
    };
  }
}

export function parseJson(text: string): JsonResult {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
}

export function jsonObjectOf(result: JsonResult): McpConfig | null {
  return result.ok && isRecord(result.value) ? result.value : null;
}

// A JSON object file: the value, or why it is unusable; a missing file is a normal state, and an
// unreadable one is told apart from an invalid one so the message can say which.
type JsonObjectRead =
  | { ok: true; value: Record<string, any> }
  | { ok: false; missing: true }
  | { ok: false; missing: false; unreadable: boolean; error: string };

export function readJsonObjectResult(file: string): JsonObjectRead {
  const text = readTextResult(file);
  if (!text.ok) {
    return text.missing
      ? { ok: false, missing: true }
      : { ok: false, missing: false, unreadable: true, error: text.error };
  }
  const parsed = parseJson(text.text);
  if (!parsed.ok) {
    return { ok: false, missing: false, unreadable: false, error: parsed.error };
  }
  if (!isRecord(parsed.value)) {
    return {
      ok: false,
      missing: false,
      unreadable: false,
      error: "expected an object",
    };
  }
  return { ok: true, value: parsed.value };
}

// The dying form: a missing file is null (the caller decides what an absent file means); a file
// that cannot be read says so, and a file that is not usable JSON carries the caller's label.
export function readJsonFile(
  file: string,
  label = "invalid",
): Record<string, any> | null {
  const read = readJsonObjectResult(file);
  if (read.ok) return read.value;
  if (read.missing) return null;
  if (read.unreadable) die(`cannot read ${file}: ${read.error}`);
  die(`${label} ${file}: ${read.error}`);
}

// The soft form, for a check that reports instead of stopping.
export function readJsonFileOrNull(file: string): McpConfig | null {
  const read = readJsonObjectResult(file);
  return read.ok ? read.value : null;
}

export function writeJsonFile(file: string, data: unknown): void {
  writeAtomic(file, jsonText(data));
}

// Download `url` as `fileName` into a fresh temp directory: the caller owns the directory on
// success, and a failed download removes it before the error propagates.
export async function downloadToTemp(
  url: string,
  fileName: string,
  timeoutMs = 120_000,
): Promise<{ dir: string; file: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-download-"));
  let ok = false;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const file = path.join(dir, fileName);
    fs.writeFileSync(file, await response.bytes());
    ok = true;
    return { dir, file };
  } finally {
    if (!ok) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// The recorded pin, or null when the file does not exist (nothing is installed yet); a value the
// program cannot read is reported rather than replaced by the default.
export function routerVersionRecorded(): string | null {
  const file = versionFile();
  const read = readTextResult(file);
  if (!read.ok) {
    if (read.missing) return null;
    die(`cannot read ${file}: ${read.error}`);
  }
  const value = read.text.trim();
  if (!VERSION_RE.test(value)) {
    die(`invalid router version in ${file}: '${value}'`);
  }
  return value;
}

// The version the router steps use: the recorded pin, or the default a fresh install would write.
export function routerVersion(): string {
  return routerVersionRecorded() ?? DEFAULT_ROUTER_VERSION;
}

export function writeRouterVersion(version: string): void {
  ensurePrivateDir(mcrConfigDir());
  writeAtomic(versionFile(), `${version}\n`);
}

export function routerPackage(): string {
  return `mcp-compress-router@${routerVersion()}`;
}
