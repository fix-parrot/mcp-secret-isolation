"use strict";

// main()'s dispatch order, the `_priv` branch, and the one spelling of the interactive-add rule.
// Each case pins which refusal one argv produces, so a reordered branch cannot slip in and a
// dropped root check cannot leak the helper's own words. The add pipeline itself is add.test.js.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { CLI, mcr, offlineEnv, runCli, tempDir, withoutComments } = require("./helpers");
const { definedEnv } = require("./support");

const PRIV_REFUSAL =
  "mcr: _priv is internal to the root-owned helper; run: mcr install-server\n";
// The usage line the flag form prints for a request that never got its target.
const ADD_TARGET_USAGE =
  "mcr: usage: mcr add <name> <target> --description TEXT\n";
const ADMIN_USAGE = /^usage: mcr-admin <command>/;

// --- the dispatch order, seen from a non-root shell (every developer and CI runner) ---

test("the _priv branch answers before the command table, the menu and unknown-command", (t) => {
  const env = offlineEnv(t);
  // One refusal for every argv: the root check comes first, so a human never hears the helper's
  // subcommand names, and `_priv` never falls through to the command table or to the menu.
  const ARGVS = [
    ["_priv"],
    ["_priv", "bogus"],
    ["_priv", "install-server"],
    ["_priv", "install-server", "a", "b"],
    ["_priv", "--help"],
  ];
  for (const argv of ARGVS) {
    const result = runCli(argv, { env });
    assert.equal(result.status, 1, argv.join(" "));
    assert.equal(result.stdout, "", argv.join(" "));
    assert.equal(result.stderr, PRIV_REFUSAL, argv.join(" "));
  }
});

test("_priv is neither a command nor a hidden mode, so only its own branch can answer it", () => {
  assert.equal(mcr.__test.commandNames.includes("_priv"), false);
  assert.equal(Object.hasOwn(mcr.__test.modes, "_priv"), false);
});

// The one order a CLI run cannot show: while no name is in both the command table and the `_priv`
// branch, a mutation asking the table first is invisible from argv, so the sequence is pinned where
// it is written -- each marker below is one branch of main(), in the order main() asks them.
test("main() asks the _priv branch before the command table, the menu and unknown-command", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "entry.ts"), "utf8");
  const body = withoutComments(source.slice(source.indexOf("async function main(")));
  let at = -1;
  for (const marker of ['"--version"', '"--help"', "tableLookup(modes", '"_priv"',
    "COMMANDS.has(", "cmdMenu()", "unknownCommand(argv[0])"]) {
    at = body.indexOf(marker, at + 1);
    assert.ok(at >= 0, `main() no longer asks ${marker} in that order`);
  }
});

test("the hidden-mode names entry dispatches are the paths table's, and share none with a command", () => {
  const declared = [];
  for (const [name, spec] of Object.entries(mcr.__test.HIDDEN_MODES)) {
    declared.push(name);
    if (spec.basename !== null) declared.push(spec.basename);
  }
  assert.deepEqual(Object.keys(mcr.__test.modes).sort(), declared.sort());
  // A name on both tables would make the order of those two lookups observable; today none is.
  assert.deepEqual(
    Object.keys(mcr.__test.modes).filter((name) =>
      mcr.__test.commandNames.includes(name),
    ),
    [],
  );
});

test("a hidden mode answers argv[0] before the command table is consulted", (t) => {
  const result = runCli(["admin"], { env: offlineEnv(t) });

  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, ADMIN_USAGE);
  assert.doesNotMatch(result.stderr, /unknown command/);
});

// The artifact run under a service-bin name: argv[1]'s basename names a mode, and that mode wins
// over argv[0], which here is a command name and, below, another mode's name.
function runAs(t, launcher, argv) {
  const file = path.join(tempDir(t, "mcr-launcher-"), launcher);
  fs.copyFileSync(CLI, file);
  fs.chmodSync(file, 0o755);
  return spawnSync(process.execPath, [file, ...argv], {
    encoding: "utf8",
    env: definedEnv(offlineEnv(t)),
    timeout: 20000,
  });
}

