"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureExit,
  homeDir,
  literalSecret,
  mcr,
  offlineEnv,
  readUserConfig,
  runCli,
  runCliAsync,
  tempDir,
  userConfigFile,
  withBridge,
} = require("./helpers");

// The interactive add script: name, description, target, env name, "not a secret", value.
function prompt(value) {
  return `demo\ndemo server\ndemo-package\nFOO\nn\n${value}\n\n`;
}

test("mcr add keeps a literal env value in the user router", (t) => {
  const env = offlineEnv(t);
  const result = runCli(["add"], { input: prompt("plain-value"), env });

  assert.equal(result.status, 0, result.stderr);
  const config = readUserConfig(env.HOME);
  assert.equal(config.mcpServers.demo.env.FOO, "plain-value");
});

function addArgs({ source = "demo-package", extra = [], description = "demo server" } = {}) {
  return ["add", "demo", "--description", description, source, ...extra];
}

const HTTP_URL = "https://example.test/mcp";

function httpArgs(...headers) {
  const extra = headers.flatMap((header) => ["--header", header]);
  return addArgs({ source: HTTP_URL, extra });
}

// The stub answers in this process, so the CLI child must not block it, and records each request.
async function stubbedAddRun(t, args, reply) {
  const sent = [];
  const server = net.createServer((conn) => {
    conn.on("error", () => {});
    conn.on("data", (chunk) => {
      const text = chunk.toString();
      if (!text.includes("\n")) return;
      sent.push(JSON.parse(text));
      conn.end(reply);
    });
  });
  const dir = tempDir(t);
  await new Promise((resolve) => server.listen(`${dir}/admin.sock`, resolve));
  t.after(() => server.close());
  const env = offlineEnv(t, { MCR_RUN_DIR: dir });
  return { env, sent, result: await runCliAsync(t, args, { env }) };
}

function runFlagForm(t, args, input) {
  const env = offlineEnv(t);
  return { env, result: runCli(args, { input, env }) };
}

async function runAdd(t, args, { bridge = false, adminReply, input } = {}) {
  if (bridge) {
    return withBridge(t, ({ env }) => ({
      env,
      result: runCli(args, { input, env }),
    }));
  }
  if (adminReply !== undefined) return stubbedAddRun(t, args, adminReply);
  return runFlagForm(t, args, input);
}

test("mcr add with flags writes a stdio server without prompting", (t) => {
  const { env, result } = runFlagForm(t, addArgs({ extra: ["--env", "FOO=plain-value"] }));

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Server name|Description/);
  const config = readUserConfig(env.HOME);
  assert.deepEqual(config.mcpServers.demo.args, ["-y", "demo-package"]);
  assert.equal(config.mcpServers.demo.env.FOO, "plain-value");
});

test("mcr add stores a relative local target resolved", (t) => {
  const env = offlineEnv(t);
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "server.js"), "");
  const result = runCli(addArgs({ source: "./server.js" }), { env, cwd: dir });

  assert.equal(result.status, 0, result.stderr);
  const config = readUserConfig(env.HOME);
  assert.equal(config.mcpServers.demo.command, "node");
  assert.deepEqual(config.mcpServers.demo.args, [path.join(fs.realpathSync(dir), "server.js")]);
});

// The writer's request as the wire; tests/bridge.test.js asserts the parser reads this tail back.
test("mcr add sends the exact add-http tail to the admin socket", async (t) => {
  const { env, result, sent } = await stubbedAddRun(
    t,
    httpArgs("Authorization: Bearer tok-a", "X-Tenant: eu"),
    mcr.__test.formatExitTrailer(0),
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /demo sends its configured header; no login needed/);
  assert.deepEqual(sent, [[
    "add-http", "demo", "https://example.test/mcp", "--description", "demo server",
    "--header", "Authorization: Bearer tok-a", "--header", "X-Tenant: eu",
  ]]);
  assert.equal(fs.existsSync(userConfigFile(env.HOME)), false);
});

