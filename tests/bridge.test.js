"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { PassThrough } = require("node:stream");

const {
  CLI,
  adminExchange,
  assertOwnerMode,
  captureExit,
  captureOutput,
  expectBridgeFailure,
  homeDir,
  mcr,
  runBridgeChild,
  runCli,
  runCliAsync,
  secretsEnv,
  silenceStderr,
  stubBridge,
  stubExecutable,
  tempDir,
  useEnv,
  useRefusingSudo,
  withBridge,
  withUnreadablePath,
  withoutTrailer,
  writeShellStub,
  writeStubLauncher,
  writeUserConfig,
} = require("./helpers");

const { clearMcrEnv, waitUntil } = require("./support");

const { EXIT_TRAILER_NAME, formatExitTrailer } = mcr.__test;

function trailerReply(text, code) {
  return `${text}${formatExitTrailer(code)}`;
}

function assertInvalidRequest(reply) {
  assert.equal(reply, "mcr: invalid request\n");
  assert.ok(!reply.includes(EXIT_TRAILER_NAME), "the invalid reply has a trailer");
}

// The one command every bridge-client row sends; the options are the row's own.
const bridgeList = (options) => mcr.__test.bridgeCapture(["list"], options);

function useUnreachableBridge(t) {
  useEnv(t, { MCR_RUN_DIR: tempDir(t) });
  return silenceStderr(t);
}

test("bridge reports the failure when the admin socket is absent", async (t) => {
  useUnreachableBridge(t);
  await expectBridgeFailure(() => bridgeList(), /the bridge is not reachable/);
});

test("bridge returns the text and the exit code from a stub server", async (t) => {
  await stubBridge(t, trailerReply("x\n", 3));
  const { text, code } = await bridgeList();
  assert.equal(code, 3);
  assert.equal(text, "x\n");
});

test("bridge marks a missing trailer as failure", async (t) => {
  await stubBridge(t, "partial\n");
  const { text, code } = await bridgeList();
  assert.equal(code, 1);
  assert.match(
    text,
    /mcr: the bridge closed the connection unexpectedly\n$/,
  );
});

test("bridge streams lines through onLine without the trailer", async (t) => {
  await stubBridge(t, trailerReply("alpha\nbeta\n", 0));
  const lines = [];
  const { text, code } = await bridgeList({ onLine: (line) => lines.push(line) });
  assert.equal(code, 0);
  assert.equal(text, "alpha\nbeta\n");
  assert.deepEqual(lines, ["alpha", "beta", ""]);
  assert.ok(lines.every((line) => !line.includes(EXIT_TRAILER_NAME)));
});

test("bridge forwards an output line that only starts with the trailer marker", async (t) => {
  await stubBridge(t, trailerReply(`${EXIT_TRAILER_NAME} 42 is output\n`, 0));
  const lines = [];
  const { text, code } = await bridgeList({ onLine: (line) => lines.push(line) });
  assert.equal(code, 0);
  assert.equal(text, `${EXIT_TRAILER_NAME} 42 is output\n`);
  assert.deepEqual(lines, [`${EXIT_TRAILER_NAME} 42 is output`, ""]);
});

const STREAM_LIST = 'process.exitCode = await m.__test.bridgeStream(["list"]);';

test("bridge streams the output to stdout and drops the held blank before the trailer", async (t) => {
  await stubBridge(t, trailerReply("alpha\n\nbeta\n", 0));
  const result = await runBridgeChild(t, STREAM_LIST);
  assert.equal(result.status, 0);
  // The blank between the two content lines is streamed; only the blank just before the trailer is dropped.
  assert.equal(result.stdout, "alpha\n\nbeta\n");
  assert.equal(result.stderr, "");
});

test("bridge keeps a held blank before an unfinished reply", async (t) => {
  await stubBridge(t, "head\n\ntail");
  const result = await runBridgeChild(t, STREAM_LIST);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "head\n\ntail");
  assert.equal(
    result.stderr,
    "mcr: the bridge closed the connection unexpectedly\n",
  );
});

test("bridge times out", async (t) => {
  silenceStderr(t);
  await stubBridge(t, null, { silent: true });
  await expectBridgeFailure(() => bridgeList({ timeout: 1 }), /^the bridge did not answer in 1s; run: mcr doctor$/);
});

