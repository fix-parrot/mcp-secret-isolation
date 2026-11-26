"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  PINNED_ARGS,
  ROUTERUSER,
  captureExit,
  expectMcrDie,
  homeDir,
  humanConfigFile,
  mcr,
} = require("./helpers");
const { closedPort, listenStub } = require("./support");

// A /healthz stub for brokerHealth: the row's status and body, and the URL it must be asked for.
async function healthStub(t, status, payload) {
  return listenStub(t, (request, response) => {
    assert.equal(request.url, "/healthz");
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
}

// The health responses a running broker serves, and the state brokerHealth reads from each.
const HEALTH_ROWS = [
  {
    status: 200,
    payload: { ok: true, upstream: "https://api.example.test", requests: 7 },
    expected: { state: "ok", detail: "https://api.example.test (requests: 7)" },
  },
  {
    status: 503,
    payload: { ok: false },
    expected: { state: "no-key", detail: "the broker is running, but the key is unavailable" },
  },
];

test("brokerHealth maps ok, no-key, and down", async (t) => {
  for (const { status, payload, expected } of HEALTH_ROWS) {
    const url = await healthStub(t, status, payload);
    assert.deepEqual(await mcr.__test.brokerHealth(url), expected);
  }

  const downPort = await closedPort();
  const down = await mcr.__test.brokerHealth(`http://127.0.0.1:${downPort}`);
  assert.equal(down.state, "down");
  assert.ok(down.detail.length > 0, "the down state carries a detail");
});

test("readHumanConfig returns null when the human config is absent", (t) => {
  const home = homeDir(t);

  assert.equal(mcr.__test.readHumanConfig(), null);
  assert.equal(fs.existsSync(humanConfigFile(home)), false);
});

test("readHumanConfig parses the human config", (t) => {
  const home = homeDir(t);
  const file = humanConfigFile(home);
  const config = {
    mcpServers: {
      demo: {
        type: "stdio",
        command: "node",
        args: ["server.js"],
      },
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);

  assert.deepEqual(mcr.__test.readHumanConfig(), config);
});

test("readHumanConfig dies on unreadable or non-object input", (t) => {
  const home = homeDir(t);
  const file = humanConfigFile(home);
  fs.mkdirSync(file, { recursive: true });

  // A directory cannot be read at all, so the message says so instead of calling it invalid JSON.
  const unreadable = captureExit(() => mcr.__test.readHumanConfig(), 1).stderr;
  assert.ok(unreadable.startsWith(`mcr: cannot read ${file}: `), unreadable);

  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, "[]\n");

  expectMcrDie(
    () => mcr.__test.readHumanConfig(),
    `invalid ${file}: expected an object`,
  );
});

test("bridgePlistDict carries the pinned program arguments and settings", () => {
  const dict = mcr.__test.bridgePlistDict();

  assert.deepEqual(dict.ProgramArguments, PINNED_ARGS);
  assert.equal(dict.Umask, 63);
  assert.equal(dict.Label, "dev.mcr.bridge");
  assert.deepEqual(Object.keys(dict.EnvironmentVariables).sort(), [
    "MCR_CLIENT_GID",
    "MCR_CLIENT_UID",
    "MCR_SERVICE_GID",
    "MCR_SERVICE_HOME",
    "MCR_SERVICE_UID",
  ]);
  assert.equal(
    dict.EnvironmentVariables.MCR_CLIENT_UID,
    String(process.getuid()),
  );
  assert.equal(
    dict.EnvironmentVariables.MCR_CLIENT_GID,
    String(process.getgid()),
  );
  assert.equal(dict.EnvironmentVariables.MCR_SERVICE_UID, "499");
  assert.equal(dict.EnvironmentVariables.MCR_SERVICE_GID, "499");
  assert.equal(
    dict.EnvironmentVariables.MCR_SERVICE_HOME,
    ROUTERUSER,
  );
  assert.equal(dict.RunAtLoad, true);
  assert.equal(dict.KeepAlive, true);
  assert.equal(dict.StandardOutPath, mcr.__test.BRIDGE_LOG);
  assert.equal(dict.StandardErrorPath, mcr.__test.BRIDGE_LOG);
});

test("brokerClientSteps prints the provider block and the auth commands", () => {
  const text = mcr.__test.brokerClientSteps("acme").join("\n");
  assert.match(text, /works with any client/);
  assert.match(text, /providers/);
  assert.match(
    text,
    /"acme": \{ "settings": \{ "baseURL": "http:\/\/127\.0\.0\.1:8787\/api\/v1" \} \}/,
  );
  assert.match(text, /opencode auth logout acme/);
  assert.match(text, /opencode auth login acme --method key/);
  assert.match(text, /local-broker/);
  assert.match(text, /another client/);
});
