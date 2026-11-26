/** The admin command layer: handlers, parser, router wrapper; entry.ts dispatches
 * the hidden admin modes, bridge-daemon.ts holds the server, privileges and child plumbing. */

"use strict";

import { parseArgs } from "node:util";

import {
  ADMIN_COMMAND_SPECS,
  DESCRIPTION_FLAG,
  EXIT_FAILURE,
  EXIT_UNAVAILABLE,
  HEADER_FLAG,
  McrExit,
  ROUTER_NAMED_COMMANDS,
  ROUTER_SECRET_COMMANDS,
  die,
  messageOf,
  printLines,
  tableLookup,
  warn,
  type AdminCommandName,
} from "./core";
import {
  isExecutableFile,
  isFile,
  routerConfigPath,
  routerEntry,
  secretsEnv,
  serviceHome,
  serviceNodePath,
} from "./paths";
import { adminUsage, readLineSync } from "./prompt";
import { readTextResult } from "./files";
import { execRouterLaunch, routerSearchPath } from "./process";
import {
  checkDescription,
  checkServerName,
  checkUrl,
  normalizeHeaderFlags,
} from "./config";
import { readSecretsResult, secretsReadMessage, storeSecret } from "./secrets";

type AdminHandler = (rest: string[]) => number | never;

// A service file the admin path prints; any read failure, a missing file included, is reported.
function readServiceText(file: string): string | null {
  const read = readTextResult(file);
  if (read.ok) return read.text;
  warn(`cannot read ${file}: ${read.error}`);
  return null;
}

function printRouterConfig(): number {
  const text = readServiceText(routerConfigPath());
  if (text === null) return EXIT_FAILURE;
  process.stdout.write(text);
  return 0;
}

// The stored names as the one reader yields them: reserved names already dropped, a missing file an
// empty store, an unreadable one reported with the failure.
function printSecretNames(): number {
  const read = readSecretsResult();
  if (!read.ok) {
    warn(secretsReadMessage(read.error));
    return EXIT_FAILURE;
  }
  printLines(Object.keys(read.secrets));
  return 0;
}

function storeSecretFromStdin(rest: string[]): number {
  // The spec table owns the arity, so a missing name cannot reach this handler.
  // A missing line at EOF is an empty value, the same as an empty line.
  storeSecret(rest[0]!, readLineSync() ?? "");
  return 0;
}

function runNamed(command: AdminCommandName, rest: string[]): never {
  // The spec table owns the arity; the name rule is config's, with the admin usage as its reject.
  const name = rest[0]!;
  checkServerName(name, { onInvalid: adminUsage });
  runRouter([command, name]);
}

type AddHttpRequest = {
  name: string;
  url: string;
  description: string;
  headers: string[];
};

// The add-http tail as one schema; every refusal of it is the admin usage block.
const ADD_HTTP_OPTIONS = {
  description: { type: "string" },
  header: { type: "string", multiple: true },
} as const;

// Every refusal in the add-http tail answers the same way: the rule's own sentence, then the usage
// block. A die wrote its sentence already; a plain error (the parser's) gets it from here.
function adminCheck<T>(validate: () => T): T {
  try {
    return validate();
  } catch (err) {
    if (!(err instanceof McrExit)) warn(messageOf(err));
    adminUsage();
  }
}

export function parseAddHttpArgs(rest: string[]): AddHttpRequest {
  const [name, url] = rest;
  if (name === undefined || url === undefined) adminUsage();
  checkServerName(name, { onInvalid: adminUsage });
  const { values } = adminCheck(() =>
    parseArgs({ args: rest.slice(2), allowPositionals: false, strict: true, options: ADD_HTTP_OPTIONS }),
  );
  const description = values.description ?? "";
  checkDescription(description, { onEmpty: "usage" });
  adminCheck(() => checkUrl(url));
  return { name, url, description, headers: adminCheck(() => normalizeHeaderFlags(values.header ?? [])) };
}