test("bridge accepts a disabled timeout", async (t) => {
  await stubBridge(t, trailerReply("x\n", 0), { delay: 50 });
  const { text, code } = await bridgeList({ timeout: null });
  assert.equal(code, 0);
  assert.equal(text, "x\n");
});

test("isTrailerLine recognizes the protocol marker only", () => {
  assert.equal(mcr.__test.isTrailerLine("__MCR_EXIT__ 0"), true);
  assert.equal(mcr.__test.isTrailerLine("__MCR_EXIT__ 78"), true);
  assert.equal(mcr.__test.isTrailerLine("__MCR_EXIT__ x"), false);
  assert.equal(mcr.__test.isTrailerLine("prefix __MCR_EXIT__ 0"), false);
});

test("bridgeTry reports failure instead of throwing", async (t) => {
  useUnreachableBridge(t);
  const reply = await mcr.__test.bridgeTry(["secrets"]);
  assert.deepEqual(reply, { ok: false, text: "", code: 1 });
});

test("bridgeConfig keeps the daemon's text when the config command fails", async (t) => {
  await stubBridge(t, trailerReply("mcr: cannot read the config\n", 1));

  const reply = await mcr.__test.bridgeConfig();
  assert.equal(reply.ok, true, "the bridge answered");
  assert.equal(reply.code, 1);
  assert.equal(reply.text, "mcr: cannot read the config\n");
});

test("a quiet probe reports an unreachable bridge without a diagnostic", async (t) => {
  const stderr = useUnreachableBridge(t);
  const reply = await mcr.__test.bridgeTry(["secrets"], { quiet: true });
  assert.deepEqual(reply, { ok: false, text: "", code: 1 });
  assert.equal(stderr.mock.callCount(), 0);
});

test("bridge creates both sockets with mode 0600 owned by the client", async (t) => {
  await withBridge(t, async ({ adminPath, mcpPath }) => {
    // The daemon chowns and chmods after listen resolves, so the final mode is not there the
    // instant a connection succeeds: poll the assertion rather than stat once.
    const owned = (socketPath) => {
      const stat = fs.statSync(socketPath);
      return (
        (stat.mode & 0o777) === 0o600 &&
        stat.uid === process.getuid() &&
        stat.gid === process.getgid()
      );
    };
    for (const socketPath of [adminPath, mcpPath]) {
      await waitUntil(() => owned(socketPath), {
        onTimeout: () => {
          const stat = fs.statSync(socketPath);
          return `${socketPath} is ${(stat.mode & 0o777).toString(8)} ${stat.uid}:${stat.gid}`;
        },
      });
      assertOwnerMode(socketPath, 0o600);
    }
  });
});

test("the bridge creates a missing run directory before it binds", async (t) => {
  await withBridge(
    t,
    ({ adminPath }) => {
      const dir = path.dirname(adminPath);
      assert.equal(fs.statSync(dir).isDirectory(), true);
      assertOwnerMode(dir, 0o755);
    },
    { runDirExists: false },
  );
});

function ensureRunDir(expected) {
  return captureOutput(() => assert.equal(mcr.__test.ensureRunDir(), expected)).stderr;
}

test("run dir creation uses MCR_RUN_DIR and keeps an existing mode", (t) => {
  const root = tempDir(t);
  const dir = path.join(root, "missing", "run");
  useEnv(t, { MCR_RUN_DIR: dir });

  assert.equal(ensureRunDir(true), "");
  const stat = fs.statSync(dir);
  assert.equal(stat.isDirectory(), true);
  assertOwnerMode(dir, 0o755);

  fs.chmodSync(dir, 0o700);
  assert.equal(ensureRunDir(true), "");
  assertOwnerMode(dir, 0o700);
});

test("run dir with a group- or other-writable mode is refused", (t) => {
  const dir = tempDir(t);
  fs.chmodSync(dir, 0o777);
  useEnv(t, { MCR_RUN_DIR: dir });

  assert.equal(
    ensureRunDir(false),
    `bridge: ${dir}: must be root-owned and not group/other-writable; run: mcr install\n`,
  );
  assert.equal(fs.statSync(dir).mode & 0o777, 0o777);
});

