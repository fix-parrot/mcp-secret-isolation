"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  assertOwnerMode,
  captureExit,
  homeDir,
  mcr,
  runCli,
  tempDir,
  useEnv,
  withUnreadablePath,
} = require("./helpers");
const { clearMcrEnv } = require("./support");

// Where the program reads and writes: the router pin, the human config paths, and the
// service-tree resolvers with their MCR_* overrides. Split out of artifact.test.js, which keeps
// the dispatch, the artifact-load and the service-tree install tests. Names are unchanged: a
// test belongs to the file whose subject it reads and writes, not to the module it requires.

// Every CLI child that reads the pin must die on it before it prints a row or asks npm: exit 1,
// stderr carries files.ts's own sentence, and no `  router:` row, the first line `mcr status`
// prints. An empty PATH proves npm was never asked: requireNpm is upgrade's next call.
function assertClisDieOnPin(t, errno) {
  const env = { ...clearMcrEnv(), PATH: tempDir(t, "mcr-empty-path-") };
  for (const args of [["upgrade", "--router-only", "--check"], ["status"]]) {
    const result = runCli(args, { env });
    assert.equal(result.status, 1, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`cannot read .*router-version: ${errno}`));
    assert.doesNotMatch(result.stdout, /^ {2}router:/m, result.stdout);
  }
}

// In-process: the pin reader dies with its own sentence, never with a bare system error.
function assertPinDies(message) {
  assert.equal(captureExit(() => mcr.__test.routerVersion(), 1).stderr, message);
}

test("routerVersion reads the pin, falls back, and rejects a bad value", async (t) => {
  const home = homeDir(t);
  const file = mcr.__test.versionFile(home);

  assert.equal(mcr.__test.routerVersion(), "4.0.2");

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "4.1.2\n");
  assert.equal(mcr.__test.routerVersion(), "4.1.2");

  // A 000 pin must be reported, not replaced; the helper's subtest skips it under root.
  const pinnedMode = fs.statSync(file).mode & 0o777;
  await withUnreadablePath(
    t,
    "a pin no human uid can read is reported, not replaced",
    file,
    () => {
      assertPinDies(`mcr: cannot read ${file}: EACCES: permission denied, open '${file}'\n`);
      assertClisDieOnPin(t, "EACCES");
    },
  );
  // The after-hook has put the mode back; a failed read must not have eaten the pin.
  assert.equal(fs.readFileSync(file, "utf8"), "4.1.2\n");
  assertOwnerMode(file, pinnedMode);

  // A directory for the pin is the same branch root reaches: root reads a 000 file.
  fs.rmSync(file);
  fs.mkdirSync(file);
  assertPinDies(`mcr: cannot read ${file}: EISDIR: illegal operation on a directory, read\n`);
  assertClisDieOnPin(t, "EISDIR");
  fs.rmdirSync(file);

  fs.writeFileSync(file, "4.x\n");
  assertPinDies(`mcr: invalid router version in ${file}: '4.x'\n`);
});

test("writeRouterVersion records the pin with the directory 0700 and the file 0600", (t) => {
  const home = homeDir(t);

  mcr.__test.writeRouterVersion("4.2.0");

  const file = mcr.__test.versionFile(home);
  assert.equal(fs.readFileSync(file, "utf8"), "4.2.0\n");
  assertOwnerMode(file, 0o600);
  assertOwnerMode(mcr.__test.mcrConfigDir(home), 0o700);
});

test("human paths follow the HOME environment at call time", (t) => {
  const first = tempDir(t);
  const second = tempDir(t);
  useEnv(t, { HOME: first });

  assert.equal(mcr.__test.versionFile(), mcr.__test.versionFile(first));
  assert.equal(mcr.__test.userMcpJson(), mcr.__test.userMcpJson(first));

  process.env.HOME = second;

  assert.equal(mcr.__test.versionFile(), mcr.__test.versionFile(second));
  assert.equal(mcr.__test.userMcpJson(), mcr.__test.userMcpJson(second));
});

