"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const {
  childExited,
  closeServer,
  definedEnv,
  mcrEnv,
  spawnNode,
  tempDir,
  waitUntil,
  writeSecrets,
  writeShellStub,
} = require("./support");

const ROOT = path.resolve(__dirname, "..");
const CLI = path.join(ROOT, "mcr");
const mcr = require("../mcr");

// The layout comes from the artifact, so a production path rename fails here by name.
const ROUTERUSER = mcr.__test.RHOME;
// The bridge plist's arguments, from the resolvers: the pinned Node, the service copy, the mode.
const PINNED_ARGS = [
  mcr.__test.serviceNodePath(),
  mcr.__test.serviceMcrPath(),
  "serve",
];

// The demo stdio server the user-router fixtures share.
function demoServer({
  command = "npx",
  args = ["-y", "demo-package"],
  description = "demo server",
} = {}) {
  return { type: "stdio", command, args, description };
}

// The user router config a test wrote: the path comes from the artifact, the read is plain JSON.
function readUserConfig(home) {
  return JSON.parse(fs.readFileSync(userConfigFile(home), "utf8"));
}

// The sudo seam every privileged path is asserted through: a stub that logs each call and answers the
// launchd verbs the reload owns; every other call succeeds.
function stubSudo(t, { bootout = "exit 0", bootstrap = "exit 0" } = {}) {
  const counter = path.join(tempDir(t, "mcr-counter-"), "bootstrap-attempts");
  // What each bootout answered, recorded by the answer itself: the subshell's exit status is the
  // canned one, so a seam that dropped its `bootout` option records 0 where a case expects 3.
  const witness = path.join(tempDir(t, "mcr-bootout-"), "answers");
  const { PATH, log } = stubExecutable(
    t,
    "sudo",
    [
      'case "$1 $2" in',
      `  "launchctl bootout") ( ${bootout} ); rc=$?; printf '%s\\n' "$rc" >> @WITNESS@; exit "$rc" ;;`,
      `  "launchctl bootstrap") ${bootstrap} ;;`,
      "esac",
      "exit 0",
    ],
    { args: { COUNTER: JSON.stringify(counter), WITNESS: JSON.stringify(witness) }, env: true },
  );
  // The log and the witness exist before the first call, so a test can assert that nothing ran.
  for (const file of [log, witness]) fs.writeFileSync(file, "");
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  const bootoutAnswers = () =>
    fs.readFileSync(witness, "utf8").trim().split("\n").filter(Boolean);
  return { PATH, log, calls, bootoutAnswers };
}

// Make every sudo a test (or the CLI it runs) spawns answer like a machine without a sudo
// timestamp: the probe reports what sudo really prints and exits 1. A read-only command must never
// reach the real /usr/bin/sudo, which would block on a password prompt on such a machine; the stub
// is first on PATH for the rest of the test. Returns the stub's log; {cwd} also logs "$PWD|$*" to `seen`.
function useRefusingSudo(t, { cwd = false } = {}) {
  const seen = cwd ? path.join(tempDir(t), "sudo-calls") : undefined;
  const lines = [
    ...(seen ? [`printf '%s|%s\\n' "$PWD" "$*" >> ${JSON.stringify(seen)}`] : []),
    'echo "sudo: a password is required" >&2',
    "exit 1",
  ];
  const { PATH, log, dir } = stubExecutable(t, "sudo", lines, { env: true });
  return { PATH, log, dir, seen };
}

// Run a Node child to its exit without blocking the test process, so a stub socket in the parent can
// still answer; a synchronous spawn would starve it.
// `input` gives the child a piped stdin; `killAfterMs` bounds a child a socket may never answer,
// and `ignoreStdinError` swallows the EPIPE of a child that exits before it reads.
function runChild(t, args, { env, input, killAfterMs, ignoreStdinError } = {}) {
  const stdio = input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"];
  const { child, stdout, stderr } = spawnNode(t, args, { env, stdio });
  if (ignoreStdinError) child.stdin.on("error", () => {});
  if (input !== undefined) child.stdin.end(input);
  const hangUp = killAfterMs && setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  return new Promise((resolve) =>
    child.once("close", (status) => {
      clearTimeout(hangUp);
      resolve({ status, stdout: stdout(), stderr: stderr() });
    }),
  );
}