test("run dir that cannot be created reports the error", (t) => {
  const file = path.join(tempDir(t), "file");
  fs.writeFileSync(file, "");
  const dir = path.join(file, "run");
  useEnv(t, { MCR_RUN_DIR: dir });

  const stderr = ensureRunDir(false);
  assert.ok(stderr.startsWith(`bridge: ${dir}: `), stderr);
  assert.match(stderr, /\n$/);
});

test("a bridge connection waits for the ready gate", async () => {
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const socket = new PassThrough();
  let handled = 0;
  mcr.__test.serveWhenReady(socket, ready, () => {
    handled += 1;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(handled, 0);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(handled, 1);
});

// The privilege drop runs only in the root-started daemon, which the suite never spawns as uid 0.
test("the bridge drops privileges to the service ids or closes the open sockets", (t) => {
  const calls = [];
  const record = (name) => (value) => calls.push(`${name} ${value}`);
  const denied = new Error("setuid: operation not permitted");
  t.mock.method(process, "geteuid", () => 0);
  for (const name of ["setgroups", "setgid"]) t.mock.method(process, name, record(name));
  t.mock.method(process, "setuid", (uid) => { calls.push(`setuid ${uid}`); if (uid === 498) throw denied; });
  t.mock.method(process.stderr, "write", (text) => (calls.push(String(text).trimEnd()), true));
  const servers = [{ close: () => calls.push("close") }];
  const drop = (serviceUid) => mcr.__test.dropPrivileges({ ids: { serviceUid, serviceGid: 499 } }, servers);
  assert.equal(drop(499), true);
  assert.deepEqual(calls, ["setgroups 499", "setgid 499", "setuid 499", "bridge: dropped privileges to uid 499"]);
  calls.length = 0;
  assert.equal(drop(498), false);
  assert.deepEqual(calls.slice(0, 4), ["setgroups 499", "setgid 499", "setuid 498", "close"]);
  assert.match(calls[4], /^bridge: failed to drop privileges: setuid: operation not permitted$/);
});

test("bridgeIds accepts only non-negative integer ids", (t) => {
  useEnv(t, {
    MCR_CLIENT_UID: "501",
    MCR_CLIENT_GID: "20",
    MCR_SERVICE_UID: "499",
    MCR_SERVICE_GID: "499",
  });
  assert.deepEqual(mcr.__test.bridgeIds(), {
    clientUid: 501,
    clientGid: 20,
    serviceUid: 499,
    serviceGid: 499,
  });

  // A negative id would reach chown and setgid as "do not change"; useEnv restores every variable, so the write is safe.
  useEnv(t, { MCR_SERVICE_UID: "-1" });
  const { stderr } = captureOutput(() => {
    assert.equal(mcr.__test.bridgeIds(), null);
  });
  assert.equal(
    stderr,
    "bridge: invalid or missing id: MCR_SERVICE_UID must be a non-negative integer\n",
  );
});

async function adminReply(adminPath, payload, code = 0) {
  return withoutTrailer(await adminExchange(adminPath, payload), code);
}

test("admin config returns the live config text", async (t) => {
  await withBridge(t, async ({ adminPath, configText }) => {
    assert.equal(await adminReply(adminPath, '["config"]\n'), configText);
  });
});

test("a command that cannot start replies with the failure text and an exit trailer", async (t) => {
  await withBridge(
    t,
    async ({ adminPath }) => {
      const failure = await adminReply(adminPath, '["config"]\n', 1);
      assert.equal(failure, "mcr: failed to start command\n");
    },
    { serviceNode: path.join(tempDir(t), "missing-node") },
  );
});

test("admin secret stores the value read from the child stdin", async (t) => {
  await withBridge(t, async ({ adminPath, secretsFile }) => {
    const reply = await adminReply(adminPath, '["secret","MCR_TEST_KEY"]\nMCRtestvalue\n');
    assert.equal(reply, "secret MCR_TEST_KEY set\n");
    assert.ok(
      fs
        .readFileSync(secretsFile, "utf8")
        .split("\n")
        .includes("MCR_TEST_KEY=MCRtestvalue"),
      "the secret line is missing from the secrets file",
    );
  });
});

test("admin secrets lists the stored names", async (t) => {
  await withBridge(t, async ({ adminPath }) => {
    assert.equal(await adminReply(adminPath, '["secrets"]\n'), "MCR_SEED_KEY\n");
  });
});

test("admin refuses a request with the wrong arity without running the handler", async (t) => {
  await withBridge(t, async ({ adminPath }) => {
    // `secrets` is arity 0: a positional must not reach the handler, which would list the names
    // and exit 0 instead of the usage.
    const extra = await adminReply(adminPath, '["secrets","extra"]\n', 2);
    assert.match(extra, /^usage: mcr-admin <command>/);
    // `tools` is arity 1: a missing name must not start a router.
    const missing = await adminReply(adminPath, '["tools"]\n', 2);
    assert.match(missing, /^usage: mcr-admin <command>/);
  });
});

test("admin secrets hides a reserved name the file holds", async (t) => {
  await withBridge(t, async ({ adminPath, secretsFile }) => {
    fs.appendFileSync(secretsFile, "PATH=/usr/bin\nLD_PRELOAD=/tmp/x\n");
    assert.equal(await adminReply(adminPath, '["secrets"]\n'), "MCR_SEED_KEY\n");
  });
});

test("doctor treats an unreadable secret list as unknown, not empty", async (t) => {
  useRefusingSudo(t);
  await withBridge(t, async ({ env, secretsFile }) => {
    // The admin `secrets` command exits 1 when secrets.env cannot be read, so the doctor learns
    // nothing about the stored names; it must not report that every reference exists.
    await withUnreadablePath(t, "the secrets file no human uid can read", secretsFile, async () => {
      const result = await runCliAsync(t, ["doctor"], { env });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /FAIL secret list readable/);
      assert.doesNotMatch(result.stdout, /all \$\{VAR\} references/);
    });
  });
});

// The sudo stub for the secure router version row: it answers only the argv routerVersionArgs()
// builds, one Node and then the entry, so a probe that prepends the Node again runs
// `node <node> <entry>` and fails here as it does on a real machine. Each call logs its argv.
function stubRouterVersionSudo(t, node, entry) {
  return stubExecutable(
    t,
    "sudo",
    [
      'case "$*" in',
      "  *--version*)",
      '    count=$(printf "%s" "$*" | grep -o "@NODE@" | wc -l | tr -d " ")',
      '    if [ "$count" -ne 1 ]; then exit 1; fi',
      '    case "$*" in',
      '      *"@NODE@ @ENTRY@ --version") printf "%s" "4.0.2" ;;',
      "      *) exit 1 ;;",
      "    esac ;;",
      '  stat*) printf "%s" "700 499 routeruser" ;;',
      "esac",
      "exit 0",
    ],
    { args: { NODE: node, ENTRY: entry }, env: true },
  );
}

test("doctor reports the secure router version once the bridge answers", async (t) => {
  const entry = mcr.__test.ROUTER_ENTRY;
  await withBridge(t, async ({ env }) => {
    // The doctor follows MCR_SERVICE_HOME, so its pinned Node is under the fixture home.
    const node = path.join(env.MCR_SERVICE_HOME, "opt", "node", "bin", "node");
    const stub = stubRouterVersionSudo(t, node, entry);
    env.PATH = stub.PATH;
    fs.writeFileSync(env.MCR_BRIDGE_PLIST, "");

    const result = await runCliAsync(t, ["doctor"], { env });

    assert.match(
      result.stdout,
      /OK   secure router version matches 4\.0\.2 \(4\.0\.2\)/,
      `${fs.readFileSync(stub.log, "utf8")}\n${result.stdout}`,
    );
    assert.doesNotMatch(result.stdout, /FAIL secure router version/);
  });
});

test("a secure deep probe uses the doctor's own budget", async (t) => {
  // One command, one budget: the doctor's constant, not the bridge client's 120 s default.
  assert.deepEqual(mcr.__test.secureProbeOptions(), {
    hint: null,
    timeout: mcr.__test.DEEP_PROBE_TIMEOUT_SECONDS,
  });
  assert.equal(mcr.__test.DEEP_PROBE_TIMEOUT_SECONDS, 60);

  silenceStderr(t);
  await stubBridge(t, "", { silent: true });
  const started = Date.now();
  assert.equal(await mcr.__test.probeSecureServer("demo", 1), false);
  assert.ok(Date.now() - started < 10_000, "the probe must bound the wait");
});

test("doctor --deep reports a failing user server without stopping", async (t) => {
  useRefusingSudo(t);
  await withBridge(t, async ({ env }) => {
    writeUserConfig(env.HOME, {
      mcpServers: {
        demo: { type: "stdio", command: "npx", args: ["-y", "demo"] },
      },
    });
    writeStubLauncher(
      mcr.__test.launcherUserRouter(env.HOME),
      "#!/bin/sh\nexit 1\n",
    );

    const result = await runCliAsync(t, ["doctor", "--deep"], { env });

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /FAIL user server "demo" answers \(tools\)/);
    assert.match(result.stdout, /problem\(s\) found/);
  });
});