// The userServerEntry spec every case starts from, so a case names only what it varies.
function demoUserSpec(target = "demo-package", envs = []) {
  return { name: "demo", description: "demo server", target, envs };
}

test("a local directory or tarball takes the npx form in the user router", (t) => {
  const dir = tempDir(t);
  const pkgDir = path.join(dir, "pkg");
  fs.mkdirSync(pkgDir);
  const tarball = path.join(dir, "demo.tgz");
  const script = path.join(dir, "server.js");
  for (const file of [tarball, script]) fs.writeFileSync(file, "");

  for (const [target, command] of [[pkgDir, "npx"], [tarball, "npx"], [script, "node"]]) {
    const entry = mcr.__test.userServerEntry(demoUserSpec(target));
    assert.equal(entry.command, command, target);
    assert.equal(entry.args.at(-1), target, target);
  }
});

test("a user-router entry refuses a secret reference instead of dropping it", (t) => {
  const home = homeDir(t);

  const spec = demoUserSpec("demo-package", [{ kind: "secret", name: "FOO" }]);
  const { stderr } = captureExit(() => mcr.__test.userServerEntry(spec), 1);

  const wanted = 'mcr: "demo" needs the secret FOO; the user router runs without secrets\n';
  assert.equal(stderr, wanted);
  // The refusal comes before the writer, so the user router was not created.
  assert.equal(fs.existsSync(userConfigFile(home)), false);
});

test("a user router entry takes only literal env values", (t) => {
  const home = homeDir(t);
  const built = mcr.__test.userServerEntry(
    demoUserSpec("demo-package", [{ kind: "literal", name: "FOO", value: "plain" }]),
  );
  mcr.__test.addUserEntry("demo", built);

  const entry = mcr.__test.loadUserConfig().mcpServers.demo;
  assert.deepEqual(entry.env, { FOO: "plain" });
  // The placement rule is what keeps a bare secret out: such a spec never reaches this writer.
  assert.equal(mcr.__test.userRouterSafe({ ...entry, env: { FOO: "${FOO}" } }), false);
  assert.ok(fs.existsSync(userConfigFile(home)));
});

// The answers more than one row asserts: the uninstalled tree, the failed add, a literal secret.
const NOT_INSTALLED = { status: 1, stderr: /is missing; run: mcr install/ };
const HTTP_BRIDGE_FAILURE = { bridge: true, status: 1, stderr: /could not add the HTTP server/ };
const LITERAL_SECRET_REFUSAL = { status: 2, stderr: /must not travel in argv/ };