// The two shapes the tests call it with: the CLI with its arguments, or an async script for `-e`.
function runCliAsync(t, args, { env } = {}) {
  return runChild(t, [CLI, ...args], { env });
}

function runBridgeChild(t, source) {
  return runChild(t, ["-e", wrapScript(source, true)]);
}

// The ceiling on every runCli child: node:test cannot preempt a synchronous body, so a row's bound
// sits in the spawn. Well above the suite's slowest row (1.0 s); {timeout} tightens it, null drops it.
const CLI_TIMEOUT_MS = 30_000;

function runCli(args, { input, env, cwd, timeout = CLI_TIMEOUT_MS } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
    ...(env === undefined
      ? {}
      : { env: definedEnv({ ...process.env, ...env }) }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeout ? { timeout } : {}),
  });
}

function setEnvVar(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// Apply `values` to process.env and return the restore step: one save/restore implementation for
// every fixture that moves an environment variable.
function applyEnv(values) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    setEnvVar(key, value);
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      setEnvVar(key, value);
    }
  };
}

const envOriginals = new WeakMap();

// Pin `values` for the rest of `t`. node:test runs after-hooks in registration order, so one hook
// per call would restore a repeated key to the value the later registration saw; instead each key's
// value is saved at its FIRST pin and a single hook per test gives every pinned key back. The saved
// value is what the key held at that first pin, not what it held before the body ran: a body that
// writes a pinned key through process.env before pinning it keeps that write. Nothing outside this
// helper may pin from an after-hook of the same test - the hook would already have run.
function useEnv(t, values) {
  let saved = envOriginals.get(t);
  if (saved === undefined) {
    saved = new Map();
    envOriginals.set(t, saved);
    t.after(() => {
      envOriginals.delete(t);
      for (const [key, value] of saved) setEnvVar(key, value);
    });
  }
  for (const key of Object.keys(values)) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
  }
  applyEnv(values);
}

