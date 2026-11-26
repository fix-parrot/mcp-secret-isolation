"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { captureOutput, mcr, sudoCaseStub, tempDir } = require("./helpers");
const {
  expectDie,
  npmRequest,
  packageDir,
  probedFiles,
  registrations,
  sudoCalls,
  useInstallServer,
} = require("./install-server-fixture");

// The access probes an `mcr install-server` run asks the service user to make
// (src/install-package.ts, src/install-register.ts), and the containment rule that guards the entry
// the package records for itself. A probe has two ways to say no — it answered and refused, or sudo
// never answered at all (no ticket, or it timed out) — and the two states carry different sentences,
// so each is pinned separately. tests/install-entry.test.js and tests/install-keep.test.js pin the
// answered states of the same calls; these rows pin the unanswered one, which no stub could fake
// while also answering every other probe. The containment rows drive the rule over a real tree,
// because the package directory the install resolves sits under the service home, which no test
// without root can lay down, and the rule is about what the filesystem really is. The request, the
// stderr recorder and the die check come from tests/install-server-fixture.js, shared with the two
// resolver files.

// The sudo seam the probes are asserted through: every other privileged call — the npm install, the
// seals, the registration — succeeds and is logged, and the `case` lines answer the probes that ask.
function stubProbes(t, caseLines) {
  return sudoCaseStub(t, caseLines).log;
}

// The `-f` answers of the resolver's access probes. Each path in `files` is a probe that answered
// with the verdict `present`; each path in `silent` is one sudo could not answer, which is sudo's
// own ticket-less refusal on stderr — the wording that means "ask the human", not "not there".
function fileProbeCases({ files = {}, silent = [] } = {}) {
  const lines = [];
  for (const file of silent) {
    lines.push(
      `  *"/bin/test -f ${file}") printf '%s\\n' "sudo: a password is required" >&2; exit 1 ;;`,
    );
  }
  for (const [file, present] of Object.entries(files)) {
    lines.push(`  *"/bin/test -f ${file}") exit ${present ? 0 : 1} ;;`);
  }
  lines.push('  *"/bin/test -f "*) exit 1 ;;');
  return lines;
}

// A sudo that never answered for the package check is not a package that is not there: the row
// names the probe that failed, and the install registers nothing on the strength of a probe that
// never spoke. The same for the entry-point probe, which runs second: the two sentences cannot
// replace each other. Every row names its own --entry, so the resolver never reads the recorded bin
// and the probe list stays the access probes alone.
async function diesOnUnansweredProbe(t, silent, files, message, probes) {
  const out = useInstallServer(t);
  const log = stubProbes(t, fileProbeCases({ files, silent }));

  await expectDie(out, () => mcr.__test.installNpm(npmRequest({ entry: "cli.js" })), message);

  const calls = sudoCalls(log);
  assert.deepEqual(probedFiles(calls), probes, "the probes, in the order the resolver ran them");
  assert.deepEqual(registrations(calls), [], "an unanswered probe registers nothing");
}

test("installNpm reports an unanswered probe for the installed package as the probe's own failure", async (t) => {
  const dir = packageDir("demo", "demo-package");
  const pkgJson = path.join(dir, "package.json");

  await diesOnUnansweredProbe(
    t,
    [pkgJson],
    {},
    `cannot check ${pkgJson}: the probe did not answer`,
    [pkgJson],
  );
});

test("installNpm reports an unanswered probe for the entry point as the probe's own failure", async (t) => {
  const dir = packageDir("demo", "demo-package");
  const pkgJson = path.join(dir, "package.json");
  const entry = path.join(dir, "cli.js");

  await diesOnUnansweredProbe(
    t,
    [entry],
    { [pkgJson]: true },
    `cannot check ${entry}: the probe did not answer`,
    [pkgJson, entry],
  );
});

// The other side of the same probe: it answered and said no. That state keeps its own sentence, so
// the rows above cannot become the wording for a file that really is missing.
test("installNpm still calls an entry point the probe refused missing", async (t) => {
  const dir = packageDir("demo", "demo-package");
  const pkgJson = path.join(dir, "package.json");
  const entry = path.join(dir, "cli.js");
  const out = useInstallServer(t);
  const log = stubProbes(t, fileProbeCases({ files: { [pkgJson]: true, [entry]: false } }));

  await expectDie(out, () => mcr.__test.installNpm(npmRequest({ entry: "cli.js" })),
    `entry point not found: ${entry}`);

  assert.deepEqual(probedFiles(sudoCalls(log)), [pkgJson, entry], "both probes, in order");
});

// The `--command` check asks the same question with `-x` and dies on whichever sentence comes back,
// so the two states must not share a sentence or a row. A private chain under a 0755 directory, and
// a sudo that answers only the `-x` probe naming exactly this command.
function useServiceExecutableProbe(t, answer) {
  const dir = tempDir(t, "mcr-chain-");
  fs.chmodSync(dir, 0o755);
  const command = path.join(dir, "tool");
  fs.writeFileSync(command, "#!/bin/sh\n");
  fs.chmodSync(command, 0o755);
  const log = stubProbes(t, [`  *"/bin/test -x ${command}") ${answer} ;;`]);
  return { command, log };
}