test("admin rejects a request that is not a non-empty array of strings", async (t) => {
  await withBridge(t, async ({ adminPath }) => {
    for (const payload of ['{"command":"list"}\n', "[]\n", '["list",1]\n']) {
      assertInvalidRequest(await adminExchange(adminPath, payload));
    }
  });
});

test("admin rejects a request above one megabyte", async (t) => {
  await withBridge(t, async ({ adminPath }) => {
    const payload = `${JSON.stringify(["x".repeat(2 * 1024 * 1024)])}\n`;
    assertInvalidRequest(await adminExchange(adminPath, payload, 20000));
  });
});

test("invoked name mcr-admin selects the admin mode", (t) => {
  const dir = tempDir(t);
  const link = path.join(dir, "mcr-admin");
  fs.symlinkSync(CLI, link);

  const result = spawnSync(process.execPath, [link], { encoding: "utf8" });

  assert.equal(result.status, 2);
  assert.equal(result.stderr, `${mcr.__test.ADMIN_USAGE}\n`);
});

test("the admin usage block is rendered from the admin command table", () => {
  for (const [name, spec] of Object.entries(
    mcr.__test.ADMIN_COMMAND_SPECS,
  )) {
    if (spec.hidden) continue;
    assert.ok(
      mcr.__test.ADMIN_USAGE.includes(spec.synopsis),
      `${name}: ${spec.synopsis} is missing from the usage block`,
    );
  }
  assert.ok(
    mcr.__test.ADMIN_USAGE.includes("--header"),
    "the add-http usage line does not advertise --header",
  );
});

