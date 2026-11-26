"use strict";

// removeHumanCopies, the step that runs once the router config has been adopted: the human
// `mcp.json` goes, its directory goes only when the step left it empty, and anything else the
// human owns stays. The config copy can still hold literal secrets the migration only warned
// about, so a silent no-op here is a leak: HOME is pinned, nothing here needs sudo, and every
// behaviour is pinned by what the step printed and what is still on disk.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { captureExit, captureOutput, homeDir, mcr } = require("./helpers");

// The config copy's own name, from the artifact rather than spelled out here.
const CONFIG_NAME = path.basename(mcr.__test.mainMcpJson("/"));

// The human config tree under a pinned HOME: the config copy plus `extra` files beside it.
function humanCopies(t, extra = []) {
  const home = homeDir(t);
  const dir = mcr.__test.mainCfgDir(home);
  const file = mcr.__test.mainMcpJson(home);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [CONFIG_NAME, ...extra]) {
    fs.writeFileSync(path.join(dir, name), '{ "mcpServers": {} }\n');
  }
  return { dir, file };
}

test("removeHumanCopies removes the config copy and the directory it left empty", (t) => {
  const { dir, file } = humanCopies(t);

  const { stdout, stderr } = captureOutput(() => mcr.__test.removeHumanCopies());

  assert.equal(fs.existsSync(file), false, "the human config copy is gone");
  assert.equal(fs.existsSync(dir), false, "the directory the step emptied is gone");
  assert.equal(stdout, "", "a removal that needs no report stays quiet");
  assert.equal(stderr, "");
});

test("removeHumanCopies keeps a directory that still holds the human's files", (t) => {
  // readdirSync hands these two back the other way round: the step's own .sort() is the pin.
  const { dir, file } = humanCopies(t, ["\u{1F680}.json", "\uFF21.json"]);

  const { stdout } = captureOutput(() => mcr.__test.removeHumanCopies());

  assert.equal(fs.existsSync(file), false, "the config copy goes even so");
  assert.ok(fs.existsSync(dir), "a directory with files left in it is the human's");
  assert.equal(stdout, `   ${dir} is not empty — kept: \u{1F680}.json, \uFF21.json\n`);
});

test("removeHumanCopies tolerates a config copy that is already gone", (t) => {
  const { dir, file } = humanCopies(t);
  fs.rmSync(file);

  const { stdout, stderr } = captureOutput(() => mcr.__test.removeHumanCopies());

  assert.equal(fs.existsSync(dir), false, "the empty directory still goes");
  assert.equal(stdout, "", "a copy that is already gone is no error");
  assert.equal(stderr, "");
});

test("removeHumanCopies tolerates a human home with no config tree at all", (t) => {
  const home = homeDir(t);

  const { stdout, stderr } = captureOutput(() => mcr.__test.removeHumanCopies());

  assert.equal(fs.existsSync(mcr.__test.mainCfgDir(home)), false, "nothing is created");
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});

test("removeHumanCopies dies when a directory stands where the config copy is", (t) => {
  const { dir, file } = humanCopies(t);
  fs.rmSync(file);
  fs.mkdirSync(file);

  const { stderr } = captureExit(() => mcr.__test.removeHumanCopies(), 1);

  assert.ok(stderr.startsWith(`mcr: cannot remove the human config copy ${file}: `), stderr);
  assert.ok(fs.existsSync(dir), "the directory is left for the operator to look at");
});
