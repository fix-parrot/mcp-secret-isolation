"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  PINNED_ARGS,
  mcr,
  stubExecutable,
  tempDir,
} = require("./helpers");

// The plist text a row reads: every needle must appear, every barred one must not.
function assertPlist(xml, has, hasNot = []) {
  for (const needle of has) assert.ok(xml.includes(needle), xml);
  for (const needle of hasNot) assert.ok(!xml.includes(needle), xml);
}

test("readPlistJsonResult tells a missing plist from a conversion failure", (t) => {
  const missing = mcr.__test.readPlistJsonResult(path.join(tempDir(t), "missing.plist"));
  assert.deepEqual(missing, { ok: false, missing: true });

  const broken = path.join(tempDir(t), "broken.plist");
  fs.writeFileSync(broken, "not a plist");
  const failed = mcr.__test.readPlistJsonResult(broken);
  assert.equal(failed.ok, false);
  assert.equal(failed.missing, false);
  assert.equal(typeof failed.error, "string");
});

// A stubbed plutil that fails without a word: the reader owes the sentence then.
test("readPlistJsonResult names the command when plutil says nothing", (t) => {
  const file = path.join(tempDir(t), "bridge.plist");
  fs.writeFileSync(file, "not a plist");
  stubExecutable(t, "plutil", ["exit 1"], { env: true });

  const failed = mcr.__test.readPlistJsonResult(file);
  assert.deepEqual(failed, { ok: false, missing: false, error: "plutil exited 1" });
});

// The same failing plutil, answering on the stream it chooses. commandDetail takes
// stderr before stdout (src/process.ts), so the reason reaches `error` whichever
// stream carries it; the row with both streams present is what pins that order.
const PLUTIL_ANSWERS = [
  [['echo "a stdout reason"', 'echo "a stderr reason" >&2', "exit 1"], "a stderr reason"],
  [['echo "a stdout reason"', "exit 1"], "a stdout reason"],
];

for (const [lines, reason] of PLUTIL_ANSWERS) {
  test(`readPlistJsonResult reports the plutil reason it sent on ${reason}`, (t) => {
    const file = path.join(tempDir(t), "bridge.plist");
    fs.writeFileSync(file, "not a plist");
    stubExecutable(t, "plutil", lines, { env: true });
    assert.equal(mcr.__test.readPlistJsonResult(file).error, reason);
  });
}

test("plistXml names the scalar types it renders", () => {
  // The plutil round trip below catches a changed type; these lines name the types by hand.
  const xml = mcr.__test.plistXml({
    Integer: 63, Real: 0.5, True: true, False: false, Text: "63",
  });

  assertPlist(xml, ["<integer>63</integer>", "<real>0.5</real>", "<true/>", "<false/>",
    "<string>63</string>"]);
});

test("plistXml escapes markup and keeps the bridge arguments in order", () => {
  const xml = mcr.__test.plistXml({
    Label: "dev.mcr.bridge",
    ProgramArguments: PINNED_ARGS,
    EnvironmentVariables: { NOTE: "a < b & c > d" },
  });

  assertPlist(xml, ["a &lt; b &amp; c &gt; d"], ["a < b"]);
  const start = xml.indexOf("<key>ProgramArguments</key>");
  const block = xml.slice(xml.indexOf("<array>", start), xml.indexOf("</array>", start));
  const at = PINNED_ARGS.map((arg) => block.indexOf(`<string>${arg}</string>`));
  assert.ok(start >= 0 && at.every((index) => index >= 0), xml);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "the arguments are out of order");
});

test("plistXml drops characters that XML does not allow and keeps the rest", () => {
  const xml = mcr.__test.plistXml({
    NOTE: "tab\there\nnewline\u0000nul\u001funit \u{1F600}",
  });

  assertPlist(xml, ["tab\there\nnewline", "\u{1F600}"], ["\u0000", "\u001f"]);
});

test("plistXml closes empty containers and launcherScript refuses an unknown name", () => {
  const xml = mcr.__test.plistXml({ A: [], B: {} });
  assertPlist(xml, ["<array/>", "<dict/>"]);
  assert.throws(() => mcr.__test.plistXml({ bad: () => 1 }), /cannot write a plist value/);
  assert.throws(() => mcr.__test.launcherScript("nope"), /unknown launcher: nope/);
});

test("plistXml output is accepted by plutil", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "bridge.plist");
  const dict = mcr.__test.bridgePlistDict();
  fs.writeFileSync(file, mcr.__test.plistXml(dict));

  // The production reader is the one validation: plutil -convert parses the same bytes, so a
  // separate -lint would validate them twice.
  assert.deepEqual(mcr.__test.readPlistJsonResult(file), { ok: true, value: dict });
});

test("launcherScript resolves node in the pinned order", () => {
  const text = mcr.__test.launcherScript("mcr-mcp");

  assert.ok(text.startsWith("#!/bin/sh\n"));
  const markers = [
    "$HOME/.config/mcr/node-path", "read -r", "command -v node",
    "/opt/homebrew/bin/node", "/usr/local/bin/node", "$HOME/.local/bin/node",
    "install Node 24+ and run mcr install again", "exit 78",
    'exec "$node" "$HOME/.local/bin/mcr" mcp-stdio "$@"',
  ];
  let previous = -1;
  for (const marker of markers) {
    const index = text.indexOf(marker);
    assert.ok(index > previous, `"${marker}" is missing or out of order`);
    previous = index;
  }
});

test("launcherScript names the mode in the exec line", () => {
  const modes = [["mcr-mcp", "mcp-stdio"], ["mcr-user-router", "user-router"]];
  for (const [name, mode] of modes) {
    const text = mcr.__test.launcherScript(name);
    const exec = `exec "$node" "$HOME/.local/bin/mcr" ${mode} "$@"`;
    assert.ok(text.trimEnd().endsWith(exec), name);
    assert.ok(
      text.includes(`${name}: node not found; install Node 24+ and run mcr install again`),
      name,
    );
  }
});