test("every admin command spec has a handler", () => {
  // Two sources, one surface: a name in the table without a handler would answer the usage block.
  assert.deepEqual(
    Object.keys(mcr.__test.ADMIN_COMMANDS).sort(),
    Object.keys(mcr.__test.ADMIN_COMMAND_SPECS).sort(),
  );
});

test("the admin handler merge refuses a name that is both real and forwarded", () => {
  // A collision used to be silent: the forwarded spread replaced the real handler.
  assert.throws(
    () =>
      mcr.__test.mergeAdminHandlers(
        { list: () => 0 },
        ["list", "tools"],
      ),
    /admin command list has a real handler and is forwarded too/,
  );
  const merged = mcr.__test.mergeAdminHandlers({ secrets: () => 0 }, ["tools"]);
  assert.deepEqual(Object.keys(merged).sort(), ["secrets", "tools"]);
});

test("routerNeedsSecrets covers the commands that start or reach a server", () => {
  for (const args of [[], ["tools", "sentry"], ["login", "sentry"], ["login"]]) {
    assert.equal(mcr.__test.routerNeedsSecrets(args), true, JSON.stringify(args));
  }
  for (const args of [
    ["list"],
    ["get", "sentry"],
    ["config"],
    ["secrets"],
    ["remove", "sentry"],
  ]) {
    assert.equal(mcr.__test.routerNeedsSecrets(args), false, JSON.stringify(args));
  }
});

test("user-router mode fails with EX_UNAVAILABLE when its config is missing", (t) => {
  const home = homeDir(t);

  const result = runCli(["user-router", "list"]);

  assert.equal(result.status, 78, result.stderr);
  assert.equal(
    result.stderr,
    `mcr-user-router: ${mcr.__test.userMcpJson(home)} is missing\n`,
  );
});

