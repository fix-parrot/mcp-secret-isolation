"use strict";

// The CLI surface: status, list, the flag parser and the command table. The add flow (add.test.js),
// `mcr config` (config-cli.test.js) and the bridge protocol helpers (bridge.test.js) have their own.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { test } = require("node:test");
const {
  CLI,
  demoServer,
  mcr,
  offlineEnv,
  runCli,
  stubBridge,
  withBridge,
  writeUserConfig,
} = require("./helpers");
const { spawnNode } = require("./support");

// Every command the CLI dispatches checks its positionals before the handler runs: an extra token
// exits 2 instead of being dropped. The names come from the table the dispatch itself reads, so a
// new forwarded command is covered without a second list; the pin test below asserts that set.
const FORWARDED_ARITY_NAMES = Object.entries(mcr.__test.ADMIN_COMMAND_SPECS)
  .filter(([name, spec]) => spec.forwards && spec.arity === 1 && name !== "login")
  .map(([name]) => name);

const FORWARDED_ARITY_CASES = FORWARDED_ARITY_NAMES.flatMap((name) => [
  { name: `${name} refuses an extra positional`, args: [name, "demo", "extra"] },
  { name: `${name} requires its name`, args: [name] },
]).concat({ name: "login refuses an extra positional", args: ["login", "a", "b"] });

for (const c of FORWARDED_ARITY_CASES) {
  test(c.name, (t) => {
    const result = runCli(c.args, { env: offlineEnv(t) });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stderr, `mcr: usage: mcr ${c.args[0]} <name>\n`);
  });
}

// `mcr login` with no name is the documented form: the CLI asks the router for the server list, so
// it prints no usage block. Offline that call fails, so the code and the absence are the pin.
test("login without a name reaches the server list without a usage block", (t) => {
  const result = runCli(["login"], { env: offlineEnv(t) });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /bridge/, result.stderr);
  assert.doesNotMatch(result.stderr, /usage:/, result.stderr);
});

// The two commands that answer for a server the human's own user router runs. Neither has OAuth
// state there, so each refuses in its own sentence before anything is launched or streamed: without
// the `logout` literal in cmdSimple that case would die on the missing launcher instead.
const USER_ROUTER_REFUSALS = [
  { command: ["logout", "demo"], refusal: "has no OAuth tokens" },
  { command: ["login", "demo"], refusal: "has no OAuth login" },
];

for (const entry of USER_ROUTER_REFUSALS) {
  test(`${entry.command[0]} of a user-router server says it ${entry.refusal}`, (t) => {
    const env = offlineEnv(t);
    writeUserConfig(env.HOME, { mcpServers: { demo: demoServer() } });

    const result = runCli(entry.command, { env });

    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, `mcr: demo runs in the user router and ${entry.refusal}\n`);
  });
}

test("status prints the version header first", (t) => {
  const result = runCli(["status"], { env: offlineEnv(t) });

  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split("\n");
  assert.equal(lines[0], `mcr ${mcr.MCR_VERSION}`);
  const trimmed = lines.map((line) => line.trimStart());
  assert.ok(
    trimmed.some((line) => line.startsWith("bridge:  DOWN")),
    result.stdout,
  );
  assert.ok(trimmed.includes("user:    0 server(s) — (none)"), result.stdout);
  assert.ok(trimmed.includes("broker:  not installed"), result.stdout);
});

test("status reports the running bridge and its secrets", async (t) => {
  await withBridge(t, ({ env }) => {
    const result = runCli(["status"], { env });

    assert.equal(result.status, 0, result.stderr);
    const trimmed = result.stdout.split("\n").map((line) => line.trimStart());
    assert.ok(trimmed.includes("bridge:  running"), result.stdout);
    assert.ok(trimmed.includes("secure:  0 server(s) — (none)"), result.stdout);
    assert.ok(trimmed.includes("secrets: MCR_SEED_KEY"), result.stdout);
    assert.ok(trimmed.includes("broker:  not installed"), result.stdout);
  });
});