const ADD_CASES = [
  {
    name: "mcr add sends a ${VAR} reference to the secure router",
    args: ["add"],
    input: prompt("${BAR}"),
    ...NOT_INSTALLED,
  },
  {
    name: "mcr add rejects a literal secret typed as an env value",
    args: ["add"],
    input: prompt(literalSecret()),
    status: 1,
    stderr: /looks like a literal secret/,
  },
  {
    name: "mcr add with flags requires a description",
    args: ["add", "demo", "demo-package"],
    status: 2,
    stderr: /--description is required/,
  },
  {
    name: "mcr add with flags rejects unknown options",
    args: addArgs({ extra: ["--bogus"] }),
    status: 2,
    stderr: /bogus/,
  },
  {
    name: "mcr add refuses a path-like target that is not a file",
    args: addArgs({ source: "./missing-server.js" }),
    status: 1,
    stderr: /local server file not found: \.\/missing-server\.js/,
  },
  {
    name: "mcr add sends a ${VAR} target to the secure router",
    args: addArgs({ source: "demo-${TOKEN}" }),
    ...NOT_INSTALLED,
  },
  {
    name: "mcr add treats an unterminated ${VAR as a secret reference",
    args: addArgs({ extra: ["--env", "FOO=${BAR"] }),
    ...NOT_INSTALLED,
  },
  {
    name: "mcr add with flags rejects a literal secret in --env",
    args: addArgs({ extra: ["--env", `FOO=${literalSecret()}`] }),
    ...LITERAL_SECRET_REFUSAL,
  },
  {
    name: "mcr add with flags reports a secret that is not stored",
    args: addArgs({ extra: ["--env", "NOPE"] }),
    bridge: true,
    status: 1,
    stderr: /secret NOPE is not stored; run: mcr secret NOPE/,
  },
  {
    name: "mcr add with flags hands a stored secret to install-server",
    args: addArgs({ extra: ["--env", "MCR_SEED_KEY"] }),
    bridge: true,
    ...NOT_INSTALLED,
  },
  {
    name: "mcr add with flags refuses --env for an HTTP server",
    args: addArgs({ source: HTTP_URL, extra: ["--env", "FOO=plain-value"] }),
    status: 2,
    stderr: /--env is not supported for an HTTP server/,
  },
  {
    name: "mcr add with flags passes headers to the bridge",
    args: httpArgs("Authorization: Bearer ${MCR_SEED_KEY}"),
    ...HTTP_BRIDGE_FAILURE,
  },
  {
    name: "mcr add with flags reports a header secret that is not stored",
    args: httpArgs("Authorization: Bearer ${JIRA_TOKEN}"),
    bridge: true,
    status: 1,
    stderr: /secret JIRA_TOKEN is not stored; run: mcr secret JIRA_TOKEN/,
  },
  {
    name: "mcr add with flags rejects a literal secret in --header",
    args: httpArgs(`Authorization: Bearer ${literalSecret()}`),
    ...LITERAL_SECRET_REFUSAL,
  },
  {
    name: "mcr add with flags rejects a malformed --header",
    args: httpArgs("Authorization"),
    status: 2,
    stderr: /expected "Name: value"/,
  },
  {
    name: "mcr add with flags refuses --header for a stdio server",
    args: addArgs({
      extra: ["--header", "Authorization: Bearer ${MCR_SEED_KEY}"],
    }),
    status: 2,
    stderr: /--header is only for an HTTP server/,
  },
  {
    name: "mcr add with flags leaves a header default to the router",
    args: httpArgs("Authorization: Bearer ${MISSING_TOKEN:-fallback}"),
    stderrNot: /is not stored/,
    ...HTTP_BRIDGE_FAILURE,
  },
  {
    // The admin socket answers the stored-secret question with a failed `secrets` command: an
    // unanswered store is not an empty one, so the hint is the whole answer.
    name: "mcr add with flags stops with the bridge hint when the admin cannot answer secrets",
    args: httpArgs("Authorization: Bearer ${JIRA_TOKEN}"),
    adminReply: mcr.__test.formatExitTrailer(1),
    silent: true,
    status: 1,
    stderr: /^mcr: the bridge is not reachable; run: mcr doctor\n$/,
  },
];

// Every row names its exit code: a row that forgot one used to skip the assertion silently.
test("every add case pins an exit code", () => {
  for (const c of ADD_CASES) {
    assert.equal(typeof c.status, "number", `${c.name} has no status`);
  }
});

for (const c of ADD_CASES) {
  test(c.name, async (t) => {
    const { env, result } = await runAdd(t, c.args, c);

    assert.equal(result.status, c.status, result.stderr);
    if (c.stderrNot !== undefined) {
      assert.doesNotMatch(result.stderr, c.stderrNot);
    }
    if (c.silent === true) assert.equal(result.stdout, "", result.stderr);
    assert.match(result.stderr, c.stderr);
    // Every row is a refusal, so it ends before the writer: no user router config.
    assert.equal(fs.existsSync(userConfigFile(env.HOME)), false);
  });
}

test("mcr add reports the shared description message", (t) => {
  const { env, result } = runFlagForm(t, [
    "add", "demo", "--description", "x".repeat(301), "demo-package",
  ]);

  assert.equal(result.status, 2, result.stderr);
  assert.equal(
    result.stderr,
    "mcr: description is too long (max 300 chars)\n",
  );
  assert.equal(fs.existsSync(userConfigFile(env.HOME)), false);
});

test("mcr add --help prints the flag form", () => {
  const result = runCli(["add", "--help"]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /mcr add <name> <target> --description TEXT <url \| package \| path>/,
  );
});
