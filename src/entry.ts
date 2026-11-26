#!/usr/bin/env node
/** mcr — single entry point for the local mcr stack: mcp-secure as `routeruser` via the unix-socket bridge and
 * mcp-user in the human domain; launchers select a hidden mode by argv[0]; the table below and README.md list commands. */

"use strict";

import * as path from "node:path";

import * as add from "./add";
import * as args from "./args";
import * as bridgeAdmin from "./bridge-admin";
import * as bridgeClient from "./bridge-client";
import * as bridgeDaemon from "./bridge-daemon";
import * as bridgeProtocol from "./bridge-protocol";
import * as broker from "./broker";
import * as brokerProtocol from "./broker-protocol";
import * as clients from "./clients";
import * as commands from "./commands";
import * as config from "./config";
import * as core from "./core";
import * as doctor from "./doctor";
import * as doctorReport from "./doctor-report";
import * as dscl from "./dscl";
import * as files from "./files";
import * as install from "./install";
import { SERVICE_ID_OPTIONS } from "./install-account";
import * as installPackage from "./install-package";
import * as installRegister from "./install-register";
import * as paths from "./paths";
import * as pins from "./pins";
import * as plist from "./plist";
import * as probes from "./probes";
import * as proc from "./process";
import * as prompt from "./prompt";
import * as restart from "./restart";
import * as upgrade from "./upgrade";
import * as userRouter from "./user-router";

type ModeHandler = (args: string[]) => unknown;

// One handler per hidden mode; the mode names, the argv[0] symlinks and the launchers
// all come from the HIDDEN_MODES table in paths.
const MODE_HANDLERS: Record<paths.HiddenModeName, ModeHandler> = {
  serve: bridgeDaemon.runBridge,
  admin: bridgeAdmin.runAdmin,
  router: bridgeAdmin.runRouter,
  "mcp-stdio": bridgeDaemon.runMcpStdio,
  "user-router": userRouter.execUserRouter,
};

// Every command lists its own synopsis, options schema and handler, so `mcr --help` and
// dispatch cannot drift; a hidden mode answers to its own name and to its service-bin symlink.
const modes: Record<string, ModeHandler> = {};
for (const mode of Object.keys(MODE_HANDLERS) as paths.HiddenModeName[]) {
  const handler = MODE_HANDLERS[mode];
  modes[mode] = handler;
  const { basename } = paths.HIDDEN_MODES[mode];
  if (basename !== null) modes[basename] = handler;
}

// The parse config and its result come from args.ts, which owns the strict parse; entry only names
// them. The options schema type travels with them, so no node:util import remains here.
type ParseArgsOptionsConfig = args.ParseArgsOptionsConfig;
type ParseConfig<O extends ParseArgsOptionsConfig> = args.ParseConfig<O>;
type ParsedCommand<O extends ParseArgsOptionsConfig = ParseArgsOptionsConfig> = args.ParsedCommand<O>;

type CommandSpec<O extends ParseArgsOptionsConfig = ParseArgsOptionsConfig> = {
  args?: string;
  text: string;
  /** Custom help text: `mcr <name> --help` prints it before parsing. */
  usage?: string;
  /** The flags the command accepts. An empty schema rejects every flag. */
  options: O;
  /** Set for a command that reads positionals; false rejects one with exit 2. */
  allowPositionals?: boolean;
  run: (parsed: ParsedCommand<O>) => unknown;
};

// A command that forwards its flags to another parser, like install-server to the
// root-owned helper; that parser owns the schema.
type RawCommandSpec = {
  args?: string;
  text: string;
  usage?: string;
  raw: (argv: string[]) => unknown;
};

type AnyCommandSpec = CommandSpec | RawCommandSpec;

// The per-command values type comes from the options literal; the table stores the common shape.
function command<O extends ParseArgsOptionsConfig>(spec: CommandSpec<O>): CommandSpec {
  return spec as CommandSpec;
}