test("the service tree resolvers share one layout", (t) => {
  useEnv(t, clearMcrEnv());
  const home = mcr.__test.RHOME;
  const bin = path.join(home, "bin");
  const nodeBin = path.join(home, "opt", "node", "bin");

  assert.equal(mcr.__test.serviceMcrPath(), path.join(bin, "mcr"));
  assert.equal(mcr.__test.serviceNodePath(), path.join(nodeBin, "node"));
  assert.equal(mcr.__test.serviceNpmPath(), path.join(nodeBin, "npm"));
  assert.equal(mcr.__test.serviceAdminPath(), path.join(bin, "mcr-admin"));
  assert.equal(mcr.__test.serviceRouterPath(), path.join(bin, "router-wrapper"));
  assert.equal(mcr.__test.serviceBrokerPath(), path.join(bin, "broker.mjs"));
  assert.equal(mcr.__test.serviceTmpDir(), path.join(home, "tmp"));
});

test("every path override the program reads is cleared by the test harness", () => {
  const cleared = Object.keys(clearMcrEnv()).sort();
  const overrides = [...mcr.__test.PATH_OVERRIDES].sort();
  const bridgeIds = Object.values(mcr.__test.BRIDGE_ENV).sort();
  assert.deepEqual(cleared, [...overrides, ...bridgeIds].sort());
});

test("service paths honor the override variables", (t) => {
  const root = tempDir(t);
  const home = path.join(root, "service-home");
  useEnv(t, { ...clearMcrEnv(), MCR_SERVICE_HOME: home });

  const secrets = path.join(root, "secrets.env");
  const routerConfig = path.join(root, "router", "mcp.json");
  const runDir = path.join(root, "run");
  const serviceMcr = path.join(root, "bin", "mcr");
  const serviceNode = path.join(root, "node");
  const bridgePlist = path.join(root, "bridge.plist");
  const brokerPlist = path.join(root, "broker.plist");
  const helper = path.join(root, "helper", "mcr");
  const cases = [
    ["MCR_SECRETS_ENV", secrets, [["secretsEnv", secrets]]],
    [
      "MCR_SERVICE_HOME",
      home,
      [
        ["serviceHome", home],
        ["serviceMcrPath", path.join(home, "bin", "mcr")],
        ["serviceNodePath", path.join(home, "opt", "node", "bin", "node")],
      ],
    ],
    ["MCR_PENDING_RESTART", path.join(root, "pending.json"), [
      ["restartMarkerFile", path.join(root, "pending.json")],
    ]],
    ["MCR_ROUTER_CONFIG", routerConfig, [["routerConfigPath", routerConfig]]],
    [
      "MCR_RUN_DIR",
      runDir,
      [
        ["runDir", runDir],
        ["adminSock", path.join(runDir, "admin.sock")],
        ["mcpSock", path.join(runDir, "mcp.sock")],
      ],
    ],
    ["MCR_SERVICE_MCR", serviceMcr, [["serviceMcrPath", serviceMcr]]],
    ["MCR_SERVICE_NODE", serviceNode, [["serviceNodePath", serviceNode]]],
    ["MCR_BRIDGE_PLIST", bridgePlist, [["bridgePlistPath", bridgePlist]]],
    ["MCR_BROKER_PLIST", brokerPlist, [["brokerPlistPath", brokerPlist]]],
    ["MCR_HELPER_PATH", helper, [["helperPath", helper]]],
    ["MCR_ROUTER_ENTRY", "/svc/router/index.js", [["routerEntry", "/svc/router/index.js"]]],
  ];
  // Every override the program reads has a case here, so a new one cannot ship unpinned.
  assert.deepEqual(
    cases.map(([envKey]) => envKey).sort(),
    [...mcr.__test.PATH_OVERRIDES].sort(),
  );
  for (const [envKey, value, checks] of cases) {
    useEnv(t, { [envKey]: value });
    for (const [getter, expected] of checks) {
      assert.equal(mcr.__test[getter](), expected, `${getter} from ${envKey}`);
    }
  }
});
