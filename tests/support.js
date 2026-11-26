"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

// Test support that does not load the mcr artifact: the broker tests need it free of the artifact.

const MCR_ENV_KEYS = [
  "MCR_RUN_DIR",
  "MCR_SERVICE_HOME",
  "MCR_SERVICE_MCR",
  "MCR_SERVICE_NODE",
  "MCR_SECRETS_ENV",
  "MCR_ROUTER_CONFIG",
  "MCR_ROUTER_ENTRY",
  "MCR_BRIDGE_PLIST",
  "MCR_BROKER_PLIST",
  "MCR_HELPER_PATH",
  "MCR_PENDING_RESTART",
  "MCR_CLIENT_UID",
  "MCR_CLIENT_GID",
  "MCR_SERVICE_UID",
  "MCR_SERVICE_GID",
];

// Every override unset, for `useEnv`, which deletes an undefined value.
function clearMcrEnv() {
  return Object.fromEntries(MCR_ENV_KEYS.map((key) => [key, undefined]));
}

// The current environment with every MCR_* override cleared, so a developer's shell value never reaches a child.
function mcrEnv(overrides = {}) {
  return { ...process.env, ...clearMcrEnv(), ...overrides };
}

// `spawn` turns undefined into "undefined"; a cleared override must leave the variable unset.
function definedEnv(values) {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

function tempDir(t, prefix = "mcr-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Poll `predicate` until it returns true or 10 s pass; `onTimeout` supplies the failure message,
// so each caller keeps its own diagnostic.
async function waitUntil(predicate, { onTimeout } = {}) {
  const deadline = Date.now() + 10000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(onTimeout?.() ?? "timed out");
    await wait(50);
  }
}

function listenLocal(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

// Close a server and wait for it to stop listening.
function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function closedPort() {
  const server = http.createServer();
  const port = await listenLocal(server);
  await closeServer(server);
  return port;
}

// A port with a server still listening, so a bind there fails; the server closes after the test.
async function takenPort(t) {
  const server = http.createServer();
  const port = await listenLocal(server);
  t.after(async () => {
    server.closeAllConnections();
    await closeServer(server);
  });
  return port;
}

// Start a Node child and kill it when the test ends; `stderr()` and `stdout()` return what it wrote.
function spawnNode(
  t,
  args,
  { env, stdio = ["ignore", "ignore", "pipe"], kill = "SIGTERM" } = {},
) {
  const child = spawn(process.execPath, args, {
    env: env === undefined ? undefined : definedEnv(env),
    stdio,
  });
  const text = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    if (!child[name]) continue;
    child[name].setEncoding("utf8");
    child[name].on("data", (chunk) => {
      text[name] += chunk;
    });
  }
  t.after(async () => {
    if (childExited(child)) return;
    const closed = new Promise((resolve) => child.once("close", resolve));
    child.kill(kill);
    await closed;
  });
  return { child, stderr: () => text.stderr, stdout: () => text.stdout };
}

// A child that exited or was killed cannot become ready.
function childExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

// Write a `#!/bin/sh` stub into `dir` (a fresh temp dir by default). Every call
// appends its arguments to `log`; the caller decides how `dir` reaches PATH.
function writeShellStub(t, name, lines, dir = tempDir(t, "mcr-stub-")) {
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(
    path.join(dir, name),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      ...lines,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { dir, log };
}

// The calls a shell stub logged, in order: the reader sits with the writer that owns `calls.log`.
function loggedCalls(log) {
  return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
}

function listenStub(t, handler) {
  const server = http.createServer(handler);
  return listenLocal(server).then((port) => {
    t.after(() => closeServer(server));
    return `http://127.0.0.1:${port}`;
  });
}

// --- the broker process ---
// The broker is standalone JavaScript, so its process tests use this module and never the artifact.

const BROKER = path.join(__dirname, "..", "broker", "broker.mjs");
// A port nothing listens on: the broker reaches it only when a request is proxied.
const BROKER_DEAD_UPSTREAM = "http://127.0.0.1:1";

function brokerEnv({ port, upstream, secrets }) {
  return {
    ...process.env,
    MCR_BROKER_PORT: String(port),
    MCR_BROKER_UPSTREAM: upstream,
    MCR_BROKER_SECRET: "KEY",
    MCR_SECRETS: secrets,
  };
}

// A secrets file in `dir` (a fresh temp dir by default), holding `text`; absent `text` leaves it missing.
function writeSecrets(t, text, dir = tempDir(t)) {
  const file = path.join(dir, "secrets.env");
  if (text !== undefined) fs.writeFileSync(file, text);
  return file;
}

// Run the broker to its exit, for a case that fails before it listens.
function runBrokerSync(env) {
  return spawnSync(process.execPath, [BROKER], { env, encoding: "utf8" });
}

async function startBroker(t, { port, upstream, secrets }) {
  const { child, stderr } = spawnNode(t, [BROKER], {
    env: brokerEnv({ port, upstream, secrets }),
  });

  await waitUntil(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (response.ok || response.status === 503) return true;
      } catch {
        // The broker is not listening yet.
      }
      if (childExited(child)) {
        throw new Error(`broker did not start: ${stderr()}`);
      }
      return false;
    },
    { onTimeout: () => `broker did not start: ${stderr()}` },
  );
}