// Capture what a helper prints, so expected messages are pinned and test output stays readable.
function captureOutput(fn) {
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  let stdout = "";
  let stderr = "";
  process.stdout.write = (chunk) => {
    stdout += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
  return { stdout, stderr };
}

function captureReturn(fn) {
  let value;
  const output = captureOutput(() => {
    value = fn();
  });
  return { value, ...output };
}

// The McrExit contract the expect helpers share: the type, the code, then `check` on the message.
function mcrExit(err, code, check) {
  assert.ok(err instanceof mcr.McrExit, String(err));
  assert.equal(err.code, code);
  check(err);
  return true;
}

// Run `fn`, expect the McrExit code, and return what it printed.
function captureExit(fn, code) {
  return captureOutput(() => {
    assert.throws(fn, (err) => mcrExit(err, code, () => {}));
  });
}

// The child turns the control-flow exception into a plain exit code, so stderr carries only the message.
function wrapScript(source, isAsync) {
  const handler = (pad) =>
    `${pad}if (err instanceof m.McrExit) process.exit(err.code);\n${pad}throw err;`;
  const body = isAsync
    ? `(async () => {\n  try {\n${source}\n  } catch (err) {\n${handler("    ")}\n  }\n})();`
    : `try {\n${source}\n} catch (err) {\n${handler("  ")}\n}`;
  return `const m = require(${JSON.stringify(CLI)});\n${body}`;
}

// The prompts read fd 0 synchronously, so a test drives them in a child with a piped stdin: the pipe
// is never a tty, and the test runner's terminal is left alone.
function runPrompt(source, stdin = "") {
  return spawnSync(process.execPath, ["-e", wrapScript(source, false)], {
    encoding: "utf8",
    input: stdin,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// A stub admin socket: it answers the first request line with `reply` and closes; `silent` accepts
// the request and never answers, `delay` waits before replying, and the server closes with the test.
async function stubBridge(t, reply, { delay = 0, silent = false } = {}) {
  const dir = tempDir(t);
  const env = { MCR_RUN_DIR: dir };
  useEnv(t, env);
  const socket = path.join(dir, "admin.sock");
  const server = net.createServer((conn) => {
    conn.on("error", () => {});
    let request = "";
    conn.on("data", (chunk) => {
      request += chunk;
      if (request.includes("\n") && !silent) {
        if (delay > 0) setTimeout(() => conn.end(reply), delay);
        else conn.end(reply);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  t.after(() => closeServer(server));
  return { env };
}

// The reply must end with the trailer; returns the text before it.
function withoutTrailer(reply, code) {
  const parsed = mcr.__test.parseExitTrailer(reply);
  assert.ok(
    parsed.trailer,
    `missing the exit trailer: ${JSON.stringify(reply)}`,
  );
  assert.equal(parsed.code, code);
  return parsed.text;
}

function adminExchange(socketPath, payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sock = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`no reply from ${socketPath} in ${timeoutMs}ms`));
    }, timeoutMs);
    sock.on("data", (chunk) => chunks.push(chunk));
    sock.on("error", () => {});
    sock.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    sock.on("connect", () => sock.end(payload));
  });
}

function socketConnected(socketPath) {
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => {
      sock.destroy();
      resolve(false);
    });
  });
}

function assertOwnerMode(target, mode) {
  const stat = fs.statSync(target);
  assert.equal(stat.mode & 0o777, mode, `${target} mode`);
  assert.equal(stat.uid, process.getuid(), `${target} owner`);
  assert.equal(stat.gid, process.getgid(), `${target} group`);
}

// Every staged service tree carries one seal line in the sudo log; the check has one spelling.
function assertSealed(calls, tree) {
  assert.ok(calls.includes(`chmod -R go-w ${tree}`), calls.join("\n"));
}

// The 000 case, written once: the path, a file or a directory, is made unreadable inside a NAMED
// SUBTEST that skips under root, where a 000 file is readable to root — a flat `t.skip()` on the
// parent would swallow the assertions below it, because a skipped parent never fails a run, and
// `t.after` goes in before the hostile chmod so a red step cannot leave a 000 path behind.
function withUnreadablePath(t, name, target, fn) {
  return t.test(name, async (t) => {
    if (process.getuid() === 0) return t.skip("a 000 path is open to root");
    const mode = fs.statSync(target).mode & 0o777;
    t.after(() => fs.chmodSync(target, mode));
    fs.chmodSync(target, 0o000);
    await fn(t);
  });
}

async function waitForBridgeSockets({ child, stderr, adminPath, mcpPath }) {
  await waitUntil(
    async () => {
      if (childExited(child)) {
        throw new Error(`bridge exited before listening: ${stderr()}`);
      }
      // Both sockets must accept a connection; the mode and owner contract has its own named test.
      const ready = await Promise.all(
        [adminPath, mcpPath].map((socketPath) => socketConnected(socketPath)),
      );
      return ready.every(Boolean);
    },
    {
      onTimeout: () => `bridge did not create ready sockets in 10s: ${stderr()}`,
    },
  );
}

