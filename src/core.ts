/** Core constants, errors and small helpers. The lowest layer: imports nothing. */

"use strict";

import type { SpawnSyncReturns } from "node:child_process";

// The build replaces this identifier with package.json `version`, so artifact and package agree.
declare const __MCR_VERSION__: string;

export const MCR_VERSION = __MCR_VERSION__;

// The host Node major `mcr install` requires; package.json `engines.node` states the same contract.
export const MIN_NODE_MAJOR = 24;

// The one privileged identity: name, group, default ids and the range a fresh install may pick
// them from. 499 is the default; 450-499 tops the macOS system range (0-499, humans from 501),
// which keeps the account out of the login window and Users & Groups; 499 is safest.
const SERVICE_ACCOUNT = {
  name: "routeruser",
  group: "routeruser",
  uid: 499,
  gid: 499,
  idMin: 450,
  idMax: 499,
} as const;

export const RUSER: string = SERVICE_ACCOUNT.name;
export const RGROUP: string = SERVICE_ACCOUNT.group;
export const SERVICE_ID_MIN: number = SERVICE_ACCOUNT.idMin;
export const SERVICE_ID_MAX: number = SERVICE_ACCOUNT.idMax;
export const RUID: number = SERVICE_ACCOUNT.uid;
export const RGID: number = SERVICE_ACCOUNT.gid;
// macOS gives human accounts ids from here up; doctor lists them, because the broker port has no
// client authentication and any of them can use it.
export const HUMAN_UID_MIN = 501;

// The ids a fresh account gets; every default parameter reads this one value.
export type ServiceAccountIds = { uid: number; gid: number };

export const DEFAULT_SERVICE_IDS: ServiceAccountIds = {
  uid: SERVICE_ACCOUNT.uid,
  gid: SERVICE_ACCOUNT.gid,
};
// The one Node-missing sentence: the generated launcher and the user router both fail with it.
export const NODE_MISSING_HINT = "install Node 24+ and run mcr install again";

