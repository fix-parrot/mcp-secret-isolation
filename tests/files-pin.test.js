"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const {
  assertOwnerMode,
  captureExit,
  homeDir,
  mcr,
  withUnreadablePath,
} = require("./helpers");

// The failure side of the pin write, split out of artifact.test.js, which is at its line
// cap and keeps the dispatch, the artifact-load and the service-tree cases. src/files.ts owns
// both halves pinned here: ensurePrivateDir() chmods the directory that already stands at
// ~/.config/mcr, and writeAtomic() stages the pin beside the target and renames it in. The
// only outcomes the program allows are that the write finishes, or that it dies with a
// sentence of its own.

// The writer under test, with that contract applied: an error that is not an McrExit is the
// system speaking for files.ts, and it fails here by name.
function writePin(version) {
  try {
    mcr.__test.writeRouterVersion(version);
    return null;
  } catch (err) {
    assert.ok(err instanceof mcr.McrExit, `a bare system error escaped: ${err}`);
    assert.match(err.message, /^cannot \w+ /, err.message);
    return err;
  }
}

test("writeRouterVersion seals a ~/.config/mcr it did not create", async (t) => {
  const home = homeDir(t);
  const dir = mcr.__test.mcrConfigDir(home);
  const file = mcr.__test.versionFile(home);
  fs.mkdirSync(dir, { recursive: true });

  // The over-permissive case: ensurePrivateDir always chmods, so the 0777 directory is private
  // again when the write lands, and the pin is 0600 over a file that was world-writable.
  fs.chmodSync(dir, 0o777);
  fs.writeFileSync(file, "9.9.9\n");
  fs.chmodSync(file, 0o666);

  assert.equal(writePin("4.4.0"), null, "the write reported a failure");
  assertOwnerMode(dir, 0o700);
  assertOwnerMode(file, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), "4.4.0\n");
  assert.equal(mcr.__test.routerVersion(), "4.4.0");

  // The subtest skips under root; the pin is rewritten here, before the helper's chmod 000.
  fs.writeFileSync(file, "9.9.9\n");
  await withUnreadablePath(t, "a 000 directory is opened, written and sealed", file, (t) => {
    // A failing step below must not leave a 000 tree the temp cleanup cannot remove.
    t.after(() => fs.chmodSync(dir, 0o700));
    fs.chmodSync(dir, 0o000);
    // The state is really hostile, or the write below proves nothing: the reader has to say so.
    assert.equal(
      captureExit(() => mcr.__test.routerVersion(), 1).stderr,
      `mcr: cannot read ${file}: EACCES: permission denied, open '${file}'\n`,
    );

    assert.equal(writePin("4.6.0"), null, "the write reported a failure");
    assertOwnerMode(dir, 0o700);
    assertOwnerMode(file, 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), "4.6.0\n");
    assert.equal(mcr.__test.routerVersion(), "4.6.0");
  });
});
