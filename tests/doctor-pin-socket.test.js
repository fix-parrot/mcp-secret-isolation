"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const {
  countLines,
  mcr,
  runCliAsync,
  stubExecutable,
  useRefusingSudo,
} = require("./helpers");
const { installedEnv, secureConfig, stubAdmin } = require("./doctor-fixture");

// The two pin states tests/doctor-rows.test.js has no room for and the socket gate that reads
// `answered`: an unreadable pin is named as a read that failed and a readable pin holding no
// version as that instead, and the pin's stderr sentence survives the run exactly once.

const SECURE_CONFIG = secureConfig("probe");

// The pin's two hostile shapes: unreadable, and readable while holding `text` (the mode goes back
// first, because a case that flips to text starts from a 000 file).
const unreadable = (file) => fs.chmodSync(file, 0o000);
function readableAs(text) {
  return (file) => { fs.chmodSync(file, 0o600); fs.writeFileSync(file, text); };
}

// An installed machine whose sudo answers nothing (no dscl ids, no `stat -f`, no `--version`)
// behind an admin socket answering `config`. `file` is the pin a case is about to make hostile.
async function refusedEnv(t, { config = SECURE_CONFIG, code = 0, admin = {} } = {}) {
  useRefusingSudo(t);
  stubExecutable(t, "dscl", ["exit 1"], { env: true });
  const bridge = await stubAdmin(t, config, code, admin);
  const env = installedEnv(t, bridge.env);
  return { env, file: mcr.__test.versionFile(env.HOME) };
}

// Around the hostile chmod of this file's three 000 cases, each of which is a named subtest: CI
// runs as root, where a 000 file stays readable, so the rows cannot tell the states apart and a
// skipped test never fails a run. The after-hook registers before the chmod, so a red assertion
// leaves no 000 file behind. False says the case was the skipped one.
function sealPin(t, file) {
  if (process.getuid() === 0) {
    t.skip("an unreadable pin is readable to root");
    return false;
  }
  t.after(() => fs.chmodSync(file, 0o600));
  fs.chmodSync(file, 0o000);
  return true;
}

test("a readable pin that holds no version says so, not that it cannot be read", async (t) => {
  const { env, file } = await refusedEnv(t);
  fs.writeFileSync(file, "not-a-version\n");

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.includes(
      "\nFAIL secure router version (the recorded version is not a version)\n",
    ),
    result.stdout,
  );
  // The unreadable wording belongs to the other state alone, and neither may report a match.
  assert.doesNotMatch(
    result.stdout,
    /secure router version \(the recorded version cannot be read\)/,
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /secure router version matches/, result.stdout);
  // The file's own row still fails with the fix the pin needs, and the reader names the value.
  assert.match(result.stdout, /FAIL router version file is valid \(/, result.stdout);
  assert.equal(
    countLines(result.stderr, `invalid router version in ${file}: 'not-a-version'`),
    1,
    result.stderr,
  );
  assert.equal(countLines(result.stderr, `cannot read ${file}`), 0, result.stderr);
});

test("a pin no uid can read is a read that failed, and says it once", async (t) => {
  const { env, file } = await refusedEnv(t);

  await t.test("a 000 pin is closed to a human uid", async (t) => {
    if (!sealPin(t, file)) return;
    const result = await runCliAsync(t, ["doctor"], { env });

    assert.equal(result.status, 1, result.stderr);
    assert.ok(
      result.stdout.includes(
        "\nFAIL secure router version (the recorded version cannot be read)\n",
      ),
      result.stdout,
    );
    assert.doesNotMatch(result.stdout, /is not a version/, result.stdout);
    // sudo answers nothing, so the row that failed for the pin also beat the skip it could print.
    assert.doesNotMatch(
      result.stdout,
      /secure router version \(cannot verify without sudo\)/,
      result.stdout,
    );
    // The run reads the pin once, so the reader's sentence appears once and not twice.
    assert.match(result.stderr, /cannot read .*router-version: EACCES/, result.stderr);
    assert.equal(countLines(result.stderr, `cannot read ${file}`), 1, result.stderr);
  });
});

test("a pin that is a directory is a read that failed, and says it once", async (t) => {
  const { env, file } = await refusedEnv(t);
  fs.rmSync(file);
  fs.mkdirSync(file);

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  // A directory is not text the program can read; no mode is involved, so root reaches it too.
  assert.ok(
    result.stdout.includes(
      "\nFAIL secure router version (the recorded version cannot be read)\n",
    ),
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /is not a version/, result.stdout);
  // The file's own row still names the same state, with the fix the pin needs.
  assert.match(result.stdout, /FAIL router version file is valid \(/, result.stdout);
  assert.match(result.stderr, /cannot read .*router-version: EISDIR/, result.stderr);
  assert.equal(countLines(result.stderr, `cannot read ${file}`), 1, result.stderr);
});

// The row and the reader say one fact: whichever way the pin turns while the run goes on, the row
// may only say what the reader of the pin said. The run reads the file while it is built, before
// any check, and the socket answers later: a flip in that reply is a race, reached without one.
test("the version row says what the reader of the pin said", async (t) => {
  // Each case starts in one hostile state; the socket's reply flips it to the other.
  for (const { start, flip, word, said, unsaid } of [
    { start: unreadable, flip: readableAs("4.0.2\n"), word: "cannot be read",
      said: (file) => `cannot read ${file}`, unsaid: () => "invalid router version" },
    { start: readableAs("not-a-version\n"), flip: unreadable, word: "is not a version",
      said: (file) => `invalid router version in ${file}`,
      unsaid: (file) => `cannot read ${file}` },
  ]) {
    const { env, file } = await refusedEnv(t, { admin: { onSecrets: () => flip(file) } });
    await t.test(`the row follows a pin whose reader said "${word}"`, async (t) => {
      if (!sealPin(t, file)) return;
      start(file);

      const result = await runCliAsync(t, ["doctor"], { env });

      assert.equal(result.status, 1, result.stderr);
      assert.ok(
        result.stdout.includes(`\nFAIL secure router version (the recorded version ${word})\n`),
        result.stdout,
      );
      assert.equal(countLines(result.stderr, said(file)), 1, result.stderr);
      assert.equal(countLines(result.stderr, unsaid(file)), 0, result.stderr);
      assert.doesNotMatch(result.stdout, /secure router version matches/, result.stdout);
    });
  }
});

test("the socket rows print when the bridge answers a config command that failed", async (t) => {
  // The socket answered and the router's own command failed. The socket rows ask the socket, so
  // they report; a gate that asked the command would skip them and hide a world-writable socket.
  const { env } = await refusedEnv(t, { config: "mcr: cannot read the config\n", code: 1 });

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  // The bridge is up while its own command is not ok: the state the gate must not confuse.
  assert.match(result.stdout, /^OK   bridge reachable\n/m, result.stdout);
  assert.ok(
    result.stdout.includes(
      `\nFAIL secure config is valid JSON (${env.MCR_ROUTER_CONFIG})\n`,
    ),
    result.stdout,
  );
  // One row per socket, whatever each verdict came out as.
  assert.equal(
    countLines(result.stdout, "socket is owned by you with mode 0600 (") +
      countLines(result.stdout, "socket exists ("),
    2,
    result.stdout,
  );
});
