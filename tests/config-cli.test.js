"use strict";

// `mcr config` in its two forms: the user form, printed straight from the human's own user-router
// config, and the secure form, streamed through the bridge. Which file the user form reads and how
// its writer lays the file out is pinned in config-user.test.js; these two cases pin the printing.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { demoServer, runCli, tempDir, withBridge, writeUserConfig } = require("./helpers");

test("config --user prints the user config as JSON", (t) => {
  const home = tempDir(t);
  const config = {
    mcpServers: { demo: demoServer({ command: "node", args: ["server.js"] }) },
  };
  writeUserConfig(home, config, 4);

  const result = runCli(["config", "--user"], {
    env: { HOME: home, MCR_RUN_DIR: tempDir(t, "mcr-run-") },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${JSON.stringify(config, null, 2)}\n`);
  assert.deepEqual(JSON.parse(result.stdout), config);
});

test("mcr config streams the secure config through the bridge", async (t) => {
  await withBridge(t, ({ env, configText }) => {
    const result = runCli(["config"], { env });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, configText);
  });
});