// One strict parse per command dispatch: an unknown flag or an unexpected positional dies with exit
// 2, and every command answers -h/--help through the parser, so a flag value that happens to be
// "--help" is a value, not a help request.
function parseCommand(argv: readonly string[], options: ParseArgsOptionsConfig, allowPositionals: boolean): ParsedCommand {
  return args.parseArgsOrDie<ParseConfig<ParseArgsOptionsConfig>>({
    args: argv,
    allowPositionals,
    strict: true,
    options: { help: { type: "boolean", short: "h" }, ...options },
  });
}

// The positionals a command accepts, checked before the request leaves the CLI: out of range dies
// with the command's own usage line, so an extra token is refused, not dropped (the admin side
// refuses it too). `login` and `secret` allow 0..1: no name is the list, or the prompt.
function requirePositionals(
  name: string,
  positionals: readonly string[],
  { min, max }: { min: number; max: number },
): void {
  if (positionals.length < min || positionals.length > max) {
    core.usageError(`usage: mcr ${name}${max === 1 ? " <name>" : ""}`);
  }
}

// The commands the router answers take exactly the arity the admin table gives them.
function requireArity(name: core.RouterCommand, positionals: readonly string[]): void {
  const { arity } = core.ADMIN_COMMAND_SPECS[name];
  requirePositionals(name, positionals, { min: arity ?? 0, max: arity ?? 0 });
}

// `login` has its own spec (it opens the browser); every other command the router answers is a
// pass-through whose name, usage text and arity come from the admin table in core.
function simpleCommands(): Record<string, CommandSpec> {
  const names = [...core.ROUTER_NAMED_COMMANDS].filter((name) => name !== "login") as core.RouterCommand[];
  return Object.fromEntries(
    names.map((name): [string, CommandSpec] => [
      name,
      command({
        args: core.ADMIN_COMMAND_SPECS[name].arity === 1 ? "<name>" : "",
        text: core.ADMIN_COMMAND_SPECS[name].text,
        options: {},
        allowPositionals: true,
        run: ({ positionals }) => {
          requireArity(name, positionals);
          return commands.cmdSimple({ command: name, name: positionals[0] });
        },
      }),
    ]),
  );
}

async function doctorCommand(deep: boolean): Promise<number> {
  return (await doctor.cmdDoctor(deep)) === 0 ? 0 : core.EXIT_FAILURE;
}

// One table per help group; the name is the dispatch key and entry order is `mcr --help` order.
const EVERYDAY: Record<string, AnyCommandSpec> = {
  status: command({
    text: "bridge/server/secret summary",
    options: {},
    run: () => commands.cmdStatus(),
  }),
  list: command({
    text: "list servers in both routers",
    options: {},
    run: () => commands.cmdList(),
  }),
  // The row's text is the admin table's, so the CLI and the daemon describe one command.
  config: command({
    text: core.ADMIN_COMMAND_SPECS.config.text,
    options: { user: { type: "boolean" } },
    run: ({ values }) => commands.cmdConfig(values.user === true),
  }),
  add: command({
    args: add.ADD_SYNOPSIS,
    text: "add a server (asks when no arguments)",
    usage: add.ADD_USAGE,
    options: {
      description: { type: "string" },
      env: { type: "string", multiple: true },
      header: { type: "string", multiple: true },
    },
    allowPositionals: true,
    // The whole parsed request travels to add.ts: `addArgsEmpty` there owns the interactive form.
    run: ({ values, positionals }) =>
      commands.cmdAdd({
        description: values.description,
        env: values.env ?? [],
        header: values.header ?? [],
        positionals,
      }),
  }),
  login: command({
    args: "[name]",
    text: "OAuth login (opens the browser)",
    options: {},
    allowPositionals: true,
    run: ({ positionals }) => {
      requirePositionals("login", positionals, { min: 0, max: 1 });
      return commands.cmdLogin(positionals[0]);
    },
  }),
  secret: command({
    args: "[name]",
    text: "set/update a secret (hidden prompt)",
    options: {},
    allowPositionals: true,
    run: ({ positionals }) => {
      requirePositionals("secret", positionals, { min: 0, max: 1 });
      return commands.cmdSecret(positionals[0]);
    },
  }),
  ...simpleCommands(),
  doctor: command({
    text: "diagnostics with fix hints",
    options: { deep: { type: "boolean" } },
    run: ({ values }) => doctorCommand(values.deep === true),
  }),
  upgrade: command({
    text: "install newer versions of the CLI and the router",
    usage: upgrade.UPGRADE_USAGE,
    options: {
      check: { type: "boolean" },
      "router-only": { type: "boolean" },
    },
    run: ({ values }) =>
      upgrade.cmdUpgrade(
        values.check === true,
        values["router-only"] === true,
      ),
  }),
};