// The temp tree the bridge serves from, the env a CLI child gets, and the env the bridge gets.
function bridgeFixtureEnv(
  t,
  dir,
  { runDirExists = true, serviceNode = process.execPath } = {},
) {
  const runDir = path.join(dir, "run");
  if (runDirExists) fs.mkdirSync(runDir);
  const routerConfig = path.join(dir, "router-mcp.json");
  const configText = '{\n  "mcpServers": {}\n}\n';
  fs.writeFileSync(routerConfig, configText);
  // One stored key, so a reader of `admin secrets` sees a name.
  const secretsFile = writeSecrets(t, "# managed by mcr\nMCR_SEED_KEY=seedvalue\n", dir);

  const env = offlineEnv(t, {
    MCR_RUN_DIR: runDir,
    MCR_ROUTER_CONFIG: routerConfig,
    MCR_SECRETS_ENV: secretsFile,
  });
  const { BRIDGE_ENV } = mcr.__test;
  const serviceEnv = mcrEnv({
    MCR_RUN_DIR: runDir,
    MCR_SERVICE_HOME: ROOT,
    MCR_SERVICE_MCR: CLI,
    MCR_SERVICE_NODE: serviceNode,
    [BRIDGE_ENV.clientUid]: String(process.getuid()),
    [BRIDGE_ENV.clientGid]: String(process.getgid()),
    [BRIDGE_ENV.serviceUid]: String(process.getuid()),
    [BRIDGE_ENV.serviceGid]: String(process.getgid()),
    MCR_ROUTER_CONFIG: routerConfig,
    MCR_SECRETS_ENV: secretsFile,
  });
  return { runDir, configText, secretsFile, env, serviceEnv };
}

// Run `mcr serve` as the current user with every service path in a temp tree: the ids are the current
// uid/gid, so the privilege drop is skipped and no sudo is needed, and the bridge is killed after the
// test. `runDirExists` false starts it with no run directory, as after a reboot.
async function withBridge(t, fn, options = {}) {
  const fixtures = bridgeFixtureEnv(t, tempDir(t, "mcr-bridge-"), options);
  const { child, stderr } = spawnNode(t, [CLI, "serve"], {
    env: fixtures.serviceEnv,
    kill: "SIGKILL",
  });

  const adminPath = path.join(fixtures.runDir, "admin.sock");
  const mcpPath = path.join(fixtures.runDir, "mcp.sock");
  await waitForBridgeSockets({ child, stderr, adminPath, mcpPath });

  return fn({
    adminPath,
    mcpPath,
    env: fixtures.env,
    configText: fixtures.configText,
    secretsFile: fixtures.secretsFile,
  });
}

function expectMcrDie(fn, message) {
  assert.throws(fn, (err) =>
    mcrExit(err, 1, () => assert.equal(err.message, message)),
  );
}

// The bridge reports every failure as an McrExit whose message names the fix.
async function expectBridgeFailure(fn, pattern) {
  await assert.rejects(fn, (err) =>
    mcrExit(err, 1, () => {
      assert.match(err.message, pattern);
      assert.match(err.message, /run: mcr doctor/);
    }),
  );
}

// Silence the bridge diagnostic a failure prints; the assertion is on the thrown error, the
// returned text or the mock's call count.
function silenceStderr(t) {
  return t.mock.method(process.stderr, "write", () => true);
}

function homeDir(t, prefix = "mcr-test-") {
  const dir = tempDir(t, prefix);
  useEnv(t, { HOME: dir });
  return dir;
}

// A value shaped like a literal API key, which the install paths refuse.
const LITERAL_SECRET = "sk-" + "x".repeat(24);

function literalSecret() {
  return LITERAL_SECRET;
}

// A HOME tree with no installed service files: every check reports "absent".
function offlineEnv(t, overrides = {}) {
  const home = tempDir(t);
  return mcrEnv({
    HOME: home,
    MCR_RUN_DIR: tempDir(t, "mcr-run-"),
    MCR_SERVICE_HOME: home,
    MCR_BRIDGE_PLIST: path.join(home, "missing-bridge.plist"),
    MCR_BROKER_PLIST: path.join(home, "missing-broker.plist"),
    MCR_HELPER_PATH: path.join(home, "missing-helper"),
    MCR_SECRETS_ENV: path.join(home, "missing-secrets.env"),
    MCR_ROUTER_CONFIG: path.join(home, "missing-router-mcp.json"),
    ...overrides,
  });
}

