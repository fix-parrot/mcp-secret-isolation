"use strict";

// The install sequence of src/install.ts: `mcr install` driven end to end over a stub world, which is
// the only way the suite reaches runInstall. The plan above the confirmation and the steps below it
// read one array, and the credentials step deletes the human copies only when the migration adopted
// the config: that order and that coupling are what these rows pin. The deletion's own unit rows,
// and the two if-missing installers it calls, live in tests/install-keep.test.js and
// tests/install-migrate.test.js.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { CLI, mcr, offlineEnv, runChild, stubBridge, stubExecutable, sudoCaseStub, tempDir } =
  require("./helpers");

// The answers that keep the run off the network: the pinned Node and the pinned router are already
// installed, so neither the Node download nor the npm registry is reached.
const NODE_VERSION = mcr.__test.NODE_VERSION;
const ROUTER_VERSION = mcr.__test.DEFAULT_ROUTER_VERSION;

// The sudo world for one install: the service account is absent, so the create path runs; the
// `/bin/test -f` probes answer what the case says is there; the Node and router `--version` probes
// answer the pinned versions; every other call, the installs and the links and launchctl, succeeds.
// `stubExecutable` logs each call's argv.
function stubInstallSudo(t, { routerConfig, secrets, secureConfig }) {
  return sudoCaseStub(t, [
    '  *"dscl . -read"*) exit 1 ;;',
    `  "/bin/test -f ${secrets}") exit 1 ;;`,
    `  "/bin/test -f ${routerConfig}") exit ${secureConfig ? 0 : 1} ;;`,
    `  *"${mcr.__test.ROUTER_ENTRY} --version"*) echo ${ROUTER_VERSION} ;;`,
    `  *"bin/node --version"*) echo ${NODE_VERSION} ;;`,
  ]);
}

// The confirmation reads stdin and the stub admin socket answers from this process, so the CLI runs
// as an async child with a piped stdin: a synchronous spawn would starve the socket, and an ignored
// stdin would stop the confirmation before any step ran.
function runInstallChild(t, env) {
  return runChild(t, [CLI, "install"], { env, input: "y\n" });
}

// One `mcr install` over that world: `humanConfig` is what the human router config holds, when there
// is one, and `secureConfig` whether the service router config is already live. The confirmation is
// answered yes, so the steps run and not only the plan; what they write is read back through the same
// path helpers the product uses, so a row cannot pass because it checked a file nothing writes.
async function installRun(t, { humanConfig, secureConfig }) {
  const home = tempDir(t);
  const service = path.join(home, "service");
  const routerConfig = path.join(service, "router-mcp.json");
  const secrets = path.join(service, "secrets.env");
  if (secureConfig) {
    fs.mkdirSync(path.dirname(routerConfig), { recursive: true });
    fs.writeFileSync(routerConfig, '{\n  "mcpServers": {}\n}\n');
  }
  if (humanConfig !== undefined) {
    const human = mcr.__test.mainMcpJson(home);
    fs.mkdirSync(path.dirname(human), { recursive: true });
    fs.writeFileSync(human, `${JSON.stringify(humanConfig)}\n`);
  }
  // The admin socket the bridge would answer on, and the rest of the privileged world.
  const bridge = await stubBridge(t, `servers\n${mcr.__test.formatExitTrailer(0)}`);
  stubInstallSudo(t, { routerConfig, secrets, secureConfig });
  for (const name of ["npm", "npx", "ps", "launchctl", "tmutil"]) stubExecutable(t, name, ["exit 0"], { env: true });
  stubExecutable(t, "dscl", ["exit 1"], { env: true });
  const env = offlineEnv(t, {
    HOME: home,
    MCR_SERVICE_HOME: service,
    MCR_ROUTER_CONFIG: routerConfig,
    MCR_SECRETS_ENV: secrets,
    MCR_HELPER_PATH: path.join(home, "missing-helper"),
    ...bridge.env,
  });
  return { home, result: await runInstallChild(t, env) };
}

// One row per install step, in the order install.ts lists them: `plan` is the sentence the plan prints
// above the confirmation, `run` is the line the step prints while it works. The user-files step prints
// nothing, so its row has no banner and the files below are what prove it ran.
const STEPS = [
  { plan: "create group/user", run: "== user and group" },
  { plan: "install pinned Node", run: `== pinned Node ${NODE_VERSION}` },
  { plan: "install the service program", run: "== service program and launchers" },
  { plan: "install mcr and the Node launchers", run: null },
  { plan: "create an empty secrets.env in the service home", run: "== secrets file" },
  { plan: "on the first install and keep the live one afterwards", run: "== router config split and migration" },
  { plan: "remove the human copy of credentials.json", run: "no credentials.json in the main-user config dir" },
  { plan: `install the launchd daemon ${mcr.__test.BRIDGE_LABEL}`, run: "== launchd daemon (bridge)" },
  { plan: "install a root-owned helper", run: "== root-owned helper" },
];

// The markers must each appear, in this order; the failure names the first that is missing.
function assertInOrder(text, markers, what) {
  const at = markers.map((marker) => text.indexOf(marker));
  const missing = markers[at.indexOf(-1)];
  assert.equal(missing, undefined, `${what}: '${missing}' never printed\n${text}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), `${what} order\n${text}`);
}

const HUMAN_CONFIG = {
  mcpServers: {
    demo: { type: "stdio", command: "node", args: ["server.js"], description: "demo server" },
  },
};

test("install deletes the human config once the migration adopts it", async (t) => {
  const { home, result } = await installRun(t, { humanConfig: HUMAN_CONFIG, secureConfig: false });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /user router: demo -> /, result.stdout);
  assert.equal(fs.existsSync(mcr.__test.mainMcpJson(home)), false, "the adopted human config is gone");
  assert.equal(fs.existsSync(mcr.__test.mainCfgDir(home)), false, "the directory the deletion emptied goes too");
});

test("install keeps both human copies when a secure config is already live", async (t) => {
  const { home, result } = await installRun(t, { humanConfig: HUMAN_CONFIG, secureConfig: true });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the live secure config is kept/, result.stdout);
  assert.equal(fs.readFileSync(mcr.__test.mainMcpJson(home), "utf8"), `${JSON.stringify(HUMAN_CONFIG)}\n`);
  assert.ok(fs.existsSync(mcr.__test.mainCfgDir(home)), "the directory that holds it stays");
});

test("install prints the plan and then runs every step in that order", async (t) => {
  const { home, result } = await installRun(t, { humanConfig: undefined, secureConfig: false });

  assert.equal(result.status, 0, result.stderr);
  const prompt = result.stdout.indexOf("Proceed?");
  assert.ok(prompt > 0, "the plan prints above the confirmation\n" + result.stdout);
  assertInOrder(result.stdout.slice(0, prompt), STEPS.map((s) => s.plan), "the plan");
  assertInOrder(result.stdout.slice(prompt), STEPS.map((s) => s.run).filter(Boolean), "the steps");
  // The user-files step prints nothing, so the files it leaves behind are the proof it ran; the human
  // CLI launcher rides along because that is the path a client entry points at.
  for (const written of [
    mcr.__test.nodePathFile(home),
    mcr.__test.launcherUserRouter(home),
    mcr.__test.launcherMcp(home),
  ]) assert.ok(fs.existsSync(written), `${written} is what the silent steps leave behind`);
});
