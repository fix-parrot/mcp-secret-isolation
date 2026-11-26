/** The router config and entry layer: server entries, eligibility rules,
 * config readers and writers; secrets.env and version helpers are re-exported. */

"use strict";

import {
  ENTRY_ARGS_KEY,
  ENTRY_COMMAND_KEY,
  ENTRY_ENV_KEY,
  ENTRY_HEADERS_KEY,
  ENTRY_TYPE_KEY,
  ENTRY_URL_KEY,
  ENV_REF_ALL,
  EXIT_USAGE,
  MCP_SERVERS_KEY,
  NAME_RE,
  SECRET_VALUE_RE,
  STDIO_TYPE,
  die,
  envRefs,
  hasEnvRef,
  isRecord,
  splitAssignment,
  warn,
  type EnvValue,
  type McpConfig,
  type McpEntry,
} from "./core";
import { userMcpJson, userRouterDir } from "./paths";
import {
  ensurePrivateDir,
  jsonObjectOf,
  parseJson,
  readJsonFile,
  writeJsonFile,
} from "./files";
import { secretNameProblem, type SecretNameProblem } from "./secrets";
import { adminUsage } from "./prompt";

export {
  RESERVED_SECRET_PREFIXES,
  readSecrets,
  readSecretsResult,
  reservedSecret,
  secretNameProblem,
  storeSecret,
} from "./secrets";
export {
  compareVersions,
  derivePackageName,
  localSpecKind,
  readLocalPackageName,
  versionTuple,
  type LocalSpecKind,
} from "./versions";
export function entryValues(entry: unknown): string[] {
  if (!isRecord(entry)) return [];
  const values: string[] = [];
  for (const key of [ENTRY_ENV_KEY, ENTRY_HEADERS_KEY]) {
    const block = entry[key];
    if (isRecord(block)) {
      for (const value of Object.values(block)) values.push(String(value));
    }
  }
  if (Array.isArray(entry[ENTRY_ARGS_KEY])) {
    for (const arg of entry[ENTRY_ARGS_KEY]) values.push(String(arg));
  }
  for (const key of [ENTRY_URL_KEY, ENTRY_COMMAND_KEY]) {
    if (entry[key]) values.push(String(entry[key]));
  }
  return values;
}

export function hasLiteralSecret(value: string): boolean {
  return SECRET_VALUE_RE.test(value.replace(ENV_REF_ALL, ""));
}

// The secret names an entry references, once each: every caller wants the set, not the walk.
export function entrySecretRefs(entry: unknown): string[] {
  const refs = new Set<string>();
  for (const value of entryValues(entry)) {
    for (const ref of envRefs(value)) refs.add(ref);
  }
  return [...refs];
}

// The one http(s) scheme test: the URL policy and every caller that routes on "is this a URL"
// ask it here.
export function isHttpUrl(text: string): boolean {
  return /^https?:\/\//.test(text);
}

type HttpUrl =
  | { url: URL }
  | { error: "whitespace" | "scheme" | "host" | "userinfo" };