// The router writes headers verbatim and expands ${VAR} at start, so a header stays a reference to secrets.env, never the secret.
function addHttp(rest: string[]): never {
  const { name, url, description, headers } = parseAddHttpArgs(rest);
  runRouter([
    "add",
    "--transport",
    "http",
    DESCRIPTION_FLAG,
    description,
    ...headers.flatMap((header) => [HEADER_FLAG, header]),
    name,
    url,
  ]);
}

// One handler per command name; the spec table in core owns the names, arity and usage text. The
// forwarded commands share one handler and are generated from that table, so a new router command
// needs no entry here.
// The handlers that do real work; a test checks that the merged table covers every spec name in
// core's ADMIN_COMMAND_SPECS.
const REAL_HANDLERS = {
  list: () => runRouter(["list"]),
  config: printRouterConfig,
  secrets: printSecretNames,
  secret: storeSecretFromStdin,
  "add-http": addHttp,
} satisfies Partial<Record<AdminCommandName, AdminHandler>>;

// The merge of the real handlers and the generated forwarding ones. A name in both would silently
// replace a real handler with a forward, so the merge refuses a collision instead of letting the
// spread order decide; the call below runs at load.
export function mergeAdminHandlers(
  real: Partial<Record<AdminCommandName, AdminHandler>>,
  forwarded: readonly AdminCommandName[],
): Record<string, AdminHandler> {
  const collision = forwarded.find((name) => Object.hasOwn(real, name));
  if (collision !== undefined) {
    throw new Error(
      `admin command ${collision} has a real handler and is forwarded too`,
    );
  }
  return {
    ...real,
    ...Object.fromEntries(
      forwarded.map((name) => [
        name,
        (rest: string[]) => runNamed(name, rest),
      ]),
    ),
  };
}

export const ADMIN_COMMANDS: Record<string, AdminHandler> = mergeAdminHandlers(
  REAL_HANDLERS,
  [...ROUTER_NAMED_COMMANDS] as AdminCommandName[],
);

function adminCommandName(name: string): AdminCommandName | undefined {
  return tableLookup(ADMIN_COMMAND_SPECS, name) === undefined
    ? undefined
    : (name as AdminCommandName);
}

export function runAdmin(argv: string[]): number {
  const first = argv[0];
  const command = first === undefined ? undefined : adminCommandName(first);
  if (command === undefined) adminUsage();
  const rest = argv.slice(1);
  // The table owns the arity; `add-http` (null) validates its own tail.
  const { arity } = ADMIN_COMMAND_SPECS[command];
  if (arity !== null && rest.length !== arity) adminUsage();
  const handler = tableLookup(ADMIN_COMMANDS, command);
  if (handler === undefined) adminUsage();
  return handler(rest);
}

// Commands that need secrets in the environment: an empty argv starts the server, and the
// table marks tools (it calls the server) and login (OAuth).
export function routerNeedsSecrets(args: string[]): boolean {
  return args.length === 0 || ROUTER_SECRET_COMMANDS.has(args[0]!);
}

// Exec the pinned router with a scrubbed environment; a failed secrets read is told before the router-build guard.
export function runRouter(args: string[]): never {
  const home = serviceHome();
  const node = serviceNodePath();
  if (!isFile(secretsEnv())) {
    die(`${secretsEnv()} is missing`, EXIT_UNAVAILABLE);
  }
  const secrets = routerNeedsSecrets(args) ? readSecretsResult() : null;
  if (secrets !== null && !secrets.ok) {
    die(secretsReadMessage(secrets.error), EXIT_UNAVAILABLE);
  }
  if (!isExecutableFile(node) || !isFile(routerEntry())) {
    die("node or router build is missing", EXIT_UNAVAILABLE);
  }
  execRouterLaunch({
    program: node,
    args: [routerEntry(), ...args],
    home,
    searchPath: routerSearchPath(home, true),
    extraEnv: secrets !== null && secrets.ok ? secrets.secrets : {},
  });
}