test("status exits 141 without a stack trace when the reader closes the pipe", async (t) => {
  // The delayed reply keeps status between two writes: the reader is gone before the next line reaches stdout.
  const reply = `{"mcpServers":{}}\n${mcr.__test.formatExitTrailer(0)}`;
  const bridge = await stubBridge(t, reply, { delay: 500 });
  const { child, stderr } = spawnNode(t, [CLI, "status"], {
    env: { ...offlineEnv(t), ...bridge.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  const reader = readline.createInterface({ input: child.stdout });
  const first = await new Promise((resolve) => reader.once("line", resolve));
  reader.close();
  child.stdout.destroy();

  const result = await closed;
  assert.equal(first, `mcr ${mcr.MCR_VERSION}`);
  assert.equal(result.signal, null);
  assert.equal(result.code, 141, stderr());
  assert.equal(stderr(), "");
});

test("list shows the user router section", (t) => {
  const env = offlineEnv(t);
  writeUserConfig(env.HOME, {
    mcpServers: { demo: demoServer({ args: ["-y", "demo"] }) },
  });

  const result = runCli(["list"], { env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /User router \(human domain, no secrets\):/);
  const line = result.stdout
    .split("\n")
    .find((candidate) => candidate.includes("demo server"));
  assert.ok(line, result.stdout);
  // The two columns: the name after the section indent, the description after the 22-wide name
  // column, as main's own alignment assertion pinned.
  assert.equal(line.indexOf("demo"), 2);
  assert.equal(line.indexOf("demo server"), 25);
  assert.equal(line, `  ${"demo".padEnd(22)} demo server`);
});

// The isolation lists in AGENTS.md, pinned to the command tables: every command core knows must be
// on the side its flags (or its credential write) say, and every CLI-only command must have a side
// named here, so a new command cannot be left out of the rules an agent follows.
const AGENTS_READ_ONLY = [
  "doctor",
  "list",
  "config",
  "status",
  "tools",
  "get",
  "broker status",
];
const AGENTS_WRITING = [
  "install",
  "install-server",
  "upgrade",
  "secret",
  "add",
  "remove",
  "enable",
  "disable",
  "login",
  "logout",
  "broker install",
  "broker restart",
  "broker uninstall",
];

// Core's changesConfig answers a narrower question (does the command rewrite the router config), so
// these write elsewhere: secrets.env and the client's token store.
const WRITES_OUTSIDE_CONFIG = new Set(["secret", "login", "logout"]);

// The commands whose side core's table cannot decide: the top-level verbs. A broker verb is
// classified from BROKER_VERBS in the loop below, so listing one here would only go stale.
const CLI_ONLY_SIDES = new Map([
  ["status", "read-only"],
  ["doctor", "read-only"],
  ["install", "writing"],
  ["install-server", "writing"],
  ["upgrade", "writing"],
  ["add", "writing"],
]);

test("AGENTS.md names every command on the side its table entry says", () => {
  const agents = fs.readFileSync(
    path.join(__dirname, "..", "AGENTS.md"),
    "utf8",
  );
  const bullet = (marker, end) => {
    const start = agents.indexOf(marker);
    assert.ok(start >= 0, marker);
    const text = agents.slice(start, agents.indexOf(end, start));
    return [...text.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1])
      .filter((name) => name !== "mcr");
  };
  const readOnly = bullet(
    "runs only the read-only `mcr` commands:",
    "Every command that writes",
  );
  const writing = bullet("Every command that writes", "is the human's");

  // The side AGENTS.md names for a command, and the one assertion that says it is the side the
  // table says: both loops and the CLI-only branch below share them.
  const sideOf = (name) =>
    readOnly.includes(name)
      ? "read-only"
      : writing.includes(name)
        ? "writing"
        : "unlisted";
  const assertSide = (name, expected, message = name) =>
    assert.equal(sideOf(name), expected, message);

  assert.deepEqual(readOnly, AGENTS_READ_ONLY);
  assert.deepEqual(writing, AGENTS_WRITING);
  // A command cannot be on both sides.
  assert.deepEqual(
    readOnly.filter((name) => writing.includes(name)),
    [],
  );

  // The broker verbs, from the same table the dispatch uses: no blanket skip, so a new verb (a
  // writing `broker purge`, say) must be classified here AND named in AGENTS.md.
  for (const [verb, spec] of Object.entries(mcr.__test.BROKER_VERBS)) {
    assertSide(`broker ${verb}`, spec.writes ? "writing" : "read-only");
  }

  for (const name of mcr.__test.commandNames) {
    if (name === "broker") continue; // its verbs are pinned above
    if (Object.hasOwn(mcr.__test.ADMIN_COMMAND_SPECS, name)) {
      const spec = mcr.__test.ADMIN_COMMAND_SPECS[name];
      const writes = spec.changesConfig || WRITES_OUTSIDE_CONFIG.has(name);
      assertSide(name, writes ? "writing" : "read-only");
      continue;
    }
    const side = CLI_ONLY_SIDES.get(name);
    assert.ok(side !== undefined, `no side is pinned for ${name}`);
    assertSide(name, side, `AGENTS.md does not list ${name} as ${side}`);
  }
  // The admin-only names are not `mcr` commands, so they are on neither list.
  for (const name of ["add-http", "secrets"]) {
    assert.ok(!readOnly.includes(name) && !writing.includes(name), name);
  }
});

test("the menu's toggle row is derived from the toggle actions", () => {
  const actions = [...mcr.__test.ROUTER_CONFIG_CHANGE_COMMANDS].filter((name) =>
    mcr.__test.ROUTER_NAMED_COMMANDS.has(name),
  );
  const label = mcr.__test.TOGGLE_MENU_LABEL;

  assert.equal(label, "Remove / enable / disable a server");
  // A new toggle action must reach the label; a hard-coded one would name only the old rows.
  for (const action of actions) {
    // The first action is capitalized in the label; every other one is spelled as the table does.
    const word = action.charAt(0).toUpperCase() + action.slice(1);
    assert.ok(
      label.includes(word) || label.includes(action),
      `${action} is missing from "${label}"`,
    );
  }
});

test("an unknown flag exits 2 instead of running the command", (t) => {
  const env = offlineEnv(t);
  for (const args of [
    ["status", "--deeep"],
    ["list", "--user"],
    ["config", "--users"],
    ["doctor", "--deeper"],
    ["upgrade", "--checks"],
  ]) {
    const result = runCli(args, { env });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /Unknown option/, args.join(" "));
  }
});

test("mcr install rejects an extra positional", (t) => {
  const result = runCli(["install", "extra"], { env: offlineEnv(t) });

  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Unexpected argument 'extra'/);
  assert.match(result.stderr, /does not take positional arguments/);
});

test("the router command table derives the named and config-change sets", () => {
  const { ROUTER_NAMED_COMMANDS, ROUTER_CONFIG_CHANGE_COMMANDS } = mcr.__test;

  // Both sets against explicit lists, so adding a router command must be acknowledged here.
  assert.deepEqual([...ROUTER_NAMED_COMMANDS].sort(), [
    "disable",
    "enable",
    "get",
    "login",
    "logout",
    "remove",
    "tools",
  ]);
  assert.deepEqual(
    [...ROUTER_CONFIG_CHANGE_COMMANDS].sort(),
    ["add-http", "disable", "enable", "remove"],
  );
  // The generated names: the table's router commands, login aside — its 0..1 form has the two explicit cases above.
  assert.deepEqual([...FORWARDED_ARITY_NAMES].sort(), [...ROUTER_NAMED_COMMANDS].filter((name) => name !== "login").sort());
});

test("every command answers --help before it reads a positional", () => {
  for (const command of ["login", "secret", "list", "remove"]) {
    const result = runCli([command, "--help"]);
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.match(result.stdout, /^usage: mcr /, command);
  }
});
