"use strict";

// The `mcr upgrade` release rows: one CLI run per state of the release channel and of the recorded
// pin. npm and the release channel are stubs the run cannot route around: every spawn lands in a
// log, and the row compares it with what it expects, so extra fetching, staging or installing goes
// red by name. src/upgrade.ts holds the inlined release comparisons and the npm-is-ahead reading.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { CLI_TIMEOUT_MS, mcr, offlineEnv, runCli, writeShellStub } = require("./helpers");
const { loggedCalls } = require("./support");

const RELEASE_URL = mcr.__test.MCR_TARBALL_URL;
const TARBALL = mcr.__test.MCR_ASSET;
const REPO = mcr.__test.ROUTER_REPO;
const DEFAULT_PIN = mcr.__test.DEFAULT_ROUTER_VERSION;
const SELF = mcr.MCR_VERSION;

// Versions relative to the pins the artifact carries, so a pin bump moves the table with it.
function newerThan(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor + 1}.${patch}`;
}

function olderThan(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return patch > 0 ? `${major}.${minor}.${patch - 1}` : `${major}.${minor - 1}.9`;
}

const NEWER_RELEASE = newerThan(SELF);
const OLDER_RELEASE = olderThan(SELF);
// A leading zero is the same version in another spelling, and must still read as a move.
const SAME_RELEASE_OTHER_SPELLING = `0${SELF}`;
const PIN_AHEAD = newerThan(DEFAULT_PIN);
const PIN_BEHIND = olderThan(DEFAULT_PIN);
const PIN_OTHER_SPELLING = `0${DEFAULT_PIN}`;

const DOWNLOADING = `   downloading ${RELEASE_URL}`;
// The two paths word the same verdict differently: `--check` reports through reportUpgrade, the run
// that may install reports through info.
const CHECK_UP_TO_DATE = `mcr: ${SELF} (up to date)`;
const RUN_UP_TO_DATE = `   mcr ${SELF} (up to date)`;
const SELF_NOT_REACHABLE = `mcr: ${SELF} (release not reachable)`;
const routerPlan = (from, to) => `mcp-compress-router: ${from} -> ${to}`;
const NOTES = (from, to) => `release notes: ${REPO}/compare/v${from}...v${to}`;

// `@HOME@` in an expected line stands for the run's HOME; the loop expands it, so no literal path.
const APPLIED = [
  `   pinned version recorded in ${mcr.__test.versionFile("@HOME@")}`,
  "   user router reads the pin at runtime",
  "Done. Restart OpenChamber (or reconnect MCP) to pick up the new router.",
];

// The npm stub answers the two calls an upgrade makes; the row's npm-log equality is the guard, the
// refusal below defence-in-depth, the watchdog a stub's own bound, runCli's timeout the row's.
const STUB_NPM = [
  "( sleep 20; pkill -9 -P $$; kill -9 $$ ) >/dev/null 2>&1 & watcher=$!; trap 'kill $watcher' EXIT",
  'if [ "$1" = view ]; then',
  '  printf \'%s\\n\' "$STUB_NPM_LATEST"',
  "  exit 0",
  "fi",
  'if [ "$1" = install ]; then',
  '  if [ "$STUB_NPM_INSTALL_EXIT" != 0 ]; then',
  '    echo "npm died (test stub)" >&2',
  '    exit "$STUB_NPM_INSTALL_EXIT"',
  "  fi",
  "  prev=;",
  "  prefix=;",
  '  for a in "$@"; do',
  '    if [ "$prev" = --prefix ]; then prefix="$a"; fi',
  '    prev="$a"',
  "  done",
  '  if [ -n "$prefix" ]; then "$STUB_NPM_NODE" "$STUB_NPM_STAGE" "$prefix"; fi',
  "  exit 0",
  "fi",
  'echo "npm: unexpected test arguments: $*" >&2',
  "exit 9",
];

// What the stub stages the way npm would: the program the self-install runs, which reports its
// arguments, waits out `STUB_CLI_HANG` when set, and exits with the code the case asks for.
const STAGE_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const pkg = path.join(process.argv[2], \"node_modules\", \"@fix-parrot\", \"mcr\");",
  "fs.mkdirSync(pkg, { recursive: true });",
  "fs.writeFileSync(",
  "  path.join(pkg, \"mcr\"),",
  "  'console.log(\"release copy: \" + process.argv.slice(2).join(\" \"));' +",
  "  'if (process.env.STUB_CLI_HANG) { const a = new Int32Array(new SharedArrayBuffer(4));' +",
  "    ' Atomics.wait(a, 0, 0, +process.env.STUB_CLI_HANG); }\\n' +",
  '    "\\nprocess.exit(Number(process.env.STUB_CLI_EXIT || 0));\\n",',
  "  { mode: 0o755 },",
  ");",
  "fs.writeFileSync(",
  "  path.join(pkg, \"package.json\"),",
  '  JSON.stringify({ version: process.env.STUB_NPM_RELEASE }),',
  ");",
].join("\n");

// The release channel; the row's fetch-log equality is the guard, this throw defence-in-depth.
const FETCH_STUB = [
  'const fs = require("node:fs");',
  "globalThis.fetch = async (url) => {",
  "  const text = String(url);",
  '  fs.appendFileSync(process.env.STUB_FETCH_LOG, text + "\\n");',
  "  if (text !== process.env.STUB_RELEASE_URL) {",
  '    throw new Error("unexpected fetch: " + text);',
  "  }",
  '  if (process.env.STUB_RELEASE_THROW === "1") {',
  '    throw new Error("release channel is down (test stub)");',
  "  }",
  '  return new Response("release bytes (test stub)", { status: 200 });',
  "};",
];

function releaseEnv(t, c) {
  const npm = writeShellStub(t, "npm", STUB_NPM);
  const stage = path.join(npm.dir, "stage.cjs");
  fs.writeFileSync(stage, `${STAGE_SCRIPT}\n`);
  const sudo = writeShellStub(t, "sudo", ["exit 0"]);
  fs.writeFileSync(sudo.log, ""); // exists before the first call, so a row can assert nothing ran
  const fetchStub = path.join(npm.dir, "fetch.cjs");
  fs.writeFileSync(fetchStub, `${FETCH_STUB.join("\n")}\n`);
  const fetchLog = path.join(npm.dir, "fetch.log");
  fs.writeFileSync(fetchLog, "");
  const env = offlineEnv(t, {
    PATH: `${npm.dir}:${sudo.dir}:${process.env.PATH}`,
    STUB_NPM_LATEST: c.latest,
    STUB_NPM_RELEASE: c.release === "throw" ? SELF : c.release,
    STUB_NPM_INSTALL_EXIT: String(c.installExit ?? 0),
    STUB_NPM_NODE: process.execPath,
    STUB_NPM_STAGE: stage,
    STUB_CLI_EXIT: String(c.cliExit ?? 0),
    STUB_CLI_HANG: String(c.cliHang ?? ""),
    STUB_RELEASE_URL: RELEASE_URL,
    STUB_RELEASE_THROW: c.release === "throw" ? "1" : "0",
    STUB_FETCH_LOG: fetchLog,
    NODE_OPTIONS: `--require=${fetchStub}`,
  });
  if (c.service) {
    const plist = path.join(env.HOME, "dev.mcr.bridge.plist");
    fs.writeFileSync(plist, "");
    env.MCR_BRIDGE_PLIST = plist;
  }
  if (c.pin !== undefined) {
    fs.mkdirSync(path.dirname(mcr.__test.versionFile(env.HOME)), { recursive: true });
    fs.writeFileSync(mcr.__test.versionFile(env.HOME), `${c.pin}\n`);
  }
  return { env, npmLog: npm.log, sudoLog: sudo.log, home: env.HOME, fetchLog };
}

// Each npm spawn becomes a short label, so an unexpected call shows in the diff, not in a count.
const SPAWNS = {
  stage: `^install --prefix \\S+ --omit=dev --no-audit --no-fund \\S+/${TARBALL}$`,
  view: "^view mcp-compress-router version$",
};

function labelSpawn(line) {
  for (const [name, pattern] of Object.entries(SPAWNS)) {
    if (new RegExp(pattern).test(line)) return name;
  }
  return line;
}

const RELEASE_ROWS = [
  {
    name: "release row: --check reports a newer release and a pin behind npm",
    release: NEWER_RELEASE,
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [DOWNLOADING, `mcr: ${SELF} -> ${NEWER_RELEASE}`, routerPlan(PIN_BEHIND, PIN_AHEAD),
      NOTES(PIN_BEHIND, PIN_AHEAD)],
    once: [`mcr: ${SELF} -> ${NEWER_RELEASE}`, routerPlan(PIN_BEHIND, PIN_AHEAD)],
    absent: ["(up to date)", "not reachable", "== upgrading", "Upgrade the router"],
    npm: ["stage", "view"],
    pinAfter: PIN_BEHIND,
  },
  {
    name: "release row: --check calls a release at the pinned version up to date",
    release: SELF,
    latest: DEFAULT_PIN,
    pin: DEFAULT_PIN,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE, `mcp-compress-router: ${DEFAULT_PIN} (up to date)`],
    once: [CHECK_UP_TO_DATE],
    absent: ["-> ", "release notes", "not reachable"],
    npm: ["stage", "view"],
    pinAfter: DEFAULT_PIN,
  },
  {
    name: "release row: --check compares a release that spells the version differently",
    release: SAME_RELEASE_OTHER_SPELLING,
    latest: DEFAULT_PIN,
    pin: PIN_OTHER_SPELLING,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE, routerPlan(PIN_OTHER_SPELLING, DEFAULT_PIN),
      NOTES(PIN_OTHER_SPELLING, DEFAULT_PIN)],
    once: [CHECK_UP_TO_DATE, routerPlan(PIN_OTHER_SPELLING, DEFAULT_PIN)],
    absent: ["is newer than npm latest"],
    npm: ["stage", "view"],
    pinAfter: PIN_OTHER_SPELLING,
  },
  {
    name: "release row: --check ignores a release older than the pinned program",
    release: OLDER_RELEASE,
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE, routerPlan(PIN_BEHIND, PIN_AHEAD),
      NOTES(PIN_BEHIND, PIN_AHEAD)],
    once: [CHECK_UP_TO_DATE],
    absent: [`mcr: ${SELF} -> ${OLDER_RELEASE}`, "== upgrading"],
    npm: ["stage", "view"],
    pinAfter: PIN_BEHIND,
  },
  {
    name: "release row: --check plans the default pin when none is recorded",
    release: OLDER_RELEASE,
    latest: PIN_AHEAD,
    pin: undefined,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE,
      `mcp-compress-router: not installed (latest ${PIN_AHEAD})`,
      NOTES(DEFAULT_PIN, PIN_AHEAD)],
    once: [`mcp-compress-router: not installed (latest ${PIN_AHEAD})`],
    absent: ["no pin recorded", "is newer than npm latest"],
    npm: ["stage", "view"],
    pinAfter: undefined,
  },
  {
    name: "release row: --check plans nothing when npm only equals the default pin",
    release: OLDER_RELEASE,
    latest: DEFAULT_PIN,
    pin: undefined,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE,
      `mcp-compress-router: not installed (latest ${DEFAULT_PIN})`],
    absent: ["release notes", "-> ", "is newer than npm latest"],
    npm: ["stage", "view"],
    pinAfter: undefined,
  },
  {
    name: "release row: --check names a stack that has no pin recorded",
    release: OLDER_RELEASE,
    latest: PIN_AHEAD,
    pin: undefined,
    service: true,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE,
      `mcp-compress-router: no pin recorded, default ${DEFAULT_PIN} (latest ${PIN_AHEAD})`,
      NOTES(DEFAULT_PIN, PIN_AHEAD)],
    absent: ["not installed ("],
    npm: ["stage", "view"],
    pinAfter: undefined,
  },
  {
    name: "release row: --check leaves a pin ahead of npm alone",
    release: OLDER_RELEASE,
    latest: DEFAULT_PIN,
    pin: PIN_AHEAD,
    code: 0,
    out: [DOWNLOADING, CHECK_UP_TO_DATE,
      `mcp-compress-router: ${PIN_AHEAD} is newer than npm latest ${DEFAULT_PIN}; nothing to do`],
    absent: ["release notes", "-> "],
    npm: ["stage", "view"],
    pinAfter: PIN_AHEAD,
  },
  {
    name: "release row: --check upgrades the router when the release channel throws",
    release: "throw",
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [DOWNLOADING, SELF_NOT_REACHABLE, routerPlan(PIN_BEHIND, PIN_AHEAD),
      NOTES(PIN_BEHIND, PIN_AHEAD)],
    once: [SELF_NOT_REACHABLE],
    err: ["cannot check the release: release channel is down (test stub)"],
    absent: ["up to date)", "== upgrading"],
    npm: ["view"],
    pinAfter: PIN_BEHIND,
  },
  {
    name: "release row: --check upgrades the router when npm cannot stage the release",
    release: NEWER_RELEASE,
    installExit: 1,
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [DOWNLOADING, SELF_NOT_REACHABLE, routerPlan(PIN_BEHIND, PIN_AHEAD),
      NOTES(PIN_BEHIND, PIN_AHEAD)],
    once: [SELF_NOT_REACHABLE],
    err: ["cannot check the release: npm install failed: npm died (test stub)"],
    npm: ["stage", "view"],
    pinAfter: PIN_BEHIND,
  },
  {
    name: "release row: a newer release re-execs the staged program and stops there",
    check: false,
    release: NEWER_RELEASE,
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [DOWNLOADING, `== upgrading mcr ${SELF} -> ${NEWER_RELEASE}`,
      "release copy: install", "release copy: upgrade --router-only"],
    once: [`== upgrading mcr ${SELF} -> ${NEWER_RELEASE}`],
    absent: ["mcp-compress-router:", "pinned version recorded", CHECK_UP_TO_DATE],
    npm: ["stage"],
    pinAfter: PIN_BEHIND,
  },
  {
    name: "release row: a staged program that fails to install never runs the router",
    check: false,
    release: NEWER_RELEASE,
    cliExit: 3,
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 3,
    out: [DOWNLOADING, `== upgrading mcr ${SELF} -> ${NEWER_RELEASE}`, "release copy: install"],
    absent: ["release copy: upgrade", "mcp-compress-router:"],
    npm: ["stage"],
    pinAfter: PIN_BEHIND,
  },
  {
    // `runSelfInstall` re-executes the staged program with no product timeout at all, so only the
    // budget this row gives its own child can end the wait.
    name: "release row: a staged program that never answers is bounded by the row's budget",
    check: false,
    release: NEWER_RELEASE,
    latest: PIN_AHEAD,
    cliHang: 20_000,
    timeout: 3_000,
    code: null,
    out: [DOWNLOADING, `== upgrading mcr ${SELF} -> ${NEWER_RELEASE}`, "release copy: install"],
    absent: ["release copy: upgrade", "mcp-compress-router:"],
    npm: ["stage"],
  },
  {
    name: "release row: a release at the pinned version leaves mcr alone and upgrades the router",
    check: false,
    release: SELF,
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [DOWNLOADING, RUN_UP_TO_DATE, routerPlan(PIN_BEHIND, PIN_AHEAD),
      NOTES(PIN_BEHIND, PIN_AHEAD), ...APPLIED],
    once: [RUN_UP_TO_DATE],
    has: [`Upgrade the router to ${PIN_AHEAD}? (y/n) [n]:`],
    absent: ["== upgrading", "keeping mcr", "not reachable", CHECK_UP_TO_DATE],
    npm: ["stage", "view"],
    pinAfter: PIN_AHEAD,
  },
  {
    name: "release row: an unreachable release keeps mcr and still upgrades the router",
    check: false,
    release: "throw",
    latest: PIN_AHEAD,
    pin: PIN_BEHIND,
    code: 0,
    out: [`   keeping mcr ${SELF}`, routerPlan(PIN_BEHIND, PIN_AHEAD),
      NOTES(PIN_BEHIND, PIN_AHEAD), ...APPLIED],
    err: ["cannot check the release: release channel is down (test stub)"],
    absent: ["== upgrading", RUN_UP_TO_DATE, CHECK_UP_TO_DATE],
    npm: ["view"],
    pinAfter: PIN_AHEAD,
  },
];

// The prompt writes no newline, so the line printed after it rides on its tail; the split breaks it.
const PROMPT_BREAK = /\((?:y|n)\/(?:y|n)\) \[(?:y|n)\]: /g;

for (const c of RELEASE_ROWS) {
  test(c.name, { timeout: CLI_TIMEOUT_MS }, (t) => {
    const { env, npmLog, sudoLog, home, fetchLog } = releaseEnv(t, c);
    const args = ["upgrade", ...(c.check === false ? [] : ["--check"])];
    const started = Date.now();
    const result = runCli(args, { env, input: "y\n", timeout: c.timeout ?? CLI_TIMEOUT_MS });

    const printed = result.stdout.replace(PROMPT_BREAK, "\n");
    const where = `${printed}\n--- stderr ---\n${result.stderr}`;
    if (c.timeout !== undefined) {
      assert.equal(result.error?.code, "ETIMEDOUT", `${c.timeout}ms budget never fired\n${where}`);
      assert.equal(result.signal, "SIGTERM", `the row's budget must end the child\n${where}`);
      assert.ok(Date.now() - started < 10_000, `the row waited on the stub\n${where}`);
    }
    assert.equal(result.status, c.code, where);
    assert.equal(result.stderr, (c.err ?? []).map((line) => `mcr: ${line}\n`).join(""), where);
    const lines = printed.split("\n");
    const planned = (c.out ?? []).map((l) => l.replaceAll("@HOME@", home));
    assert.deepEqual(lines.filter((l) => planned.includes(l)), planned, where);
    for (const line of c.once ?? []) {
      assert.equal(lines.filter((l) => l === line.replaceAll("@HOME@", home)).length, 1, where);
    }
    for (const text of c.has ?? []) {
      assert.ok(result.stdout.includes(text), where);
    }
    for (const text of c.absent ?? []) {
      assert.ok(!result.stdout.includes(text), where);
    }
    assert.deepEqual(loggedCalls(npmLog).map(labelSpawn), c.npm, where);
    assert.deepEqual(loggedCalls(fetchLog), [RELEASE_URL], where);
    assert.ok(fs.existsSync(sudoLog), `the row's sudo log is missing at ${sudoLog}:\n${where}`);
    const sudoCalls = loggedCalls(sudoLog);
    assert.deepEqual(sudoCalls, c.sudoCalls ?? [], `a row must not reach sudo: ${where}`);
    const file = mcr.__test.versionFile(home);
    const recorded = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : undefined;
    assert.equal(recorded, c.pinAfter, where);
  });
}