test("commandProblem reports the service user's probe that never answered as its own failure", (t) => {
  const { command, log } = useServiceExecutableProbe(
    t,
    `printf '%s\\n' "sudo: a password is required" >&2; exit 1`,
  );

  assert.equal(
    mcr.__test.commandProblem(command, { executable: true, requireOwner: false }),
    `cannot check ${command}: the probe did not answer`,
  );
  assert.ok(
    sudoCalls(log).some((line) => line.startsWith(`-n -u ${mcr.__test.RUSER} `)),
    "the probe asked the service user",
    log,
  );
});

test("commandProblem says the service user cannot run a command its probe refused", (t) => {
  const { command } = useServiceExecutableProbe(t, "exit 1");

  assert.equal(
    mcr.__test.commandProblem(command, { executable: true, requireOwner: false }),
    `command is not executable from the service user: ${command}`,
  );
});

test("commandProblem lets a command the service user can run reach the chain checks", (t) => {
  const { command } = useServiceExecutableProbe(t, "exit 0");

  assert.equal(
    mcr.__test.commandProblem(command, { executable: true, requireOwner: false }),
    null,
  );
});

// The third way a probe can fail to answer, which no stub in the suite produced until this row:
// the probe process itself dies. A spawn killed by a signal reports status null, and probeOutcome
// files that as `failed` (src/process.ts), so only the `status !== null` term in accessProblem
// keeps a killed probe from being read as its caller's missing-file sentence — deleting that term
// left the whole suite green. The stub's case line runs `kill $$`, which kills the stub's own
// shell, and each round hands in the sentence one of the three callers passes: a killed probe must
// speak none of them.
test("accessProblem reports a probe killed by a signal as its own failure, never the file's", (t) => {
  for (const [flag, missing] of [
    ["-f", (file) => `installed package not found at ${file}`],
    ["-f", (file) => `entry point not found: ${file}`],
    ["-x", (file) => `command is not executable from the service user: ${file}`],
  ]) {
    const file = path.join(tempDir(t), "killed-by-signal");
    const log = stubProbes(t, [`  *"/bin/test ${flag} ${file}") kill $$ ;;`]);

    const problem = mcr.__test.accessProblem(flag, file, missing(file));
    assert.equal(
      problem,
      `cannot check ${file}: the probe did not answer`,
      `a ${flag} probe killed by a signal answers for itself, not for the file`,
    );
    assert.doesNotMatch(
      problem,
      /installed package not found|entry point not found|command is not executable/,
      `a probe killed on the ${flag} check never speaks a caller's missing-file sentence`,
    );
    assert.ok(
      sudoCalls(log).some((line) => line.startsWith(`-n -u ${mcr.__test.RUSER} `)),
      `the killed ${flag} probe asked the service user`,
      log,
    );
  }
});

// A package tree laid down for real, with the entry it records inside it. The containment rule
// (src/install-package.ts, rejectEscapingEntry) is what these states exist for: a value clean as
// text whose file is elsewhere, and the symlinks an npm package makes inside itself.
function packageTree(t, links) {
  const dir = path.join(tempDir(t), "node_modules", "demo-package");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, target] of Object.entries(links)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (target === null) fs.writeFileSync(file, "");
    else fs.symlinkSync(target, file);
  }
  return dir;
}

// The guard's refusal, pinned whole: exit 1, the value's own words in the sentence — never the
// target behind them, which is the package's business and something the operator has to recognise
// from the entry they typed — and that one line printed.
function refuseAs(value, source, packagePath, message) {
  let thrown;
  const { stderr } = captureOutput(() => {
    try {
      mcr.__test.rejectEscapingEntry(value, source, packagePath);
    } catch (err) {
      thrown = err;
    }
  });
  assert.ok(thrown instanceof mcr.McrExit, `${value}: the rule did not refuse it`);
  assert.equal(thrown.code, 1, `${value}: the refusal exits 1`);
  assert.equal(thrown.message, message, `${value}: the sentence names the value`);
  assert.equal(stderr, `mcr: ${message}\n`, `${value}: one line printed`);
}

test("rejectEscapingEntry refuses a recorded bin whose value is clean and whose file is not", (t) => {
  const dir = packageTree(t, { "sub/link.js": "/etc/passwd" });

  refuseAs("sub/link.js", "bin entry", dir, "invalid bin entry: sub/link.js");
  refuseAs("sub/link.js", "--entry", dir, "invalid --entry: sub/link.js");
});