const BROKER_FLAG_SCHEMA = Object.fromEntries(
  Object.keys(broker.BROKER_INSTALL_FLAGS).map((flag) => [flag, { type: "string" }]),
) as Record<keyof typeof broker.BROKER_INSTALL_FLAGS, { type: "string" }>;

// The broker action table; named, so a missing action prints this spec's own usage and exits 2.
const BROKER_SPEC: CommandSpec = command({
  args: "<action>",
  text: "provider credential broker",
  usage: broker.BROKER_USAGE,
  options: BROKER_FLAG_SCHEMA,
  allowPositionals: true,
  run: ({ values, positionals }) => {
    const action = positionals[0];
    if (action === undefined) core.usageExit(usageText(BROKER_SPEC.usage));
    return broker.cmdBroker(action, {
      upstream: values.upstream,
      secretName: values["secret-name"],
      provider: values.provider,
    });
  },
});

const BOOTSTRAP: Record<string, AnyCommandSpec> = {
  install: command({
    text: "create the service user, install everything (uses sudo)",
    usage: install.INSTALL_USAGE,
    options: SERVICE_ID_OPTIONS,
    run: ({ values }) =>
      commands.cmdInstall({
        uid: values["service-uid"],
        gid: values["service-gid"],
      }),
  }),
  broker: BROKER_SPEC,
  "install-server": {
    args: "...",
    text: "install a stdio server (uses sudo, root-owned helper)",
    usage: install.INSTALL_SERVER_USAGE,
    raw: install.installServer,
  },
};

const COMMANDS = new Map<string, AnyCommandSpec>([
  ...Object.entries(EVERYDAY),
  ...Object.entries(BOOTSTRAP),
]);

// The root-only subcommands the helper dispatches; `_priv` is not a user-facing command.
const PRIV_COMMANDS: Record<string, (argv: string[]) => unknown> = {
  "install-server": install.privInstallServer,
};

// The `_priv` branch: the root check comes first, so a human who types the internal name never
// sees the helper's subcommand names and hears only the command she can run. `argv` is main's after `_priv`.
async function runPriv(argv: string[]): Promise<number> {
  if (process.geteuid!() !== 0) {
    core.die("_priv is internal to the root-owned helper; run: mcr install-server");
  }
  const priv = core.tableLookup(PRIV_COMMANDS, argv[0]);
  if (priv === undefined) {
    core.die(`unknown _priv subcommand: ${argv.join(" ")}`);
  }
  await priv(argv.slice(1));
  return 0;
}

// The dispatchable command names in help order; the artifact test reads this through
// __test, so its expected list cannot go stale on its own.
export const commandNames: string[] = [...COMMANDS.keys()];

// The bracketed flag part of a synopsis comes from the options schema, so a help row cannot
// advertise a flag the parser rejects or omit one it takes. A command whose block is richer than
// a list (add, install, broker, install-server) prints its own `usage`; this row stays a summary.
function flagSynopsis(spec: AnyCommandSpec): string {
  const options = "options" in spec ? spec.options : {};
  return Object.entries(options)
    .map(([name, option]) => {
      const repeated = option.multiple === true ? "..." : "";
      return option.type === "string"
        ? `[--${name} <value>]${repeated}`
        : `[--${name}]${repeated}`;
    })
    .join(" ");
}

function helpGroup(
  title: string,
  table: Record<string, AnyCommandSpec>,
): string {
  const rows = Object.entries(table).map(([name, spec]) => {
    const flags = flagSynopsis(spec);
    const synopsis = [name, spec.args, flags].filter(Boolean).join(" ");
    return { line: `  mcr ${synopsis}`, text: spec.text };
  });
  return [title, ...core.usageRows(rows, HELP_COLUMN)].join("\n");
}