function secretsEnv(t, contents) {
  const file = writeSecrets(t, contents);
  useEnv(t, { MCR_SECRETS_ENV: file });
  return file;
}

// The path builders below name a tree for `home`: the production resolvers read os.homedir(), so a child HOME needs it.
function humanConfigFile(home) {
  return mcr.__test.mainMcpJson(home);
}

function userConfigFile(home) {
  return mcr.__test.userMcpJson(home);
}

// Write a user router config through the production writer; `indent` other than 2 writes a fixture
// the writer never produces, to prove the reader accepts a hand-edited file.
function writeUserConfig(home, config, indent = 2) {
  const file = userConfigFile(home);
  if (indent !== 2) {
    mcr.__test.writeAtomic(file, `${JSON.stringify(config, null, indent)}\n`);
    return file;
  }
  const restore = applyEnv({ HOME: home });
  try {
    mcr.__test.writeUserConfig(config);
  } finally {
    restore();
  }
  return file;
}

// Write a shell stub and return the PATH entry that finds it first, its `log`, and the `dir` that
// holds it; `args` replaces an `@NAME@` placeholder, and `env` installs PATH through `useEnv`.
function stubExecutable(t, name, lines, { args = {}, env = false } = {}) {
  const replaced = lines.map((line) =>
    Object.entries(args).reduce(
      (text, [key, value]) => text.replaceAll(`@${key}@`, value),
      line,
    ),
  );
  const { dir, log } = writeShellStub(t, name, replaced);
  const PATH = `${dir}:${process.env.PATH}`;
  if (env) useEnv(t, { PATH });
  return { PATH, log, dir };
}

// A sudo stub whose `case "$*"` arms answer the probes a case asks about; every other call succeeds
// and is logged. The skeleton is one edit for every install path that asserts through sudo.
function sudoCaseStub(t, caseLines) {
  return stubExecutable(
    t,
    "sudo",
    ['case "$*" in', ...caseLines, "esac", "exit 0"],
    { env: true },
  );
}

// Occurrences of `needle` anywhere in `text`: a sentence that must print once is pinned by its count.
function occurrences(text, needle) {
  return text.split(needle).length - 1;
}

// Lines of `text` that say `needle`: a second reading of one sentence is a failure.
function countLines(text, needle) {
  return text.split("\n").filter((line) => line.includes(needle)).length;
}

// --- the human home ---

// Whether a path is inside the OS temp tree, by the lexical path or its real one (a symlinked /tmp).
function isUnderTemp(file) {
  const resolved = path.resolve(file);
  const roots = [path.resolve(os.tmpdir()), fs.realpathSync(os.tmpdir())];
  return roots.some(
    (root) => resolved === root || resolved.startsWith(`${root}${path.sep}`),
  );
}

// Write an executable launcher stub into a test's temp tree. The guard is the point: a throwaway
// copy inherits the developer's HOME, and a test that forgot its own homeDir(t) would replace the
// installed launcher with the stub - that happened once (~/.local/bin/mcr-user-router became an
// exit-1 script). A write outside the temp tree is refused, loudly, before anything is written.
function writeStubLauncher(launcher, body) {
  const target = path.resolve(launcher);
  const refuse = () => {
    throw new Error(
      `refusing to write a launcher outside the temp dir: ${target}; pin HOME with homeDir(t)`,
    );
  };
  if (!isUnderTemp(target)) refuse();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // A parent that is a symlink into the real home would pass the lexical check.
  if (!isUnderTemp(fs.realpathSync(path.dirname(target)))) refuse();
  fs.writeFileSync(target, body, { mode: 0o755 });
  // An existing file keeps its mode; the launcher must be executable either way.
  fs.chmodSync(target, 0o755);
  return target;
}

// --- source scanning ---