test("user-router mode runs npx in the human home without secrets", (t) => {
  const home = homeDir(t);
  writeUserConfig(home, { mcpServers: {} });
  const bin = path.dirname(mcr.__test.installedCli());
  fs.mkdirSync(bin, { recursive: true });
  writeShellStub(
    t,
    "npx",
    [
      'printf "cwd=%s\\n" "$(pwd)"',
      'printf "router-home=%s\\n" "$MCP_COMPRESS_ROUTER_HOME"',
      'printf "startup=%s\\n" "$MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS"',
      'printf "arg=%s\\n" "$@"',
    ],
    bin,
  );

  const result = runCli(["user-router", "list"]);

  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split("\n");
  assert.equal(lines[0], `cwd=${fs.realpathSync(home)}`);
  assert.equal(
    lines[1],
    `router-home=${mcr.__test.userRouterDir(home)}`,
  );
  assert.equal(lines[2], "startup=25000");
  assert.equal(lines[3], "arg=-y");
  assert.match(lines[4], /^arg=mcp-compress-router@\d+\.\d+\.\d+/);
  assert.equal(lines[5], "arg=list");
});


test("the bridge names the router protocol lines", () => {
  // The wording lives in bridge-client, the layer that spawns the router and reads its stdout.
  assert.equal(mcr.__test.isAuthUrlNotice("Open this URL to authorize:"), true);
  assert.equal(mcr.__test.isAuthUrlNotice("https://example.test"), false);
  assert.equal(mcr.__test.isHttpUrl("https://example.test"), true);
  assert.equal(mcr.__test.isHttpUrl("not a url"), false);
  assert.deepEqual(
    mcr.__test.stripRouterBanner(
      "Configuration was loaded from /tmp/mcp.json\ndemo\n",
    ),
    ["demo", ""],
  );
});

// The add-http tail exactly as `mcr add` writes it; tests/add.test.js asserts the add path sends it
// to the admin socket, and the rows below assert the admin parser reads the same tail back.
const ADD_HTTP_TAIL = [
  "demo", "https://example.test/mcp",
  "--description", "demo server",
  "--header", "Authorization: Bearer ${A}", "--header", "X-Tenant: eu",
];

function assertAddHttpRefusal(tail, ...patterns) {
  const { stderr } = captureExit(() => mcr.__test.parseAddHttpArgs(tail), 2);
  for (const pattern of patterns) assert.match(stderr, pattern);
}

test("parseAddHttpArgs names the flag the parser refused", () => {
  assertAddHttpRefusal([...ADD_HTTP_TAIL, "--bogus"], /--bogus/, /usage: mcr-admin <command>/);
});

test("parseAddHttpArgs keeps repeated --header values in order", () => {
  const parsed = mcr.__test.parseAddHttpArgs(ADD_HTTP_TAIL);

  assert.deepEqual(parsed, {
    name: "demo",
    url: "https://example.test/mcp",
    description: "demo server",
    headers: ["Authorization: Bearer ${A}", "X-Tenant: eu"],
  });
});

test("parseAddHttpArgs refuses an add-http tail whose --description has no text", () => {
  assertAddHttpRefusal(
    ["demo", "https://example.test/mcp", "--description", "", "--header", "X-Tenant: eu"],
    /usage: mcr-admin <command>/,
  );
});

test("parseAddHttpArgs refuses --header with no value", () => {
  assertAddHttpRefusal(
    ["demo", "https://example.test/mcp", "--description", "demo server", "--header"],
    /--header/,
    /usage: mcr-admin <command>/,
  );
});

// The last leg of add-http, past the parser: the argv the admin hands the router process. At the
// pin MCR_ROUTER_ENTRY has no override, so the stub entry below is what makes the leg observable.
test("add-http hands the router process the pinned entry and the add tail", (t) => {
  const entry = path.join(tempDir(t), "router-entry.js");
  fs.writeFileSync(entry, 'process.argv.slice(1).forEach((a) => console.log("arg=" + a));');
  useEnv(t, { ...clearMcrEnv(), MCR_SERVICE_NODE: process.execPath, MCR_ROUTER_ENTRY: entry });
  secretsEnv(t, "MCR_TEST_KEY=value\n");
  const result = runCli(["admin", "add-http", ...ADD_HTTP_TAIL]);
  assert.equal(result.status, 0, result.stderr);
  const [name, url, ...flags] = ADD_HTTP_TAIL;
  const argv = [entry, "add", "--transport", "http", ...flags, name, url];
  assert.deepEqual(result.stdout.split("\n").filter(Boolean), argv.map((a) => `arg=${a}`));
});
