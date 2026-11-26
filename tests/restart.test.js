"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureReturn,
  mcr,
  offlineEnv,
  runCli,
  stubExecutable,
  tempDir,
  useEnv,
  useRefusingSudo,
} = require("./helpers");

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(value) {
  return String(value).padStart(2, "0");
}

// The `lstart` field of `ps`: `Fri Nov 27 15:30:01 2026`, with the day of the month padded by a space, not a zero.
function lstart(date) {
  const day = String(date.getDate()).padStart(2, " ");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${DAYS[date.getDay()]} ${MONTHS[date.getMonth()]} ${day} ${time} ${date.getFullYear()}`;
}

// The service router command line, built from the same helpers the probe uses, so the MCR_SERVICE_* overrides are exercised.
function serviceRouterCmd(mode = "router") {
  return `${mcr.__test.serviceNodePath()} ${mcr.__test.serviceMcrPath()} ${mode}`;
}

// A `ps` line for a router that started at `date`. The text is spelled by lstart(), the formatter
// the parseStart case pins, so a fixture here cannot drift from what the parser accepts.
function routerLineAt(date) {
  return `   ${lstart(date)} ${serviceRouterCmd()}`;
}

// A router process that started `secondsAgo` seconds ago.
function routerLine(secondsAgo) {
  return routerLineAt(new Date(Date.now() - secondsAgo * 1000));
}

// Install a `ps` first on PATH, for the process under test and, through the returned PATH, for a
// CLI child. `lines` are the `ps` output lines it prints; `before` runs first, for the case that
// records the environment ps was called with. The test machine has no router of the fake age, and a
// line one second ago is what a just-restarted client leaves.
function stubPs(t, lines = [], { before = [] } = {}) {
  const echo = lines.map((line) => `printf "%s\\n" ${JSON.stringify(line)}`);
  const { PATH } = stubExecutable(t, "ps", [...before, ...echo]);
  useEnv(t, { PATH });
  return { PATH };
}

// A marker in its own temp dir, set as the override the CLI child reads.
function markerFile(t) {
  const file = path.join(tempDir(t, "mcr-marker-"), "pending-restart.json");
  useEnv(t, { MCR_PENDING_RESTART: file });
  return file;
}

function writeMarker(t, at, file = markerFile(t)) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ at, reason: "config", detail: "lupa" })}\n`,
  );
  return file;
}

test("parseStart reads the ps lstart format", () => {
  const { parseStart } = mcr.__test;

  assert.equal(lstart(new Date(2026, 10, 7, 15, 30, 1)), "Sat Nov  7 15:30:01 2026");
  assert.equal(
    parseStart("Fri Nov 27 15:30:01 2026"),
    new Date(2026, 10, 27, 15, 30, 1).getTime(),
  );
  assert.equal(
    parseStart("Sat Nov  7 15:30:01 2026"),
    new Date(2026, 10, 7, 15, 30, 1).getTime(),
  );
  assert.equal(parseStart("not a date"), null);
  assert.equal(parseStart(""), null);
});

test("isRouterCommand matches routers and misses the CLI", () => {
  const { installedCli, isRouterCommand, launcherUserRouter, routerCommandMatchers } = mcr.__test;

  // The two shapes a live router shows, spelled from the mode and the launcher the table does not
  // build, so a drifted matcher fails here instead of matching itself.
  const expected = [
    `${mcr.__test.serviceMcrPath()} ${mcr.__test.SERVICE_ROUTER_MODE}`,
    `${installedCli()} user-router`,
  ];
  assert.deepEqual(routerCommandMatchers(), expected);
  for (const shape of expected) {
    assert.equal(isRouterCommand(`/usr/bin/node ${shape} --flag`), true, shape);
  }
  assert.equal(isRouterCommand(serviceRouterCmd()), true);
  assert.equal(isRouterCommand(`node ${installedCli()} user-router`), true);
  assert.equal(isRouterCommand(`${installedCli()} status`), false);
  assert.equal(isRouterCommand(serviceRouterCmd("admin list")), false);
  assert.ok(launcherUserRouter().endsWith("mcr-user-router"));
});

test("the user-router matcher is the mode the launcher runs", () => {
  const text = mcr.__test.launcherScript("mcr-user-router");
  const matcher = mcr.__test
    .routerCommandMatchers()
    .find((shape) => shape.endsWith("user-router"));
  const mode = matcher.split(" ").at(-1);
  assert.ok(text.includes(`" ${mode} "$@"`), text);
});