export function parseHttpUrl(text: string): HttpUrl {
  if (/\s/.test(text)) return { error: "whitespace" };
  if (!isHttpUrl(text)) return { error: "scheme" };
  const authority = text.slice(text.indexOf("://") + 3).split(/[/?#]/, 1)[0];
  if (!authority) return { error: "host" };
  if (authority.includes("@")) return { error: "userinfo" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: "host" };
  }
  if (!url.hostname) return { error: "host" };
  return { url };
}

export function checkUrl(url: string): void {
  const parsed = parseHttpUrl(url);
  if ("error" in parsed) {
    const messages = {
      whitespace: "url must not contain whitespace",
      scheme: "url must start with http:// or https://",
      host: "url has no host",
      userinfo: "userinfo (user:pass@) in the url is not allowed",
    } as const;
    die(messages[parsed.error], EXIT_USAGE);
  }
}

type DescriptionProblem = "empty" | "too-long" | "multiline";

function descriptionProblem(text: string): DescriptionProblem | null {
  if (!text) return "empty";
  if ([...text].length > 300) return "too-long";
  if (text.includes("\n")) return "multiline";
  return null;
}

// The message for a rejected description, shared by every caller so one rule has one wording.
function descriptionMessage(problem: DescriptionProblem): string {
  if (problem === "empty") return "the description must not be empty";
  if (problem === "too-long") return "description is too long (max 300 chars)";
  return "description must be a single line";
}

// The one reject form the validators below share: a caller whose failure style is not a plain
// message — the admin path prints its usage block — names it in `onInvalid`; the rest die with
// `code`. Each rule owner still builds its own message, so a wording lives with its rule.
function rejectProblem(
  message: string,
  {
    code = EXIT_USAGE,
    onInvalid,
  }: { code?: number; onInvalid?: (() => never) | undefined } = {},
): never {
  if (onInvalid !== undefined) onInvalid();
  die(message, code);
}

// The one server-name rule, shared by the CLI, install-server and the admin path; like its
// siblings, the caller names its exit code and, if it has its own failure style (the admin path
// prints its usage), passes it in instead of retyping the message.
export function checkServerName(
  name: string,
  {
    code = EXIT_USAGE,
    onInvalid,
  }: { code?: number; onInvalid?: (name: string) => never } = {},
): void {
  if (NAME_RE.test(name)) return;
  const invalid = onInvalid;
  rejectProblem(`invalid server name: ${name}`, {
    code,
    onInvalid: invalid === undefined ? undefined : () => invalid(name),
  });
}

// The one description rule: `onEmpty` names what an empty value means. The safe default is a die
// with `code`; the admin path, where an absent flag means "print the usage", opts into "usage".
export function checkDescription(
  text: string,
  {
    code = EXIT_USAGE,
    onEmpty = "die",
  }: { code?: number; onEmpty?: "die" | "usage" } = {},
): void {
  const problem = descriptionProblem(text);
  if (problem === null) return;
  rejectProblem(descriptionMessage(problem), {
    code,
    onInvalid:
      problem === "empty" && onEmpty === "usage" ? adminUsage : undefined,
  });
}

export function parseConfig(text: string): McpConfig | null {
  return jsonObjectOf(parseJson(text));
}

// The servers block of a config that may be absent or unusable: an empty map.
export function serversOf(config: unknown): Record<string, McpEntry> {
  return isRecord(config) && isRecord(config[MCP_SERVERS_KEY])
    ? config[MCP_SERVERS_KEY]
    : {};
}

// The servers block a caller must be able to read: an absent block is empty, a non-record one is
// a die with the caller's label.
function requireServers(
  config: unknown,
  label: string,
): Record<string, McpEntry> {
  if (!isRecord(config)) die(`${label}: expected an object`);
  const block = config[MCP_SERVERS_KEY];
  if (block === undefined) return {};
  if (!isRecord(block)) die(`${label}: ${MCP_SERVERS_KEY} must be an object`);
  return block;
}

// The server names, in order, whose entry the caller's predicate keeps: both secret walks ask the
// same question of the same map and report the same sorted list.
function serversMatching(
  servers: Record<string, unknown>,
  keep: (entry: unknown) => boolean,
): string[] {
  return Object.keys(servers)
    .filter((name) => keep(servers[name]))
    .sort();
}

// The entries that reference a secret, beside serversWithLiteralSecrets; a caller that reports
// one of the two asks the same question of the same walk.
export function serversWithSecretRefs(
  servers: Record<string, unknown>,
): string[] {
  return serversMatching(servers, (entry) => entrySecretRefs(entry).length > 0);
}

export function serversWithLiteralSecrets(
  servers: Record<string, unknown>,
): string[] {
  return serversMatching(
    servers,
    (entry) => entrySecretVeto(entry) === "literal-secret",
  );
}

// The one dry-run-sensitive classifier: an entry whose text carries a literal secret, or a
// reference to one; null when it carries neither.
type EntrySecretVeto = "literal-secret" | "secret-ref" | null;

function entrySecretVeto(entry: unknown): EntrySecretVeto {
  if (!isRecord(entry)) return null;
  const values = entryValues(entry);
  if (values.some(hasLiteralSecret)) return "literal-secret";
  if (values.some(hasEnvRef)) return "secret-ref";
  return null;
}

export type RouterConfig = McpConfig & {
  [MCP_SERVERS_KEY]: Record<string, McpEntry>;
};

// An entry the secure router can own: a stdio server with no URL; an absent type is the router default, so it counts as stdio.
export function isStdioEntry(entry: unknown): entry is McpEntry {
  if (!isRecord(entry)) return false;
  const type = entry[ENTRY_TYPE_KEY];
  return (
    (type === undefined || type === null || type === STDIO_TYPE) &&
    !(ENTRY_URL_KEY in entry)
  );
}

// The `npx -y` rule: a migrated entry and a new one go through it, so the arrival
// shape cannot differ; `force` prepends -y when the only arg is the spec, even when that spec is `-y`.
export function normalizeStdioEntry(entry: McpEntry, force = false): void {
  if (entry[ENTRY_COMMAND_KEY] !== "npx") return;
  let args = entry[ENTRY_ARGS_KEY];
  if (!Array.isArray(args)) {
    args = [];
    entry[ENTRY_ARGS_KEY] = args;
  }
  if (force || !args.includes("-y")) {
    args.unshift("-y");
  }
}

// The one placement rule: a stdio entry with no literal secret and no secret reference anywhere;
// migration and `mcr add` ask it, so args/command/url match env.
export function userRouterSafe(entry: unknown): boolean {
  return isStdioEntry(entry) && entrySecretVeto(entry) === null;
}

// A server may leave the secure router only when the secure router holds nothing it needs; the
// warning names the veto, read from the same classifier the rule uses.
function shouldMoveToUserRouter(name: string, entry: unknown): boolean {
  if (!isStdioEntry(entry)) return false;
  const veto = entrySecretVeto(entry);
  if (veto === null) return true;
  const reason =
    veto === "literal-secret"
      ? "holds a literal secret"
      : "references a secret";
  warn(`${name} ${reason} — left in the secure router`);
  return false;
}

// Split the config into the entries the human router receives and the secure
// router keeps; a moved npx entry gains -y, and the caller's config is untouched.
type UserServerSplit = {
  moved: Record<string, McpEntry>;
  kept: Record<string, McpEntry>;
};

export function splitUserServers(config: unknown): UserServerSplit {
  const servers = requireServers(config, "invalid router config");
  const moved: Record<string, McpEntry> = Object.create(null);
  const kept: Record<string, McpEntry> = Object.create(null);
  for (const name of Object.keys(servers)) {
    const source = servers[name];
    if (source === undefined) continue;
    if (shouldMoveToUserRouter(name, source)) {
      const entry = { ...source };
      if (Array.isArray(source[ENTRY_ARGS_KEY])) {
        entry[ENTRY_ARGS_KEY] = [...source[ENTRY_ARGS_KEY]];
      }
      normalizeStdioEntry(entry);
      moved[name] = entry;
    } else {
      kept[name] = source;
    }
  }
  return { moved, kept };
}

type EnvFlagProblem = SecretNameProblem | "literal-secret";

// Parse and validate one `--env` item once for the CLI, install-server and the prompt: the
// secret-name rule owner answers the name, and the literal-secret rule keeps a value out of argv.
function parseEnvFlag(
  item: string,
  reject: (problem: EnvFlagProblem, name: string) => never,
): EnvValue {
  const [name, value] = splitAssignment(item);
  const nameProblem = secretNameProblem(name);
  if (nameProblem !== null) reject(nameProblem, name);
  if (value !== null && hasLiteralSecret(value)) reject("literal-secret", name);
  return value === null
    ? { kind: "secret", name }
    : { kind: "literal", name, value };
}

// The message for a rejected `--env` item; the exit code and the literal-secret hint are the only
// per-caller parts. `item` and `name` travel together from parseEnvFlag.
function envFlagMessage(
  problem: EnvFlagProblem,
  {
    item,
    name,
    argvHint = true,
  }: { item: string; name: string; argvHint?: boolean },
): string {
  if (problem === "invalid") return `invalid --env argument: ${item}`;
  if (problem === "reserved") return `reserved --env name: ${name}`;
  return argvHint
    ? `--env ${name}: a literal secret must not travel in argv; run 'mcr secret ${name}' and pass --env ${name}`
    : `--env ${name}: the value looks like a literal secret; use '--env ${name}' (bare) instead`;
}

// The die form the CLI uses; install-server keeps exit 1 and its own literal-secret hint.
export function validateEnvFlag(
  item: string,
  {
    code = EXIT_USAGE,
    argvHint = true,
  }: { code?: number; argvHint?: boolean } = {},
): EnvValue {
  return parseEnvFlag(item, (problem, name): never =>
    rejectProblem(envFlagMessage(problem, { item, name, argvHint }), { code }),
  );
}

// One `--header` item: a `Name: value` pair whose value must not be a literal
// secret, so it stays a reference to secrets.env; the CLI and the admin path
// share the check, so a direct admin caller cannot write a literal secret in.
export function normalizeHeaderFlags(items: string[]): string[] {
  return items.map((item) => {
    const parts = /^([^:\s]+):\s*(.+)$/.exec(item.trim());
    if (parts === null) {
      die(
        `invalid --header argument: ${item} (expected "Name: value")`,
        EXIT_USAGE,
      );
    }
    const name = parts[1]!;
    const value = parts[2]!;
    if (hasLiteralSecret(value)) {
      die(
        `--header ${name}: a literal secret must not travel in argv; run 'mcr secret <NAME>' and pass --header "${name}: \${NAME}"`,
        EXIT_USAGE,
      );
    }
    return `${name}: ${value}`;
  });
}

export function loadUserConfig(): RouterConfig {
  const file = userMcpJson();
  const config = readJsonFile(file, "invalid user router config");
  const result = (config ?? {}) as RouterConfig;
  if (result[MCP_SERVERS_KEY] === undefined) result[MCP_SERVERS_KEY] = {};
  requireServers(result, `invalid user router config ${file}`);
  return result;
}

export function writeUserConfig(config: RouterConfig): void {
  ensurePrivateDir(userRouterDir());
  writeJsonFile(userMcpJson(), config);
}
