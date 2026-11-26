/** The secrets.env store: reserved names, parser, reader and locked writer; imports
 * core, paths, files and prompt. */

"use strict";

import * as fs from "node:fs";

import {
  EXIT_FAILURE,
  EXIT_USAGE,
  RESERVED_SECRETS,
  VAR_RE,
  die,
  secretValueProblem,
  splitAssignment,
} from "./core";
import { secretsEnv } from "./paths";
import { readTextResult, writeAtomic } from "./files";
import { adminUsage } from "./prompt";

// A secret name must not start with one of these: a dynamic loader, npm or a TLS/cURL library reads
// the variable, so an accepted name is code execution in the service domain.
export const RESERVED_SECRET_PREFIXES = [
  "LD_",
  "DYLD_",
  "NPM_CONFIG_",
  "SSL_",
  "CURL_",
] as const;

export function reservedSecret(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    RESERVED_SECRETS.has(upper) ||
    RESERVED_SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export type SecretNameProblem = "invalid" | "reserved";

// One rule for a secret name, shared by the CLI, admin path and prompt; `reservedSecret` covers names that change the service environment.
export function secretNameProblem(name: string): SecretNameProblem | null {
  if (!VAR_RE.test(name)) return "invalid";
  if (reservedSecret(name)) return "reserved";
  return null;
}

// The one sentence for a name that must not be a secret, shared by every writer.
function dieOnSecretName(problem: SecretNameProblem, name: string): never {
  if (problem === "invalid") die(`invalid secret name: ${name}`, EXIT_USAGE);
  die(
    `reserved secret name: ${name} (it would change the service environment)`,
    EXIT_USAGE,
  );
}

// The die form, for a command that cannot ask again.
export function requireSecretName(name: string): void {
  const problem = secretNameProblem(name);
  if (problem !== null) dieOnSecretName(problem, name);
}

// One `NAME=VALUE` line of secrets.env; comments, blank lines and malformed assignments are not secrets.
function secretPair(line: string): [string, string] | null {
  if (!line || line.startsWith("#")) return null;
  const [name, value] = splitAssignment(line);
  if (value === null || !VAR_RE.test(name)) return null;
  return [name, value];
}

// One parser for secrets.env; the admin listing and the router environment must agree on which names exist.
function parseSecretsEnv(text: string): Array<[string, string]> {
  return text.split(/\r?\n/).map(secretPair).filter((pair): pair is [string, string] => pair !== null);
}

// A missing file is an empty store; any other read failure is reported, never served as an empty environment.
type SecretsRead =
  | { ok: true; secrets: Record<string, string> }
  | { ok: false; error: string };

export function readSecretsResult(): SecretsRead {
  const env: Record<string, string> = {};
  const read = readTextResult(secretsEnv());
  if (!read.ok) {
    if (read.missing) return { ok: true, secrets: env };
    return { ok: false, error: read.error };
  }
  for (const [name, value] of parseSecretsEnv(read.text)) {
    if (!reservedSecret(name)) env[name] = value;
  }
  return { ok: true, secrets: env };
}

// The best-effort map for a caller that only needs values; `readSecretsResult` keeps the failure for a caller that reports it.
export function readSecrets(): Record<string, string> {
  const result = readSecretsResult();
  return result.ok ? result.secrets : {};
}

// The one sentence for a secrets.env that cannot be read; the admin listing, the router launch and the writer share it.
export function secretsReadMessage(error: string): string {
  return `cannot read ${secretsEnv()}: ${error}`;
}

function withFileLock<T>(file: string, fn: (file: string) => T): T {
  const lock = `${file}.lock`;
  try {
    fs.mkdirSync(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    let age: number | null = null;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      age = null;
    }
    if (age === null || age <= 60_000) die(`${file} is busy`, EXIT_FAILURE);
    try {
      fs.rmdirSync(lock);
      fs.mkdirSync(lock);
    } catch {
      die(`${file} is busy`, EXIT_FAILURE);
    }
  }
  try {
    return fn(file);
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {
      // The lock is best-effort; the write already happened.
    }
  }
}

function replaceSecretLine(text: string, name: string, value: string): string {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const kept = lines.filter((line) => secretPair(line)?.[0] !== name);
  kept.push(`${name}=${value}`);
  return `${kept.join("\n")}\n`;
}

export function storeSecret(name: string, value: string): void {
  const nameProblem = secretNameProblem(name);
  if (nameProblem === "invalid") adminUsage();
  if (nameProblem === "reserved") dieOnSecretName(nameProblem, name);
  const valueProblem = secretValueProblem(value);
  if (valueProblem === "empty") {
    die("empty value", EXIT_USAGE);
  }
  if (valueProblem === "invalid") {
    die("the value must not contain quotes, spaces, backslashes or newlines", EXIT_USAGE);
  }
  withFileLock(secretsEnv(), (file) => {
    const read = readTextResult(file);
    if (!read.ok && !read.missing) die(secretsReadMessage(read.error));
    writeAtomic(file, replaceSecretLine(read.ok ? read.text : "", name, value));
  });
  process.stdout.write(`secret ${name} set\n`);
}