const HELP_COLUMN = 30;

const USAGE = `usage: mcr [--version] [--help] <command> [options]

mcr keeps MCP credentials out of the coding agent's account on macOS.

${helpGroup("Everyday commands:", EVERYDAY)}

${helpGroup("Bootstrap and privileged operations:", BOOTSTRAP)}

Hidden modes:
  mcr ${Object.keys(paths.HIDDEN_MODES).join(" | ")}
`;

// The help text a command shows for -h/--help; a command without its own block gets the
// top-level usage, so help never falls through to a positional.
function usageText(usage: string | undefined): string {
  return usage === undefined ? USAGE : `${usage}\n`;
}

function printUsage(spec: AnyCommandSpec): number {
  process.stdout.write(usageText(spec.usage));
  return 0;
}

// One dispatch path for a command name and its argv: the registry owns the schema, so the menu and
// the CLI cannot disagree about flags or handlers.
async function runCommand(name: string, argv: string[]): Promise<number> {
  const spec = COMMANDS.get(name);
  if (spec === undefined) return unknownCommand(name);
  // A raw command forwards its argv to another parser, which does not know --help.
  if ("raw" in spec) {
    if (argv.includes("-h") || argv.includes("--help")) return printUsage(spec);
    return runHandler(() => spec.raw(argv));
  }
  const parsed = parseCommand(argv, spec.options, spec.allowPositionals === true);
  if (parsed.values.help === true) return printUsage(spec);
  return runHandler(() => spec.run(parsed));
}

// --- menu ---

// A menu row names a command from the same registry dispatch uses, so a menu entry cannot run a
// handler the CLI does not; a row that prompts first brings its own run.
type MenuItem =
  | { label: string; command: string }
  | { label: string; run: () => unknown };

// The toggle actions are the forwarded commands that rewrite the router config; `add-http` also
// changes the config, but it needs a URL and belongs to `mcr add`.
const TOGGLE_ACTIONS = [...core.ROUTER_CONFIG_CHANGE_COMMANDS].filter((name) =>
  core.ROUTER_NAMED_COMMANDS.has(name),
);

async function removeOrToggleServer(): Promise<void> {
  const name = prompt.askRequired("Server name");
  const action = prompt.ask(
    `Action: ${TOGGLE_ACTIONS.join(" / ")}`,
    TOGGLE_ACTIONS[0]!,
  );
  if (!TOGGLE_ACTIONS.includes(action)) {
    core.warn(`unknown action: ${action}`);
    return;
  }
  await runCommand(action, [name]);
}

// The toggle row's label comes from the same table that answers the action prompt: a new toggle
// action cannot leave a label that names only the old ones, and the default answer is its first
// entry.
function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const TOGGLE_MENU_LABEL = (() => {
  const [first, ...rest] = TOGGLE_ACTIONS;
  return `${capitalized(first!)} / ${rest.join(" / ")} a server`;
})();

const MENU: MenuItem[] = [
  { label: "Add a server", command: "add" },
  { label: "Log in to a server", command: "login" },
  { label: "Set / update a secret", command: "secret" },
  { label: "List servers", command: "list" },
  { label: TOGGLE_MENU_LABEL, run: removeOrToggleServer },
  { label: "Doctor", command: "doctor" },
  { label: "Upgrade the stack", command: "upgrade" },
];

async function cmdMenu(): Promise<number> {
  await commands.cmdStatus();
  if (!process.stdin.isTTY) return 0;
  const quit = String(MENU.length + 1);
  let exitCode = 0;
  for (;;) {
    const lines = ["", "What do you want to do?"];
    MENU.forEach((item, index) => {
      lines.push(`  ${index + 1}) ${item.label}`);
    });
    lines.push(`  ${quit}) Quit`);
    process.stdout.write(`${lines.join("\n")}\n`);
    const choice = prompt.ask("Choice", quit);
    if (choice === quit) return exitCode;
    const index = Number(choice);
    const item = Number.isInteger(index) ? MENU[index - 1] : undefined;
    if (item === undefined) {
      core.warn(`unknown choice: ${choice}`);
      continue;
    }
    const code =
      "run" in item
        ? await runHandler(item.run)
        : await runCommand(item.command, []);
    if (code !== 0) exitCode = code;
  }
}