test("isRouterCommand follows the service path overrides", (t) => {
  const home = tempDir(t, "mcr-service-");
  const serviceMcr = path.join(home, "custom", "mcr");
  useEnv(t, {
    MCR_SERVICE_HOME: home,
    MCR_SERVICE_MCR: serviceMcr,
  });

  assert.equal(mcr.__test.serviceMcrPath(), serviceMcr);
  assert.equal(mcr.__test.isRouterCommand(serviceRouterCmd()), true);
});

test("markClientRestart writes the marker and prints the hint", (t) => {
  const file = markerFile(t);

  const printed = captureReturn(() =>
    mcr.__test.markClientRestart("config", "lupa"),
  );

  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(value.reason, "config");
  assert.equal(value.detail, "lupa");
  assert.ok(Number.isFinite(value.at));
  assert.match(printed.stdout, /restart your MCP client/);
  assert.match(printed.stdout, /configuration/);

  assert.deepEqual(mcr.__test.readRestartMarker(), value);
});

test("readRestartMarker rejects a broken file", (t) => {
  const file = markerFile(t);
  const rows = [
    ["not json", /cannot parse the pending client restart marker/],
    ['{"at":"now","reason":"config","detail":"x"}', /the pending client restart marker is malformed/],
    ['{"at":1,"reason":"other","detail":"x"}', /the pending client restart marker is malformed/],
    // JSON that parses to an array or a scalar: restart.ts's sentence, not the reader's.
    ["[1,2]", /the pending client restart marker is malformed/],
    ["42", /the pending client restart marker is malformed/],
  ];
  for (const [text, warning] of rows) {
    fs.writeFileSync(file, text);
    const parsed = captureReturn(() => mcr.__test.readRestartMarker());
    assert.equal(parsed.value, null, text);
    assert.match(parsed.stderr, warning, text);
    assert.equal(fs.existsSync(file), false, text);
  }
});

test("pendingClientRestart keeps the marker while a stale router runs", (t) => {
  const file = markerFile(t);
  mcr.__test.markClientRestart("secrets", "TOKENGUARD_API_KEY");

  const seen = [];
  const pending = mcr.__test.pendingClientRestart((since) => {
    seen.push(since);
    return 2;
  });

  assert.ok(pending !== null);
  assert.equal(pending.reason, "secrets");
  assert.equal(pending.detail, "TOKENGUARD_API_KEY");
  assert.deepEqual(seen, [pending.at]);
  assert.ok(fs.existsSync(file));
});

test("pendingClientRestart clears the marker when no stale router is left", (t) => {
  const file = markerFile(t);
  mcr.__test.markClientRestart("config", "lupa");

  assert.equal(mcr.__test.pendingClientRestart(() => 0), null);
  assert.equal(fs.existsSync(file), false);
});

const STALE_ROUTER_CASES = [
  {
    name: "staleRouterCount counts a router older than the change",
    line: () => routerLine(300),
    change: () => Date.now(),
    expected: 1,
  },
  {
    name: "staleRouterCount ignores a router that started after the change",
    line: () => routerLine(2),
    change: () => Date.now() - 4000,
    expected: 0,
  },
  {
    name: "staleRouterCount counts a router that started just before the change",
    line: () => routerLine(2),
    change: () => Date.now() - 1000,
    expected: 1,
  },
  {
    name: "staleRouterCount counts a router in the change's own second",
    line: () => routerLineAt(new Date(2026, 10, 7, 15, 30, 1)),
    change: () => new Date(2026, 10, 7, 15, 30, 1).getTime(),
    expected: 1,
  },
  {
    name: "staleRouterCount ignores a router in the next second",
    line: () => routerLineAt(new Date(2026, 10, 7, 15, 30, 2)),
    change: () => new Date(2026, 10, 7, 15, 30, 1).getTime(),
    expected: 0,
  },
];

for (const c of STALE_ROUTER_CASES) {
  test(c.name, (t) => {
    stubPs(t, [c.line()]);

    assert.equal(mcr.__test.staleRouterCount(c.change()), c.expected);
  });
}