// The character that opens each string mode.
const STRING_OPENERS = { "'": "single", '"': "double", "`": "template" };

// A source text with its comments blanked out, and, when `keepStrings` is false, the literal parts
// of strings too: a name that only a comment or a message says is not a consumer, so a guard fails
// when the code stops naming it. `${...}` expressions of a template stay, because they are code.
// A test file keeps its strings: a symbol named inside an evaluated script really is reached.
// One handler per mode: each consumes the characters its mode owns and returns the mode to
// continue in, so the loop at the end only dispatches.
function scanSource(text, keepStrings) {
  const out = [];
  const braces = [];
  let mode = "code";
  let i = 0;
  const n = text.length;
  const keep = (c) => {
    if (keepStrings) out.push(c);
  };
  // Consume `width` characters and name the mode to continue in.
  const to = (next, width) => {
    i += width;
    return next;
  };

  const scanLine = () => {
    const end = text.indexOf("\n", i);
    if (end < 0) return to("line", n - i);
    out.push("\n");
    return to("code", end + 1 - i);
  };

  const scanBlock = () => {
    const end = text.indexOf("*/", i);
    if (end < 0) return to("block", n - i);
    return to("code", end + 2 - i);
  };

  // A `'` or `"` literal; a backslash consumes the next character, so an escaped quote cannot close it.
  const scanQuoted = (quote) => () => {
    while (i < n) {
      const c = text[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      keep(c);
      i += 1;
      if (c === quote) return "code";
    }
    return "code";
  };

  // A template literal. `${` opens an expression, which scanCode walks as code until its brace.
  const scanTemplate = () => {
    while (i < n) {
      const c = text[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "$" && text[i + 1] === "{") {
        braces.push(0);
        i += 2;
        return "code";
      }
      keep(c);
      i += 1;
      if (c === "`") return "code";
    }
    return "template";
  };

  const scanCode = () => {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") return to("line", 2);
    if (c === "/" && next === "*") return to("block", 2);
    if (Object.hasOwn(STRING_OPENERS, c)) {
      keep(c);
      return to(STRING_OPENERS[c], 1);
    }
    if (braces.length > 0) {
      if (c === "{") braces[braces.length - 1] += 1;
      else if (c === "}") {
        if (braces[braces.length - 1] === 0) {
          braces.pop();
          return to("template", 1);
        }
        braces[braces.length - 1] -= 1;
      }
    }
    out.push(c);
    return to("code", 1);
  };

  const modes = {
    block: scanBlock,
    code: scanCode,
    double: scanQuoted('"'),
    line: scanLine,
    single: scanQuoted("'"),
    template: scanTemplate,
  };
  while (i < n) mode = modes[mode]();
  return out.join("");
}

// The code alone: comments and string literals gone.
function codeOnly(text) {
  return scanSource(text, false);
}

// The code with its comments gone; string literals are kept.
function withoutComments(text) {
  return scanSource(text, true);
}

module.exports = {
  CLI,
  CLI_TIMEOUT_MS,
  PINNED_ARGS,
  ROUTERUSER,
  adminExchange,
  assertOwnerMode,
  assertSealed,

  captureExit,
  captureOutput,
  captureReturn,
  codeOnly,
  countLines,
  demoServer,
  expectBridgeFailure,
  expectMcrDie,
  homeDir,
  humanConfigFile,
  literalSecret,
  mcr,
  occurrences,
  offlineEnv,
  readUserConfig,
  runBridgeChild,
  runChild,
  runCli,
  runCliAsync,
  runPrompt,
  secretsEnv,
  silenceStderr,
  stubBridge,
  stubExecutable,
  stubSudo,
  sudoCaseStub,
  tempDir,
  useEnv,
  useRefusingSudo,
  writeStubLauncher,
  userConfigFile,
  withBridge,
  withUnreadablePath,
  withoutComments,
  withoutTrailer,
  writeShellStub,
  writeUserConfig,
};