// --- entry point ---

function unknownCommand(name: string | undefined): never {
  if (name) {
    process.stderr.write(`mcr: unknown command: ${name}\n`);
  }
  core.usageExit(USAGE);
}

// The handler's numeric return is the command's exit code; a void handler can still set
// process.exitCode itself, so keep that code too. main() only returns codes — the bottom
// .then/.catch is the one writer of process.exitCode.
async function runHandler(run: () => unknown): Promise<number> {
  const code = await run();
  if (typeof code === "number") return code;
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  try {
    // The order below is the contract tests/entry-dispatch.test.js pins: version, help, the mode
    // the launcher's basename names, the mode argv[0] names, `_priv`, commands, the menu, unknown.
    if (argv[0] === "--version") {
      process.stdout.write(`${core.MCR_VERSION}\n`);
      return 0;
    }
    if (argv[0] === "--help" || argv[0] === "-h") {
      process.stdout.write(USAGE);
      return 0;
    }

    const invoked = path.basename(process.argv[1] || "");
    const invokedMode = core.tableLookup(modes, invoked);
    if (invokedMode) return await runHandler(() => invokedMode(argv));
    const subcommandMode = core.tableLookup(modes, argv[0]);
    if (subcommandMode) {
      return await runHandler(() => subcommandMode(argv.slice(1)));
    }

    if (argv[0] === "_priv") {
      return await runPriv(argv.slice(1));
    }
    const command = argv[0];
    if (command !== undefined && COMMANDS.has(command)) {
      return await runCommand(command, argv.slice(1));
    }
    if (argv.length === 0) {
      return await cmdMenu();
    }
    unknownCommand(argv[0]);
  } catch (err) {
    if (err instanceof core.McrExit) {
      // Return the code instead of exiting: process.exit skips pending pipe writes, and the
      // `mcr: <message>` line may not have flushed yet.
      return err.code;
    }
    throw err;
  }
}

// A reader that closes the pipe (`mcr status | head`) makes the next write fail with EPIPE,
// which Node reports as an unhandled 'error' event and a stack trace. Exit with EXIT_SIGPIPE
// instead: 128 + SIGPIPE is what a Unix program killed by SIGPIPE reports, so `set -o pipefail`
// still sees the truncated output.
function exitOnClosedPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") throw err;
    process.exit(core.EXIT_SIGPIPE);
  });
}

// The CLI path only: tests require the artifact and must keep the default stream behavior.
if (require.main === module) {
  exitOnClosedPipe(process.stdout);
  exitOnClosedPipe(process.stderr);
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      // A non-McrExit failure is a bug, but a one-line report beats an unhandled-rejection
      // stack trace in a CLI.
      core.warn(core.messageOf(err));
      process.exitCode = core.EXIT_FAILURE;
    });
}

export { MCR_VERSION, McrExit } from "./core";

// Test seam: the tests load the artifact and reach these internals, which the CLI does not
// use. Each module contributes its own exports, so a function that moves keeps its key.
export const __test = {
  ...add,
  ...args,
  ...bridgeAdmin,
  ...bridgeClient,
  ...bridgeProtocol,
  ...bridgeDaemon,
  ...clients,
  ...commands,
  ...config,
  ...core,
  ...doctor,
  ...doctorReport,
  ...dscl,
  ...files,
  ...install,
  ...installPackage,
  ...installRegister,
  ...broker,
  ...brokerProtocol,
  ...upgrade,
  ...paths,
  ...pins,
  ...plist,
  ...probes,
  ...proc,
  ...prompt,
  ...restart,
  ...userRouter,
  PRIV_COMMANDS,
  TOGGLE_MENU_LABEL,
  commandNames,
  modes,
  runPriv,
};
