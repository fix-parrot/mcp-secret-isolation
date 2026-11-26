"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureOutput,
  captureReturn,
  expectMcrDie,
  mcr,
  stubSudo,
  tempDir,
} = require("./helpers");

// The launchd verbs' argv, pinned as the whole ordered list per verb. The expectations are written
// out literally from the job the verbs take, so a verb that reads the wrong half of the job - the
// label where the plist belongs, or the other way round - fails here instead of shipping a launchctl
// command that addresses another job.
const JOB = { label: "dev.mcr.bridge", plistPath: "/tmp/dev.mcr.bridge.plist" };
const BOOTOUT = "launchctl bootout system/dev.mcr.bridge";
const BOOTSTRAP = "launchctl bootstrap system /tmp/dev.mcr.bridge.plist";
const KICKSTART = "launchctl kickstart -k system/dev.mcr.bridge";

// `bootout` completes asynchronously: launchctl refuses the first `bootstrap` with the answer a job
// that is still unloading gives, and accepts the next one. The verb must boot the job out and
// register it again before it kicks the program.
const ALREADY_LOADED_BOOTSTRAP = [
  "n=$(cat @COUNTER@ 2>/dev/null || echo 0)",
  'if [ "$n" -eq 0 ]; then',
  "  echo 1 > @COUNTER@",
  '  echo "Service is already loaded" >&2',
  "  exit 5",
  "fi",
].join("\n");

test("reloadLaunchDaemon boots out a job launchctl still reports as loaded", (t) => {
  const { calls } = stubSudo(t, { bootstrap: ALREADY_LOADED_BOOTSTRAP });

  mcr.__test.reloadLaunchDaemon(JOB);

  assert.deepEqual(calls(), [BOOTOUT, BOOTSTRAP, BOOTOUT, BOOTSTRAP, KICKSTART]);
});

test("stopLaunchDaemon removes the plist it registered the job from", (t) => {
  const plist = path.join(tempDir(t, "mcr-launchd-"), "dev.mcr.bridge.plist");
  fs.writeFileSync(plist, "<plist/>\n");
  const { calls } = stubSudo(t);

  mcr.__test.stopLaunchDaemon({ label: JOB.label, plistPath: plist });

  assert.deepEqual(calls(), [BOOTOUT, `rm -f ${plist}`]);
});

test("stopLaunchDaemon asks for no removal when the plist is absent", (t) => {
  const { calls } = stubSudo(t);

  mcr.__test.stopLaunchDaemon({
    label: JOB.label,
    plistPath: path.join(tempDir(t, "mcr-launchd-"), "missing.plist"),
  });

  assert.deepEqual(calls(), [BOOTOUT]);
});

test("restartLaunchDaemon kicks the job the restart hint prints", (t) => {
  const { calls } = stubSudo(t);

  mcr.__test.restartLaunchDaemon(JOB.label);

  assert.deepEqual(calls(), [KICKSTART]);
  assert.deepEqual(mcr.__test.restartLaunchDaemonCommand(JOB.label), [
    "launchctl",
    "kickstart",
    "-k",
    "system/dev.mcr.bridge",
  ]);
});

// --- what launchd actually answers ---

// The two answers the verbs are written against: `bootout` for a job launchd never registered, and
// a `bootstrap` that arrives while the old job is still unloading. The first must stop no verb; the
// retry loop is what turns the second into a registered job.
const NO_SUCH_PROCESS = 'echo "Boot-out failed: 3: No such process" >&2; exit 3';
const IO_ERROR = "Bootstrap failed: 5: Input/output error";
const STILL_UNLOADING = `echo "${IO_ERROR}" >&2; exit 5`;

// `check: false` on the bootout is what lets mcr survive the ordinary answer for an unregistered
// job: the reload goes on to register and kick the job. With that exit checked, the command stops
// after the one sudo and never reaches the plist.
test("reloadLaunchDaemon goes on when launchd answers bootout with no such process", (t) => {
  const { calls, bootoutAnswers } = stubSudo(t, { bootout: NO_SUCH_PROCESS });

  const { value, stdout, stderr } = captureReturn(
    () => mcr.__test.reloadLaunchDaemon(JOB),
  );

  assert.equal(value, undefined);
  assert.equal(stdout, "");
  assert.equal(stderr, "");
  assert.deepEqual(calls(), [BOOTOUT, BOOTSTRAP, KICKSTART]);
  assert.deepEqual(bootoutAnswers(), ["3"], "bootout ran the canned answer, not the default");
});