test("the launcher's own basename is checked before argv[0] as a mode or a command", (t) => {
  const status = runAs(t, "mcr-admin", ["status"]);
  assert.equal(status.status, 2, status.stderr);
  assert.match(status.stderr, ADMIN_USAGE, "the admin block, not `mcr status`");
  assert.equal(status.stdout, "", "the CLI `status` command never ran");

  const router = runAs(t, "mcr-admin", ["router"]);
  assert.equal(router.status, 2, router.stderr);
  assert.match(router.stderr, ADMIN_USAGE, "admin answered, not the router mode");

  const userRouter = runAs(t, "router-wrapper", ["user-router"]);
  assert.equal(userRouter.status, mcr.__test.EXIT_UNAVAILABLE, userRouter.stderr);
  assert.match(userRouter.stderr, /missing-secrets\.env is missing/);
});

test("no arguments opens the menu, so an empty argv never reaches unknown-command", (t) => {
  const result = runCli([], { env: offlineEnv(t) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "", "the menu branch comes before the usage block");
  assert.equal(result.stdout.split("\n")[0], `mcr ${mcr.MCR_VERSION}`);
});

test("an unknown name is the last resort: its own line, then the usage block, exit 2", (t) => {
  const result = runCli(["definitely-not-a-command"], { env: offlineEnv(t) });

  assert.equal(result.status, 2);
  assert.equal(
    result.stderr.split("\n")[0],
    "mcr: unknown command: definitely-not-a-command",
  );
  assert.match(
    result.stderr,
    /^usage: mcr \[--version\] \[--help\] <command> \[options\]$/m,
  );
});

// --- the same branch as root, which no CLI run on a developer machine can reach ---

async function privExit(t, argv, euid) {
  const printed = [];
  t.mock.method(process, "geteuid", () => euid);
  t.mock.method(process.stderr, "write", (chunk) => {
    printed.push(String(chunk));
    return true;
  });
  let err;
  try {
    await mcr.__test.runPriv(argv);
  } catch (thrown) {
    err = thrown;
  }
  assert.ok(err instanceof mcr.McrExit, String(err));
  return { err, printed: printed.join("") };
}

test("_priv as root prints the table's own refusal for a subcommand it does not have", async (t) => {
  const { err, printed } = await privExit(t, ["bogus"], 0);

  assert.equal(err.code, 1);
  assert.equal(err.message, "unknown _priv subcommand: bogus");
  assert.equal(printed, "mcr: unknown _priv subcommand: bogus\n");

  // Every token after `_priv` is named, exactly as the inline branch spelled it before.
  const rest = await privExit(t, ["bogus", "extra"], 0);
  assert.equal(rest.err.message, "unknown _priv subcommand: bogus extra");
});

test("_priv as root names no subcommand at all for an empty argv", async (t) => {
  const { err } = await privExit(t, [], 0);

  assert.equal(err.code, 1);
  assert.equal(err.message, "unknown _priv subcommand: ");
});

test("_priv keeps its root check ahead of the table", async (t) => {
  // Including the one name the table has: with the check dropped this argv reaches the helper's
  // own requireRoot and says `run mcr install-server as root` instead, which fails this test.
  for (const argv of [[], ["bogus"], ["install-server"]]) {
    const { err, printed } = await privExit(t, argv, 1000);
    assert.equal(err.code, 1, argv.join(" "));
    assert.equal(
      err.message,
      "_priv is internal to the root-owned helper; run: mcr install-server",
      argv.join(" "),
    );
    assert.equal(printed, PRIV_REFUSAL, argv.join(" "));
  }
});

test("the _priv table names exactly the entry the root-owned helper dispatches", () => {
  assert.deepEqual(Object.keys(mcr.__test.PRIV_COMMANDS), ["install-server"]);
  assert.equal(
    mcr.__test.PRIV_COMMANDS["install-server"],
    mcr.__test.privInstallServer,
  );
});

// --- the interactive-add rule, spelled once (addArgsEmpty, src/add.ts) ---

const ADD_RULE_CASES = [
  {
    name: "mcr add with no arguments is the interactive form",
    argv: ["add"],
    stdin: "",
    status: 1,
    stdout: "Server name: ",
    stderr: "mcr: no input: run this command in a terminal\n",
  },
  {
    name: "mcr add with a name and no target is the flag form",
    argv: ["add", "demo"],
    status: 2,
    stdout: "",
    stderr: ADD_TARGET_USAGE,
  },
  {
    name: "a lone --env is not the interactive form",
    argv: ["add", "--env", "FOO"],
    status: 2,
    stdout: "",
    stderr: ADD_TARGET_USAGE,
  },
  {
    name: "a lone --description is not the interactive form",
    argv: ["add", "--description", "x"],
    status: 2,
    stdout: "",
    stderr: ADD_TARGET_USAGE,
  },
  {
    name: "a lone --header is not the interactive form",
    argv: ["add", "--header", "A: b"],
    status: 2,
    stdout: "",
    stderr: ADD_TARGET_USAGE,
  },
];

for (const c of ADD_RULE_CASES) {
  test(c.name, (t) => {
    const result = runCli(c.argv, { env: offlineEnv(t), input: c.stdin });

    assert.equal(result.status, c.status, result.stderr);
    assert.equal(result.stdout, c.stdout, c.name);
    assert.equal(result.stderr, c.stderr, c.name);
    // The flag form never opens the terminal prompts.
    assert.doesNotMatch(result.stdout, /Description \(shown to the model\)/);
  });
}

test("mcr add <name> <url> is the flag form: no prompt, and it reaches the bridge", (t) => {
  const result = runCli(
    ["add", "demo", "https://example.test/mcp", "--description", "demo server"],
    { env: offlineEnv(t) },
  );

  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "", result.stdout);
  assert.match(result.stderr, /the bridge is not reachable/);
});