export const BRIDGE_LABEL = "dev.mcr.bridge";
// Bridge plist env ids: install writes them, the bridge daemon and doctor read them back, so one spelling.
export const BRIDGE_ENV = {
  clientUid: "MCR_CLIENT_UID",
  clientGid: "MCR_CLIENT_GID",
  serviceUid: "MCR_SERVICE_UID",
  serviceGid: "MCR_SERVICE_GID",
} as const;
export const BROKER_LABEL = "dev.mcr.broker";
export const SECRET_VALUE_RE =
  /(tg_|eyJ|sk-|ghp_|gho_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-|hf_|[A-Fa-f0-9]{32,})/;
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ENV_REF_ALL = /\$\{([A-Za-z_]\w*)/g;
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// `add-http` flags: `mcr add` writes them, the daemon parses and re-emits them to the router, so one spelling serves all.
export const DESCRIPTION_FLAG = "--description";
export const HEADER_FLAG = "--header";

// One admin command, and the three policies a command carries: whether the router answers it,
// whether it rewrites a running router's in-memory config, and whether the router needs the
// secrets environment to run it.
type AdminCommandSpec = {
  readonly synopsis: string;
  readonly text: string;
  readonly arity: number | null;
  /** The router answers to this name, so the bridge forwards it unchanged. */
  readonly forwards: boolean;
  readonly changesConfig: boolean;
  readonly needsSecrets: boolean;
  /** Present on the second name of a shared usage row, which prints once. */
  readonly hidden?: boolean;
};

// The admin command surface: names, arity, usage text and policies in one table, which the
// daemon maps handlers by, the bridge client types and the CLI derives its forwarded commands
// from. A read-only command (tools, get) and a credential-only one (login, logout) stay hot; a
// remove/enable/disable waits for new routers, and only a command that starts or reaches a
// server gets the secrets environment.
export const ADMIN_COMMAND_SPECS = {
  list: {
    synopsis: "list",
    text: "list configured servers",
    arity: 0,
    forwards: false,
    changesConfig: false,
    needsSecrets: false,
  },
  config: {
    synopsis: "config",
    text: "print the live mcp.json",
    arity: 0,
    forwards: false,
    changesConfig: false,
    needsSecrets: false,
  },
  tools: {
    synopsis: "tools <name>",
    text: "list a server's tools",
    arity: 1,
    forwards: true,
    changesConfig: false,
    needsSecrets: true,
  },
  get: {
    synopsis: "get <name>",
    text: "show a server's configuration",
    arity: 1,
    forwards: true,
    changesConfig: false,
    needsSecrets: false,
  },
  login: {
    synopsis: "login <name>",
    text: "authenticate a server (OAuth)",
    arity: 1,
    forwards: true,
    changesConfig: false,
    needsSecrets: true,
  },
  logout: {
    synopsis: "logout <name>",
    text: "drop a server's tokens",
    arity: 1,
    forwards: true,
    changesConfig: false,
    needsSecrets: false,
  },
  "add-http": {
    synopsis: `add-http <name> <url> ${DESCRIPTION_FLAG} <text> [${HEADER_FLAG} <header>]...`,
    text: "add an HTTP server (any host; no userinfo)",
    arity: null,
    forwards: false,
    changesConfig: true,
    needsSecrets: false,
  },
  remove: {
    synopsis: "remove <name>",
    text: "remove a server and its credentials",
    arity: 1,
    forwards: true,
    changesConfig: true,
    needsSecrets: false,
  },
  enable: {
    synopsis: "enable <name> | disable <name>",
    text: "toggle a server",
    arity: 1,
    forwards: true,
    changesConfig: true,
    needsSecrets: false,
  },
  disable: {
    synopsis: "enable <name> | disable <name>",
    text: "toggle a server",
    arity: 1,
    forwards: true,
    changesConfig: true,
    needsSecrets: false,
    hidden: true,
  },
  secrets: {
    synopsis: "secrets",
    text: "list stored secret names",
    arity: 0,
    forwards: false,
    changesConfig: false,
    needsSecrets: false,
  },
  secret: {
    synopsis: "secret <NAME>",
    text: "store a secret (value on stdin)",
    arity: 1,
    forwards: false,
    changesConfig: false,
    needsSecrets: false,
  },
} as const satisfies Record<string, AdminCommandSpec>;

export type AdminCommandName = keyof typeof ADMIN_COMMAND_SPECS;

// The names the router itself answers, derived from the table so a command cannot be listed in
// one place and forgotten in another.
type ForwardedNames<T> = {
  [K in keyof T]: T[K] extends { forwards: true } ? K : never;
}[keyof T];

export type RouterCommand = ForwardedNames<typeof ADMIN_COMMAND_SPECS>;

function adminNamesWhere(policy: "forwards" | "changesConfig" | "needsSecrets"): string[] {
  return (Object.keys(ADMIN_COMMAND_SPECS) as AdminCommandName[]).filter(
    (name) => ADMIN_COMMAND_SPECS[name][policy],
  );
}

export const ROUTER_NAMED_COMMANDS = new Set<string>(adminNamesWhere("forwards"));

export const ROUTER_CONFIG_CHANGE_COMMANDS = new Set<string>(
  adminNamesWhere("changesConfig"),
);

// The commands whose router needs the secrets environment.
export const ROUTER_SECRET_COMMANDS = new Set<string>(
  adminNamesWhere("needsSecrets"),
);

// These change how the router or its child servers start: a value in secrets.env becomes
// an environment variable of the service router, so an accepted name is code execution.
export const RESERVED_SECRETS = new Set([
  "HOME",
  "PATH",
  "TMPDIR",
  "SHELL",
  "USER",
  "LOGNAME",
  "IFS",
  "ENV",
  "BASH_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "MCP_COMPRESS_ROUTER_HOME",
  "MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

// The router config key and entry field names, shared by the readers and migration so no key can silently skip a block.
export const MCP_SERVERS_KEY = "mcpServers";
export const ENTRY_TYPE_KEY = "type";
export const ENTRY_COMMAND_KEY = "command";
export const ENTRY_ARGS_KEY = "args";
export const ENTRY_ENV_KEY = "env";
export const ENTRY_HEADERS_KEY = "headers";
export const ENTRY_URL_KEY = "url";
export const ENTRY_DESCRIPTION_KEY = "description";
export const STDIO_TYPE = "stdio";

// One entry as the router stores it. A migrated config may carry foreign keys, so the index
// signature keeps them; the constants above name the known fields. A config file is untrusted:
// the readers still check every nested block.
export type McpEntry = {
  [ENTRY_TYPE_KEY]?: string | null;
  [ENTRY_COMMAND_KEY]?: string;
  [ENTRY_ARGS_KEY]?: string[];
  [ENTRY_ENV_KEY]?: Record<string, string>;
  [ENTRY_HEADERS_KEY]?: Record<string, string>;
  [ENTRY_URL_KEY]?: string;
  [ENTRY_DESCRIPTION_KEY]?: string;
  [key: string]: unknown;
};

export type McpConfig = {
  [MCP_SERVERS_KEY]?: Record<string, McpEntry>;
  [key: string]: unknown;
};

// Exit codes: 2 usage error; 78 EX_UNAVAILABLE, a prerequisite the command cannot supply; 141 = 128 + SIGPIPE, a closed pipe;
// 130 = 128 + SIGINT, a prompt cancelled with Ctrl-C.
export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNAVAILABLE = 78;
export const EXIT_SIGPIPE = 141;
export const EXIT_INTERRUPT = 130;

export class McrExit extends Error {
  code: number;

  constructor(code: number, message?: string) {
    super(message || `mcr exited with code ${code}`);
    this.name = "McrExit";
    this.code = code;
  }
}

export type RunOptions = {
  check?: boolean;
  capture?: boolean;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string>;
};
export type SpawnResult = SpawnSyncReturns<string>;

// One stdio entry; installer, bridge client and user router share the shape, so argument order cannot drift.
export type StdioSpec = {
  name: string;
  description: string;
  command: string;
  args: string[];
  envs: string[];
};

// One `--env` item: a bare NAME takes a stored secret, NAME=VALUE is literal; the CLI, install-server and user router share it.
export type EnvValue =
  | { kind: "secret"; name: string }
  | { kind: "literal"; name: string; value: string };

export function say(msg: string): void {
  process.stdout.write(`\n== ${msg}\n`);
}

export function info(msg: string): void {
  process.stdout.write(`   ${msg}\n`);
}

export function warn(msg: string): void {
  process.stderr.write(`mcr: ${msg}\n`);
}

export function die(msg: string, code = EXIT_FAILURE): never {
  warn(msg);
  throw new McrExit(code, msg);
}

// The two usage failures, both exit 2: `usageError` reports rejected input as one `mcr: msg` line;
// `usageExit` refuses a command outright with the usage block its caller owns, newline included.
export function usageError(msg: string): never {
  die(msg, EXIT_USAGE);
}

export function usageExit(text: string): never {
  process.stderr.write(text);
  throw new McrExit(EXIT_USAGE);
}

type SecretValueProblem = "empty" | "invalid";

// A secret value travels through secrets.env and the router env; a quote, space, backslash or
// newline breaks both. One rule for a value in a prompt, in argv and in secrets.env.
export function secretValueProblem(value: string): SecretValueProblem | null {
  if (!value) return "empty";
  if (/['" \\\n]/.test(value)) return "invalid";
  return null;
}

// Secret names a text references; an unterminated `${NAME` counts too, so a missing brace cannot skip the checks.
export function envRefs(text: string): string[] {
  return [...text.matchAll(ENV_REF_ALL)].map((match) => match[1]!);
}

// Names a text resolves from secrets.env alone: a bare `${NAME}` takes its value there, `${NAME:-fallback}` its own.
export function bareEnvRefs(text: string): string[] {
  return [...text.matchAll(ENV_REF_ALL)]
    .filter((match) => text[match.index + match[0].length] === "}")
    .map((match) => match[1]!);
}

export function hasEnvRef(text: string): boolean {
  return envRefs(text).length > 0;
}

// One `NAME=VALUE` item. A bare name has a null value.
export function splitAssignment(item: string): [string, string | null] {
  const eq = item.indexOf("=");
  if (eq === -1) return [item, null];
  return [item.slice(0, eq), item.slice(eq + 1)];
}

// The `--env` flag line, the inverse of splitAssignment: a stored secret becomes NAME=${NAME}, so
// the router reads it from secrets.env. Both sides of the sudo boundary format through this one.
export function envFlagOf(env: EnvValue): string {
  return env.kind === "secret"
    ? `${env.name}=\${${env.name}}`
    : `${env.name}=${env.value}`;
}

// Run a probe and keep its fallback on a normal exit; any other error keeps its stack.
export function attempt<T>(probe: () => T, fallback: T): T {
  try {
    return probe();
  } catch (err) {
    if (err instanceof McrExit) return fallback;
    throw err;
  }
}

// A blocking sleep for a non-blocking descriptor or a launchd retry; one cell, so a poll loop allocates nothing.
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

// Poll until done, the budget spent or the deadline passed; returns the last value for the caller to report.
export async function waitUntil<T>(
  probe: () => Promise<T> | T,
  done: (value: T) => boolean,
  options: { attempts?: number; deadlineMs?: number; intervalMs: number },
): Promise<{ done: boolean; value: T | undefined }> {
  const attempts = options.attempts ?? Number.POSITIVE_INFINITY;
  const deadline =
    options.deadlineMs === undefined ? null : Date.now() + options.deadlineMs;
  let value: T | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    value = await probe();
    if (done(value)) return { done: true, value };
    if (deadline !== null && Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
  }
  return { done: false, value };
}

// A text field read as an unsigned decimal integer; '+' and whitespace are refused, so an id that
// reaches chown or setgid has one grammar.
export function parseUint(text: string): number | null {
  return /^\d+$/.test(text) ? Number.parseInt(text, 10) : null;
}

// An own-property lookup: a prototype key such as "constructor" must not answer for a table.
export function tableLookup<T>(
  table: Record<string, T>,
  key: string | undefined,
): T | undefined {
  if (key === undefined || !Object.hasOwn(table, key)) return undefined;
  return table[key];
}

// One line-list printer to stdout, so a printed block keeps its trailing newline in one place.
export function printLines(lines: string[]): void {
  for (const line of lines) process.stdout.write(`${line}\n`);
}

// A one-shot latch for a failure or a completed exchange: `fire` is true only on its first call;
// an optional action runs on that first call, so each site owns what a latch means.
export function latch(onFire?: () => void): {
  readonly hit: boolean;
  fire: () => boolean;
} {
  let fired = false;
  return {
    get hit() {
      return fired;
    },
    fire() {
      if (fired) return false;
      fired = true;
      onFire?.();
      return true;
    },
  };
}

// A two-column block: each row's line is padded to `column` and its text follows; a longer line
// puts its text on the next line, indented to the same column. The admin usage and `mcr --help`
// share it, so one column rule serves both.
export function usageRows(rows: Array<{ line: string; text: string }>, column: number): string[] {
  return rows.map(({ line, text }) =>
    line.length < column
      ? `${line.padEnd(column)}${text}`
      : `${line}\n${" ".repeat(column)}${text}`,
  );
}

export function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// The message of an unknown error value, for a report line.
export function messageOf(err: unknown): string {
  return (err as Error | undefined)?.message || String(err);
}