// A started broker on a free port, reading `secretsText`; returns the port.
async function startBrokerFixture(
  t,
  secretsText,
  upstream = BROKER_DEAD_UPSTREAM,
) {
  const port = await closedPort();
  await startBroker(t, {
    port,
    upstream,
    secrets: writeSecrets(t, secretsText),
  });
  return port;
}

async function healthz(port) {
  const response = await fetch(`http://127.0.0.1:${port}/healthz`);
  return { status: response.status, body: await response.json() };
}

// The upstream rule both sides implement: an http(s) origin with no userinfo, path, query or
// hash. `problem` is what mcr's own wording distinguishes; the broker words its refusal itself.
// One table serves both validators, so a rule change cannot land on one side only.
const UPSTREAM_CASES = [
  { url: "https://api.example.com", accepted: true },
  { url: "https://api.example.com/", accepted: true },
  // mcr strips trailing slashes before it validates.
  { url: "https://api.example.com///", accepted: true },
  { url: "http://127.0.0.1:8080", accepted: true },
  { url: "https://[::1]:8080", accepted: true },
  { url: "ftp://api.example.com", accepted: false, problem: "invalid" },
  { url: "api.example.com", accepted: false, problem: "invalid" },
  { url: "https://api. example.com", accepted: false, problem: "invalid" },
  { url: "https:///v1", accepted: false, problem: "invalid" },
  // mcr strips trailing slashes before it validates, so it quotes "http:" here.
  { url: "http://", accepted: false, problem: "invalid", mcrMessage: "invalid --upstream: 'http:'" },
  { url: "https://", accepted: false, problem: "invalid", mcrMessage: "invalid --upstream: 'https:'" },
  // An absent value is a missing flag, not a malformed URL.
  {
    url: "",
    accepted: false,
    problem: "invalid",
    mcrMessage: "broker install needs --upstream URL --secret-name NAME --provider ID",
  },
  { url: "HTTPS://api.example.com", accepted: false, problem: "invalid" },
  { url: "https://api.example.com:99999", accepted: false, problem: "invalid" },
  { url: "https://user@api.example.com", accepted: false, problem: "invalid" },
  { url: "https://user:pass@api.example.com", accepted: false, problem: "invalid" },
  { url: "https://@api.example.com", accepted: false, problem: "invalid" },
  { url: "https://api.example.com/v1", accepted: false, problem: "path" },
  { url: "https://api.example.com?x=1", accepted: false, problem: "path" },
  { url: "https://api.example.com#x", accepted: false, problem: "path" },
];

// The message mcr prints for a refused upstream.
function upstreamMessage({ url, problem, mcrMessage }) {
  if (mcrMessage !== undefined) return mcrMessage;
  return problem === "path"
    ? `invalid --upstream: give the origin without a path: '${url}'`
    : `invalid --upstream: '${url}'`;
}

// Collect what a case logs on stderr, restored by the test runner.
function captureConsoleError(t) {
  const calls = [];
  t.mock.method(console, "error", (...args) => {
    calls.push(args.join(" "));
  });
  return calls;
}

module.exports = {
  BROKER,
  BROKER_DEAD_UPSTREAM,
  brokerEnv,
  captureConsoleError,
  clearMcrEnv,
  closedPort,
  closeServer,
  childExited,
  definedEnv,
  healthz,
  listenLocal,
  listenStub,
  loggedCalls,
  mcrEnv,
  runBrokerSync,
  spawnNode,
  startBroker,
  startBrokerFixture,
  takenPort,
  UPSTREAM_CASES,
  upstreamMessage,
  tempDir,
  waitUntil,
  writeSecrets,
  writeShellStub,
};
