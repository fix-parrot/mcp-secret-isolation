"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { mcr, offlineEnv, runCli, tempDir, useEnv, useRefusingSudo } =
  require("./helpers");

// The two search paths a run gets, and the two `install` id flags. Every expectation here is spelled
// from the machine layout, never read back from the function that builds it: dropping a directory,
// swapping the order or deleting the sbin half must stop a test, not only a code review.

// The system pair every search path carries and the administrative pair a privileged one adds,
// spelled here rather than imported, so a changed list is a disagreement with this file.
const SYSTEM_DIRS = ["/usr/bin", "/bin"];
const ADMIN_DIRS = ["/usr/sbin", "/sbin"];
// Where Node may live on a GUI-less machine, beyond the human bin.
const NODE_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];
// The human-installed CLI directory, the first entry of the human search path.
const humanBin = (home) => path.join(home, ".local", "bin");
// The pinned Node tree inside the service home, the first entry of the router search path.
const serviceNodeBin = (home) => path.join(home, "opt", "node", "bin");

const splitPath = (searchPath) => searchPath.split(path.delimiter);
const sbinDirs = (dirs) => dirs.filter((dir) => dir.includes("sbin"));

test("humanSearchPath is the human bin, the Node locations and both system pairs, in order", (t) => {
  const home = tempDir(t, "mcr-home-");
  useEnv(t, { HOME: home });

  const dirs = splitPath(mcr.__test.humanSearchPath());

  // The human run gets the administrative pair too: it is the one that calls sudo itself.
  assert.deepEqual(dirs, [humanBin(home), ...NODE_DIRS, ...SYSTEM_DIRS, ...ADMIN_DIRS]);
});

test("routerSearchPath is the pinned Node bin and the system pair, in order", (t) => {
  const home = tempDir(t, "mcr-service-");

  const dirs = splitPath(mcr.__test.routerSearchPath(home));

  assert.deepEqual(dirs, [serviceNodeBin(home), ...SYSTEM_DIRS]);
  // The router run must not reach an administrative tool unless the caller asked for that pair.
  assert.deepEqual(sbinDirs(dirs), [], dirs.join(path.delimiter));
});

test("routerSearchPath with sbin appends the administrative pair after the system pair", (t) => {
  const home = tempDir(t, "mcr-service-");

  const dirs = splitPath(mcr.__test.routerSearchPath(home, true));

  // The bridge's router starts servers that may call an administrative tool; the order is the
  // lookup order, so the system pair must stay ahead of the administrative one.
  assert.deepEqual(dirs, [serviceNodeBin(home), ...SYSTEM_DIRS, ...ADMIN_DIRS]);
});

test("the two path list constants are the pairs this file spells", () => {
  assert.deepEqual([...mcr.__test.SYSTEM_PATH_DIRS], SYSTEM_DIRS);
  assert.deepEqual([...mcr.__test.ADMIN_PATH_DIRS], ADMIN_DIRS);
});

// --- the two install id flags, at the CLI boundary ---

// The CLI schema and the parser share one object, so a renamed key is invisible to every unit test
// and visible twice: `mcr install --service-uid 47a` becomes an unknown option and the `mcr --help`
// row changes. Both printed surfaces are pinned.

test("mcr --help lists install with both id flags in order", () => {
  const result = runCli(["--help"]);

  assert.equal(result.status, 0);
  assert.ok(
    result.stdout.includes(
      "  mcr install [--service-uid <value>] [--service-gid <value>]\n",
    ),
    result.stdout,
  );
});

test("mcr install refuses an id that is not a number", (t) => {
  useRefusingSudo(t);

  for (const flag of ["--service-uid", "--service-gid"]) {
    const result = runCli(["install", flag, "47a"], { env: offlineEnv(t) });

    assert.equal(result.status, 2, flag);
    assert.equal(result.stderr, `mcr: ${flag} must be a number: 47a\n`, flag);
  }
});

test("mcr install refuses an id outside the macOS system range", (t) => {
  useRefusingSudo(t);

  for (const [flag, value] of [
    ["--service-uid", "500"],
    ["--service-gid", "200"],
  ]) {
    const result = runCli(["install", flag, value], { env: offlineEnv(t) });

    assert.equal(result.status, 2, flag);
    assert.equal(
      result.stderr,
      `mcr: ${flag} ${value} is outside 450-499, the macOS system range\n`,
      flag,
    );
  }
});