// The same answer on the verb that removes a job: an unregistered job is still removed, so the
// plist its caller owns goes away rather than being left behind by a failed bootout.
test("stopLaunchDaemon removes the plist of a job launchd never registered", (t) => {
  const plist = path.join(tempDir(t, "mcr-launchd-"), "dev.mcr.bridge.plist");
  fs.writeFileSync(plist, "<plist/>\n");
  const { calls, bootoutAnswers } = stubSudo(t, { bootout: NO_SUCH_PROCESS });

  mcr.__test.stopLaunchDaemon({ label: JOB.label, plistPath: plist });

  assert.deepEqual(calls(), [BOOTOUT, `rm -f ${plist}`]);
  assert.deepEqual(bootoutAnswers(), ["3"], "bootout ran the canned answer, not the default");
});

// A `bootstrap` that answers the way an unloading job does twice, then accepts.
const FLAKY_BOOTSTRAP = [
  "n=$(cat @COUNTER@ 2>/dev/null || echo 0)",
  "n=$((n+1))",
  "echo $n > @COUNTER@",
  'if [ "$n" -le 2 ]; then',
  `  ${STILL_UNLOADING}`,
  "fi",
].join("\n");

// The whole order rather than the elapsed time: one bootout, then the bootstrap until the
// asynchronous unload completes, then exactly one kickstart. The per-verb counts are stated apart
// from the sequence, so a verb that runs twice cannot hide behind a matching list.
test("reloadLaunchDaemon retries a bootstrap while the old job unloads", (t) => {
  const { calls } = stubSudo(t, { bootstrap: FLAKY_BOOTSTRAP });

  mcr.__test.reloadLaunchDaemon(JOB);

  const lines = calls();
  assert.deepEqual(lines, [BOOTOUT, BOOTSTRAP, BOOTSTRAP, BOOTSTRAP, KICKSTART]);
  assert.equal(lines.filter((line) => line.startsWith("launchctl bootstrap")).length, 3);
  assert.equal(lines.filter((line) => line.startsWith("launchctl kickstart")).length, 1);
});

// The retry paces itself: the pause between attempts is what gives an unloading job the time it
// needs, and the argv looks the same with or without it, so the elapsed time is the assertion. Two
// pauses of 250 ms; the stub's own spawns cost tens of ms, so the floor sits well below two sleeps
// and well above none. This floor proves that the loop waited at all; the values 24 and 250 are
// pinned by the counts and the `pauses` list in the give-up test below.
test("reloadLaunchDaemon waits between its bootstrap attempts", (t) => {
  const { calls } = stubSudo(t, { bootstrap: FLAKY_BOOTSTRAP });
  const started = Date.now();

  mcr.__test.reloadLaunchDaemon(JOB);

  const waited = Date.now() - started;
  assert.deepEqual(calls(), [BOOTOUT, BOOTSTRAP, BOOTSTRAP, BOOTSTRAP, KICKSTART]);
  assert.ok(waited >= 400, `two bootstrap pauses took ${waited}ms`);
});

// A `bootstrap` that fails for a reason no retry can fix stops at the first answer: one bootout, one
// bootstrap, no kickstart, and the whole sentence the caller is told.
test("reloadLaunchDaemon stops on a permanent bootstrap error", (t) => {
  const { calls } = stubSudo(t, {
    bootstrap: 'echo "Invalid property list" >&2\nexit 1',
  });

  const message = `cannot load ${JOB.label}: Invalid property list; run: sudo ${BOOTSTRAP}`;
  const { stdout, stderr } = captureOutput(() =>
    expectMcrDie(() => mcr.__test.reloadLaunchDaemon(JOB), message),
  );

  const lines = calls();
  assert.deepEqual(lines, [BOOTOUT, BOOTSTRAP]);
  assert.equal(lines.filter((line) => line.startsWith("launchctl bootstrap")).length, 1);
  assert.equal(lines.filter((line) => line.startsWith("launchctl kickstart")).length, 0);
  assert.equal(stdout, "");
  assert.equal(stderr, `mcr: ${message}\n`);
});

