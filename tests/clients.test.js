"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { homeDir, mcr } = require("./helpers");

const MCP = "/Users/x/.local/bin/mcr-mcp";

test("mcpAddCommand builds the command for each client", () => {
  const row = (id) => mcr.__test.CLIENT_BY_ID[id];
  assert.equal(
    mcr.__test.mcpAddCommand(row("opencode"), "mcp-compress-router", MCP),
    `opencode mcp add mcp-compress-router --global -- ${MCP}`,
  );
  assert.equal(
    mcr.__test.mcpAddCommand(row("claude"), "mcp-compress-router", MCP),
    `claude mcp add mcp-compress-router --scope user -- ${MCP}`,
  );
  assert.equal(
    mcr.__test.mcpAddCommand(row("codex"), "mcp-compress-router", MCP),
    `codex mcp add mcp-compress-router -- ${MCP}`,
  );
});

test("clientSetup prints the detected clients and a setup pointer", (t) => {
  const home = homeDir(t, "mcr-clients-");

  const text = mcr.__test
    .clientSetup((name) => name === "opencode")
    .join("\n");
  const launcher = mcr.__test.launcherMcp();

  assert.match(text, /OpenCode:/);
  assert.ok(
    text.includes(
      `opencode mcp add mcp-compress-router --global -- ${launcher}`,
    ),
  );
  assert.match(text, /section Client setup/);
  assert.ok(!text.includes("mcpServers"));
  assert.match(text, /Launchers:/);
  assert.equal(fs.existsSync(path.join(home, ".config", "opencode")), false);
});

test("clientSetup prints no client command when none is found", (t) => {
  homeDir(t, "mcr-clients-");

  const text = mcr.__test.clientSetup(() => false).join("\n");

  assert.match(text, /No client command found on PATH/);
  assert.match(text, /section Client setup/);
  assert.match(text, /mcr-user-router/);
});

test("clientSetup never writes into the client config directory", (t) => {
  const home = homeDir(t, "mcr-clients-");
  const configDir = path.join(home, ".config", "opencode");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "opencode.jsonc"), "{}\n", { mode: 0o600 });

  mcr.__test.clientSetup(() => true);

  assert.equal(
    fs.readFileSync(path.join(configDir, "opencode.jsonc"), "utf8"),
    "{}\n",
  );
  assert.deepEqual(fs.readdirSync(configDir), ["opencode.jsonc"]);
});

test("the user router launcher path is printed", (t) => {
  const home = homeDir(t, "mcr-clients-");

  const text = mcr.__test
    .clientSetup((name) => name === "claude")
    .join("\n");
  const userLauncher = mcr.__test.launcherUserRouter();

  assert.ok(
    text.includes(
      `claude mcp add mcp-user --scope user -- ${userLauncher}`,
    ),
  );
  assert.ok(text.includes(`    ${userLauncher}`));
});