// `add-http` is the admin-side name and `add-stdio` does not exist: neither is a CLI verb, so
// neither can carry a second copy of the rule.
test("add-http and add-stdio are not mcr commands, so the add rule has one caller", (t) => {
  const env = offlineEnv(t);
  for (const argv of [
    ["add-http", "demo", "https://example.test/mcp"],
    ["add-stdio", "demo", "demo-package"],
  ]) {
    const result = runCli(argv, { env });
    assert.equal(result.status, 2, argv.join(" "));
    assert.equal(
      result.stderr.split("\n")[0],
      `mcr: unknown command: ${argv[0]}`,
      argv.join(" "),
    );
  }
});

// The `config` help row is read from the admin table, so the CLI and the daemon cannot drift;
// the three help spellings are the block or the unknown-command refusal, byte for byte.
test("the config help row is the admin table's text and the help spellings agree", (t) => {
  const env = offlineEnv(t);
  const long = runCli(["--help"], { env });
  const short = runCli(["-h"], { env });
  const word = runCli(["help"], { env });

  assert.equal(long.status, 0, long.stderr);
  assert.equal(long.stderr, "");
  assert.equal(short.stdout, long.stdout);
  assert.equal(word.status, 2, word.stderr);
  assert.equal(word.stderr.split("\n")[0], "mcr: unknown command: help");

  const row = long.stdout
    .split("\n")
    .find((line) => line.trimStart().startsWith("mcr config"));
  assert.ok(row, long.stdout);
  // The row's whole description is the table's text: a second spelling in entry would end the
  // row with its own words instead.
  assert.ok(
    row.trim().endsWith(mcr.__test.ADMIN_COMMAND_SPECS.config.text),
    `${row} is not the admin table's text`,
  );
});