test("staleRouterCount runs ps in the C locale", (t) => {
  const seen = path.join(tempDir(t), "locale");
  stubPs(t, [routerLine(300)], {
    before: [`printf '%s' "$LC_ALL" > ${JSON.stringify(seen)}`],
  });

  assert.equal(mcr.__test.staleRouterCount(Date.now()), 1);
  assert.equal(fs.readFileSync(seen, "utf8"), "C");
});

test("pendingClientRestart clears a marker older than the router", (t) => {
  const file = writeMarker(t, Date.now() - 4000);
  stubPs(t, [routerLine(2)]);

  assert.equal(mcr.__test.pendingClientRestart(), null);
  assert.equal(fs.existsSync(file), false);
});

test("staleRouterCount returns null when ps fails", (t) => {
  stubPs(t, [], { before: ["exit 1"] });

  assert.equal(mcr.__test.staleRouterCount(Date.now()), null);
});

test("listProcessLines returns null when ps cannot spawn", (t) => {
  useEnv(t, { PATH: tempDir(t, "mcr-empty-path-") });

  assert.equal(mcr.__test.listProcessLines(), null);
  assert.equal(mcr.__test.staleRouterCount(Date.now()), null);
});

test("listProcessLines returns null when ps hangs past its timeout", (t) => {
  stubPs(t, [], { before: ["sleep 30"] });

  const started = Date.now();
  assert.equal(mcr.__test.listProcessLines(1), null);
  assert.ok(Date.now() - started < 10_000, "the probe must bound the wait");
});

test("pendingClientRestart keeps the marker when ps cannot answer", (t) => {
  markerFile(t);
  mcr.__test.markClientRestart("config", "lupa");

  assert.ok(mcr.__test.pendingClientRestart(() => null) !== null);
});

test("mcr add records a pending client restart", (t) => {
  const env = offlineEnv(t);
  const file = path.join(env.HOME, "pending-restart.json");

  const result = runCli(["add", "qa-local", "--description", "qa", "/bin/cat"], {
    env: { ...env, MCR_PENDING_RESTART: file },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /restart your MCP client/);
  const marker = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(marker.reason, "config");
  assert.equal(marker.detail, "qa-local");
});

// A marker where the CLI child resolves it: under the child's own HOME, without an override;
// writeMarker creates the parent directory.
function homeMarker(t, env, at) {
  return writeMarker(t, at, mcr.__test.restartMarkerFile(env.HOME));
}

// The fixture the status and doctor cases share: an offline tree, a marker and a stale router.
// The parent needs the service overrides because the probe builds the router command line itself.
// `routerAge` is the running router's age in seconds; `markerInHome` puts the marker under HOME.
function pendingRestartFixture(t, { at = Date.now(), routerAge = 300, markerInHome = false } = {}) {
  const env = offlineEnv(t);
  useEnv(t, { MCR_SERVICE_HOME: env.MCR_SERVICE_HOME });
  const file = markerInHome ? homeMarker(t, env, at) : writeMarker(t, at);
  const ps = stubPs(t, [routerLine(routerAge)]);
  const marker = markerInHome ? null : { MCR_PENDING_RESTART: file };
  return { env: { ...env, ...ps, ...marker }, file };
}

const PENDING_CASES = [
  {
    name: "status reports a pending client restart",
    command: "status",
    status: 0,
    stdout: [
      /pending: configuration for lupa changed at \d\d:\d\d; restart your MCP client/,
    ],
  },
  {
    name: "doctor reports a pending client restart",
    command: "doctor",
    status: 1,
    stdout: [
      /FAIL the running routers use the current configuration and secrets/,
      /fix: configuration for lupa changed at/,
    ],
  },
];

for (const c of PENDING_CASES) {
  test(c.name, (t) => {
    useRefusingSudo(t);
    const { env } = pendingRestartFixture(t);

    const result = runCli([c.command], { env });

    assert.equal(result.status, c.status, result.stderr);
    for (const pattern of c.stdout) assert.match(result.stdout, pattern);
  });
}

test("doctor clears the marker when the routers started after the change", (t) => {
  useRefusingSudo(t);
  const { env, file } = pendingRestartFixture(t, {
    at: Date.now() - 60_000,
    routerAge: 1,
    markerInHome: true,
  });

  const result = runCli(["doctor"], { env });

  assert.doesNotMatch(
    result.stdout,
    /FAIL the running routers use the current configuration and secrets/,
  );
  assert.ok(!fs.existsSync(file) && file.startsWith(env.HOME), "the child cleared the marker under its own HOME");
});
