"use strict";

// Three doctor rows that only a machine in a state the suite never builds can print: the run
// directory absent, a root-owned helper installed at all, and a user router config whose mode is
// wrong. Each is one `reportPathStat` call in src/doctor.ts - one stat read, one verdict - and each
// is pinned here as the exact printed line, its " (path)" suffix and its `fix:` line included, the
// way tests/misc.test.js pins the sudo absent rows. A row that quietly changes what it says it
// looked at is the failure these cases exist to prevent, so none of them matches a status alone.
// The states come from the path overrides the checks read: no sudo answers and no bridge runs.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  countLines,
  offlineEnv,
  runCli,
  tempDir,
  useRefusingSudo,
  writeUserConfig,
} = require("./helpers");

// Every case is a whole doctor run: the refusing-sudo guard keeps the read-only command off this
// machine's /usr/bin/sudo, and `offlineEnv` points every mcr path at a temp tree.
function doctorEnv(t, overrides = {}) {
  useRefusingSudo(t);
  return offlineEnv(t, overrides);
}

// A FAIL row as the reporter prints it: the label, its " (path)" suffix, the fix line under it. The
// head is its own builder because a case also counts how many lines carry it: one check, one row.
const rowHead = (label, file) => `FAIL ${label} (${file})`;
const failRow = (label, file, fix = "mcr install") =>
  `${rowHead(label, file)}\n     fix: ${fix}\n`;

test("doctor fails an absent run directory by name, not as a mode verdict", (t) => {
  // `offlineEnv` creates its run directory; this row needs the state a reboot leaves: no directory.
  const runDir = path.join(tempDir(t), "no-run-dir");
  const env = doctorEnv(t, { MCR_RUN_DIR: runDir });

  const result = runCli(["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.includes(`\n${failRow("run directory exists", runDir)}`),
    result.stdout,
  );
  // The mode row belongs to a directory that exists: printing it for a missing one says nothing.
  assert.doesNotMatch(result.stdout, /run directory is root-owned/, result.stdout);
  assert.equal(countLines(result.stdout, rowHead("run directory exists", runDir)), 1, result.stdout);
});

test("doctor checks the helper's directory once a helper is installed", (t) => {
  const dir = tempDir(t, "mcr-helper-");
  const helper = path.join(dir, "mcr");
  fs.writeFileSync(helper, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // Both halves of the row's contract are wrong: root does not own this, and the group can write.
  fs.chmodSync(dir, 0o775);
  const env = doctorEnv(t, { MCR_HELPER_PATH: helper });

  const result = runCli(["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  // The whole CLI-copy block, in the order it emits its rows: the gate that lets it run, the digest
  // row that carries no path suffix, and the directory row this case exists for.
  const label = "helper directory is root-owned and not group/other-writable";
  assert.ok(
    result.stdout.includes(
      `\nOK   root-owned helper installed (${helper})\n` +
        `FAIL root-owned helper matches the running CLI\n     fix: mcr install\n` +
        failRow(label, dir),
    ),
    result.stdout,
  );
  assert.equal(countLines(result.stdout, rowHead(label, dir)), 1, result.stdout);
});

test("doctor fails a user router config whose mode is not 0600", (t) => {
  const env = doctorEnv(t);
  // The writer makes it 0600; the row is about the mode alone, so this case moves only that.
  const file = writeUserConfig(env.HOME, { mcpServers: {} });
  fs.chmodSync(file, 0o644);

  const result = runCli(["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stdout.includes(`\n${failRow("user router config is 0600", file)}`),
    result.stdout,
  );
  // A file that is there may not report the missing state, and the mode row is printed once.
  assert.doesNotMatch(result.stdout, /user router config exists/, result.stdout);
  assert.equal(countLines(result.stdout, rowHead("user router config is 0600", file)), 1, result.stdout);
});
