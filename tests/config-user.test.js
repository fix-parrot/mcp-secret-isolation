"use strict";

// The user router config: which servers move there and the I/O around ~/.config/mcr/user-router/mcp.json.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureExit,
  captureReturn,
  demoServer,
  homeDir,
  literalSecret,
  mcr,
  readUserConfig,
  stubExecutable,
  userConfigFile,
} = require("./helpers");

test("serversWithLiteralSecrets finds sk- values and skips references", () => {
  const servers = {
    plain: { env: { A: literalSecret() } },
    ref: { env: { A: "${A}" } },
    mixed: { env: { A: literalSecret() + "${A}" } },
  };
  assert.deepEqual(
    mcr.__test.serversWithLiteralSecrets(servers),
    ["mixed", "plain"],
  );
});

test("splitUserServers moves no-secret stdio servers", () => {
  const config = {
    mcpServers: {
      browser: { command: "npx", args: ["@playwright/mcp@latest"] },
      plain: { command: "node", args: ["server.js"] },
      http: { type: "http", url: "https://example.test/mcp" },
      secret: { command: "npx", env: { A: "${A}" } },
      literal: { command: "npx", env: { A: literalSecret() } },
    },
  };
  const { value: result, stderr } = captureReturn(() =>
    mcr.__test.splitUserServers(config),
  );
  const { moved, kept } = result;
  assert.deepEqual(Object.keys(moved).sort(), ["browser", "plain"]);
  assert.equal(moved.browser.args[0], "-y");
  assert.deepEqual(moved.plain.args, ["server.js"]);
  assert.deepEqual(Object.keys(kept).sort(), ["http", "literal", "secret"]);
  assert.ok("browser" in config.mcpServers);
  assert.ok("plain" in config.mcpServers);
  assert.deepEqual(config.mcpServers.browser.args, ["@playwright/mcp@latest"]);
  assert.equal(
    stderr,
    "mcr: secret references a secret — left in the secure router\n" +
      "mcr: literal holds a literal secret — left in the secure router\n",
  );
});

test("isStdioEntry accepts an absent type and rejects a URL entry", () => {
  assert.equal(mcr.__test.isStdioEntry({ command: "npx" }), true);
  assert.equal(mcr.__test.isStdioEntry({ type: "stdio", command: "npx" }), true);
  assert.equal(mcr.__test.isStdioEntry({ type: null, command: "npx" }), true);
  assert.equal(mcr.__test.isStdioEntry({ type: "http", url: "https://x" }), false);
  assert.equal(mcr.__test.isStdioEntry({ command: "npx", url: "https://x" }), false);
  assert.equal(mcr.__test.isStdioEntry(null), false);
  assert.equal(mcr.__test.isStdioEntry([]), false);
});

test("userRouterSafe vetoes a secret in any entry value", () => {
  assert.equal(
    mcr.__test.userRouterSafe({ command: "npx", args: ["demo-package"] }),
    true,
  );
  assert.equal(
    mcr.__test.userRouterSafe({ command: "node", args: ["--token=${T}"] }),
    false,
  );
  assert.equal(
    mcr.__test.userRouterSafe({ command: "npx", env: { A: "${A}" } }),
    false,
  );
  assert.equal(
    mcr.__test.userRouterSafe({ command: "npx", env: { A: literalSecret() } }),
    false,
  );
  assert.equal(
    mcr.__test.userRouterSafe({ type: "http", url: "https://x/${T}" }),
    false,
  );
});

test("splitUserServers accepts an absent mcpServers key and rejects a non-object value", () => {
  const { value: result, stderr } = captureReturn(() =>
    mcr.__test.splitUserServers({}),
  );
  assert.deepEqual(Object.keys(result.moved), []);
  assert.deepEqual(Object.keys(result.kept), []);
  assert.equal(stderr, "");

  for (const bad of [null, []]) {
    const { stderr } = captureExit(
      () => mcr.__test.splitUserServers({ mcpServers: bad }),
      1,
    );
    assert.equal(stderr, "mcr: invalid router config: mcpServers must be an object\n");
  }
  // A config that is not an object at all (HEAD threw a raw TypeError) is the caller's label.
  assert.equal(
    captureExit(() => mcr.__test.splitUserServers(null), 1).stderr,
    "mcr: invalid router config: expected an object\n",
  );
});

test("splitUserServers keeps a server named __proto__", () => {
  const config = JSON.parse(
    '{"mcpServers":{"__proto__":{"command":"node","args":["server.js"]}}}',
  );
  const { value: result } = captureReturn(() =>
    mcr.__test.splitUserServers(config),
  );

  assert.deepEqual(Object.keys(result.moved), ["__proto__"]);
  assert.deepEqual(result.moved["__proto__"], {
    command: "node",
    args: ["server.js"],
  });
  assert.equal(Object.hasOwn(result.kept, "__proto__"), false);
  assert.equal(Object.hasOwn(config.mcpServers, "__proto__"), true);
});

test("adoptRouterConfig keeps a server named __proto__", (t) => {
  const home = homeDir(t);
  // The secure config does not exist yet (test -f fails) and the privileged write succeeds.
  stubExecutable(
    t,
    "sudo",
    ['if [ "$1" = "/bin/test" ]; then exit 1; fi', "exit 0"],
    { env: true },
  );
  const human = JSON.parse(
    '{"mcpServers":{"__proto__":{"command":"node","args":["server.js"]},"good":{"command":"node","args":["good.js"]}}}',
  );

  captureReturn(() => mcr.__test.adoptRouterConfig(human));

  const written = readUserConfig(home);
  assert.deepEqual(Object.keys(written.mcpServers).sort(), ["__proto__", "good"]);
  assert.deepEqual(written.mcpServers["__proto__"], {
    command: "node",
    args: ["server.js"],
  });
});

test("loadUserConfig yields an empty config when the file is absent", (t) => {
  homeDir(t);

  assert.deepEqual(mcr.__test.loadUserConfig(), { mcpServers: {} });
});

test("loadUserConfig rejects a non-object file", (t) => {
  const home = homeDir(t);
  const file = userConfigFile(home);
  mcr.__test.writeUserConfig([]);

  assert.equal(
    captureExit(() => mcr.__test.loadUserConfig(), 1).stderr,
    `mcr: invalid user router config ${file}: expected an object\n`,
  );
});

test("writeUserConfig creates the directory 0700 and the file 0600", (t) => {
  const home = homeDir(t);
  const config = {
    mcpServers: { demo: demoServer({ command: "node", args: ["server.js"] }) },
  };

  mcr.__test.writeUserConfig(config);

  const file = userConfigFile(home);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), `${JSON.stringify(config, null, 2)}\n`);
});