test("rejectEscapingEntry lets the symlinks an npm package makes inside itself", (t) => {
  // bin/cli.js is how npm ships a bin: a link onto the package's own build output. A dangling link
  // is the state a `test -f` probe really answers for, and a package directory that is itself a link
  // is what an installer that keeps packages in a store and links them in produces.
  const inside = packageTree(t, {
    "bin/cli.js": "../build/cli.js",
    "build/cli.js": null,
    "sub/dangling.js": "./not-written-yet.js",
  });
  const store = path.join(tempDir(t), "demo-package-1.0.0");
  fs.mkdirSync(path.join(store, "build"), { recursive: true });
  fs.writeFileSync(path.join(store, "build", "cli.js"), "");
  const linked = path.join(tempDir(t), "node_modules");
  fs.mkdirSync(linked, { recursive: true });
  fs.symlinkSync(store, path.join(linked, "demo-package"));

  for (const [dir, value] of [
    [inside, "bin/cli.js"],
    [inside, "build/cli.js"],
    [inside, "sub/dangling.js"],
    [path.join(linked, "demo-package"), "build/cli.js"],
  ]) {
    assert.equal(
      mcr.__test.rejectEscapingEntry(value, "bin entry", dir),
      undefined,
      `${value}: a link inside its own package installs`,
    );
  }
});

// The same rule on a tree the operator reaches through a directory link, so the spelled package path
// and the package's real path differ: that is what a symlinked path prefix, `/var` on macOS, puts
// every package under. `sub/link.js` links out with a live target, `sub/dangling.js` links to
// nothing, `bin/not-published.js` was never written, and `dist` is a directory the package has not
// written at all.
function linkedPackageTree(t) {
  const store = path.join(tempDir(t), "store");
  const dir = path.join(store, "demo-package");
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "cli.js"), "");
  fs.symlinkSync("/etc/passwd", path.join(dir, "sub", "link.js"));
  fs.symlinkSync("./not-written-yet.js", path.join(dir, "sub", "dangling.js"));
  const linked = path.join(tempDir(t), "linked");
  fs.mkdirSync(linked, { recursive: true });
  fs.symlinkSync(store, path.join(linked, "store"));
  return path.join(linked, "store", "demo-package");
}

// The state the guard nearly claimed as its own: a recorded value naming a file the package has not
// written — its parent directory missing or its last link dangling — in a tree reached through a
// link. A path whose final component is missing is one
// resolvePath answers with the path as it was given, so a leaf joined onto the spelled tree carried
// an unresolved prefix while the package root was resolved, and `path.relative` read the two
// spellings as an escape — the install died with the guard's sentence for a file that is merely
// absent. Silence here is the point: the `-f` probe is what says a file is not there, and the run
// has to die with its sentence, asked of the service user, exactly as the resolver asks it.
test("rejectEscapingEntry lets an absent file under a symlinked prefix reach the entry-point probe", (t) => {
  const dir = linkedPackageTree(t);
  assert.notEqual(fs.realpathSync(dir), dir, "the package is reached through a directory link");

  for (const value of ["bin/not-published.js", "dist/never-built.js", "sub/dangling.js"]) {
    const { stderr } = captureOutput(() => {
      assert.equal(
        mcr.__test.rejectEscapingEntry(value, "bin entry", dir),
        undefined,
        `${value}: a file the package does not have is the probe's to report`,
      );
    });
    assert.equal(stderr, "", `${value}: the guard printed no refusal of its own`);

    const entry = path.join(dir, value);
    const log = stubProbes(t, fileProbeCases({ files: { [entry]: false } }));
    assert.equal(
      mcr.__test.accessProblem("-f", entry, `entry point not found: ${entry}`),
      `entry point not found: ${entry}`,
      `${value}: the run dies with the probe's sentence, not the guard's`,
    );
    assert.ok(
      sudoCalls(log).some((line) => line.startsWith(`-n -u ${mcr.__test.RUSER} `)),
      `${value}: the probe asked the service user`,
      log,
    );
  }
});

// The other side of reading both sides against the real path: a value whose file really does leave
// the tree is still refused under the same symlinked prefix, before that file is ever probed.
test("rejectEscapingEntry still refuses a live link out of the package under a symlinked prefix", (t) => {
  const dir = linkedPackageTree(t);
  assert.notEqual(fs.realpathSync(dir), dir, "the package is reached through a directory link");

  refuseAs("sub/link.js", "bin entry", dir, "invalid bin entry: sub/link.js");
});

// And the shape rule stands on its own beside the file rule: `..` hops that cancel out land inside
// the package, so the resolved comparison accepts the value and only the `..` term refuses it. No
// row in the suite reached that term, which is why this one names the state instead of trusting
// that a hop always leaves.
test("rejectEscapingEntry refuses a recorded value whose `..` hops cancel out inside the package", (t) => {
  const dir = packageTree(t, { "bin/cli.js": null, "lib/keep.js": null });

  refuseAs("lib/../bin/cli.js", "bin entry", dir, "invalid bin entry: lib/../bin/cli.js");
});