// The two retry constants are duplicated here on purpose: src/process.ts owns the real ones and has
// no seam to give, so this file is where 24 attempts of 250 ms are pinned - by the counts and the
// `pauses` list below, not by the elapsed-time floor in the pacing test above, which a smaller pause
// constant still clears (two stub spawns cost more than the floor gives back). The wait itself is
// observed at the seam `sleepSync` blocks on, so the loop runs at full speed under test.
const BOOTSTRAP_ATTEMPTS = 24;
const BOOTSTRAP_PAUSE_MS = 250;
const GIVE_UP = `cannot load ${JOB.label}: ${IO_ERROR}; run: sudo ${BOOTSTRAP}`;

test("reloadLaunchDaemon spends its attempts and the pinned pauses, then gives up", (t) => {
  const { calls } = stubSudo(t, { bootstrap: STILL_UNLOADING });
  // The seam is src/core.ts's sleepSync, which blocks in Atomics.wait: this mocks THAT, not the
  // retry loop. Reimplement sleepSync - a busy-wait, or any other way of spending milliseconds -
  // and this mock must move with it, or the row goes red while the loop and its pacing are fine.
  // Recording each wait keeps the loop at full speed while its pacing stays under test.
  const pauses = [];
  const wait = t.mock.method(Atomics, "wait", (...parts) => {
    pauses.push(parts[3]);
    return "ok";
  });

  const { stdout, stderr } = captureOutput(() =>
    expectMcrDie(() => mcr.__test.reloadLaunchDaemon(JOB), GIVE_UP),
  );

  const lines = calls();
  assert.equal(lines.filter((line) => line.startsWith("launchctl bootout")).length, 1);
  assert.equal(
    lines.filter((line) => line.startsWith("launchctl bootstrap")).length,
    BOOTSTRAP_ATTEMPTS,
  );
  assert.equal(lines.filter((line) => line.startsWith("launchctl kickstart")).length, 0);
  assert.equal(wait.mock.callCount(), BOOTSTRAP_ATTEMPTS - 1);
  assert.deepEqual(
    pauses,
    Array.from({ length: BOOTSTRAP_ATTEMPTS - 1 }, () => BOOTSTRAP_PAUSE_MS),
  );
  assert.equal(stdout, "");
  assert.equal(stderr, `mcr: ${GIVE_UP}\n`);
});

// --- installPlist's two sources ---

// installPlist takes its halves from two places: the label comes back out of the dictionary it is
// writing, the path comes from its caller. Reading one half for the other registers another job, so
// the fixture makes the two disagree - this dictionary names a job no path here mentions.
const DICT_LABEL = "com.example.dict-side";
const SPLIT_DEST_NAME = "dev.mcr.broker.plist";

test("installPlist reloads the job the dictionary names at the path the caller gives", (t) => {
  const dest = path.join(tempDir(t, "mcr-plist-"), SPLIT_DEST_NAME);
  const dict = mcr.__test.launchDaemonPlist({
    label: DICT_LABEL,
    programArguments: ["/usr/bin/true"],
    environment: {},
    log: "/tmp/mcr-split-halves.log",
  });
  const { calls } = stubSudo(t);

  mcr.__test.installPlist(dict, dest);

  const lines = calls();
  assert.equal(lines.length, 4);
  // The staged copy `install` moves into place, root:wheel and 0644, at the caller's own path.
  assert.ok(
    lines[0].startsWith("install -m 644 -o root -g wheel ") &&
      lines[0].endsWith(` ${dest}`),
    lines[0],
  );
  // The bootout and the kickstart address the dictionary's job; the bootstrap registers the path.
  assert.deepEqual(lines.slice(1), [
    `launchctl bootout system/${DICT_LABEL}`,
    `launchctl bootstrap system ${dest}`,
    `launchctl kickstart -k system/${DICT_LABEL}`,
  ]);
});
