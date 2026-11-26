"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const {
  mcr,
  offlineEnv,
  runCliAsync,
  stubExecutable,
} = require("./helpers");
const { installedEnv, secureConfig, stubAdmin } = require("./doctor-fixture");

// The doctor rows that exist because the human cannot see what root can: the sudo skips, the pin
// rows, and the next-step hints that name a command. Each is asserted as the exact printed line,
// because a skip that silently changes what it says it could not check is the failure these rows
// exist to prevent. tests/misc.test.js pins `cannot verify without sudo` as a phrase; here every
// spelling is named separately, so the executable-probe skip and the writability skip cannot be
// merged into one string without a named test going red.

// The rows come from a stack that looks installed and a bridge that answers: the stdio and version
// checks are `requires: bridge`, so without a socket they never run.
const SECURE_CONFIG = secureConfig("probe", "writ");

const PASSWORD_REFUSAL = 'echo "sudo: a password is required" >&2';

// sudo, as a machine without a timestamp answers it: each probe the doctor runs is refused or
// answered by its own switch, so one stub drives every sudo-visible state. `-n` is on every call,
// which `read-only commands only ever spawn a non-interactive sudo` pins; here the switches answer
// it. The service account is what the id read and the executable probe run against, so `dscl`
// answers for it too.
function stubProbes(t, { stat, executableProbe, version }) {
  stubExecutable(
    t,
    "sudo",
    [
      "refuse() { " + PASSWORD_REFUSAL + "; exit 1; }",
      'case "$*" in',
      '  *"stat -f"*)',
      '    [ "$MCR_STUB_STAT" = refuse ] && refuse',
      '    echo "600 401 routeruser"; exit 0 ;;',
      '  *"test -x /bin/sh"*)',
      '    [ "$MCR_STUB_TEST_SH" = refuse ] && refuse',
      "    exit 0 ;;",
      '  *"test -x /bin/cat"*)',
      '    [ "$MCR_STUB_TEST_CAT" = refuse ] && refuse',
      "    exit 0 ;;",
      '  *"--version"*)',
      "    [ \"$MCR_STUB_VERSION\" = refuse ] && refuse",
      '    case "$*" in *index.js*) echo 4.0.2 ;; *) echo "$MCR_STUB_NODE" ;; esac',
      "    exit 0 ;;",
      "esac",
      "exit 0",
    ],
    { env: true },
  );
  stubExecutable(
    t,
    "dscl",
    [
      'case "$*" in',
      '  *"-read /Users/' + mcr.__test.RUSER + '"*)',
      '    echo "UniqueID: 401"; echo "PrimaryGroupID: 402"; exit 0 ;;',
      "esac",
      "exit 1",
    ],
    { env: true },
  );
  return {
    MCR_STUB_STAT: stat,
    MCR_STUB_TEST_SH: executableProbe.sh,
    MCR_STUB_TEST_CAT: executableProbe.cat,
    MCR_STUB_VERSION: version,
    MCR_STUB_NODE: mcr.__test.NODE_VERSION,
  };
}

// A machine where root can check everything: every sudo probe answers, so the only skips a run
// prints are the ones a test below asserts on. The rows about the pin are the exception.
function probesOk(t) {
  return stubProbes(t, { stat: "ok", executableProbe: { sh: "ok", cat: "ok" }, version: "ok" });
}

test("the doctor's sudo skips name the check root would have run", async (t) => {
  const bridge = await stubAdmin(t, SECURE_CONFIG);
  const stubVars = stubProbes(t, {
    stat: "refuse",
    executableProbe: { sh: "refuse", cat: "refuse" },
    version: "refuse",
  });
  const env = installedEnv(t, { ...bridge.env, ...stubVars });

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  // One line per spelling, in the words the operator reads.
  for (const line of [
    `SKIP permissions (cannot verify without sudo) (${env.MCR_SECRETS_ENV})`,
    `SKIP permissions (cannot verify without sudo) (${env.MCR_ROUTER_CONFIG})`,
    "SKIP pinned node version (cannot verify without sudo)",
    'SKIP stdio "probe" (cannot verify without sudo)',
    'SKIP stdio "writ" (cannot verify without sudo)',
    "SKIP secure router version (cannot verify without sudo)",
  ]) {
    assert.ok(result.stdout.includes(`\n${line}\n`), `${line}\n${result.stdout}`);
  }
  // Nothing answers for root here, so no row may claim a writability verdict it did not take.
  assert.doesNotMatch(result.stdout, /writability/);
});

test("the executable-probe skip and the writability skip are told apart", async (t) => {
  const bridge = await stubAdmin(t, SECURE_CONFIG);
  // sudo answers `test -x` for one command and refuses the stat; the other command's probe is
  // refused, so the two skips are printed by two different checks in one run.
  const stubVars = stubProbes(t, {
    stat: "refuse",
    executableProbe: { sh: "refuse", cat: "ok" },
    version: "ok",
  });
  const env = installedEnv(t, { ...bridge.env, ...stubVars });

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.ok(
    result.stdout.includes('\nSKIP stdio "probe" (cannot verify without sudo)\n'),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes(
      '\nSKIP stdio "writ" (cannot verify writability without sudo)\n',
    ),
    result.stdout,
  );
  // Each row says only its own thing: neither check may borrow the other's wording.
  assert.doesNotMatch(result.stdout, /SKIP stdio "probe" \(cannot verify writability/);
  assert.doesNotMatch(result.stdout, /SKIP stdio "writ" \(cannot verify without sudo\)/);
});

test("a pin that was never recorded still compares against the default", async (t) => {
  const bridge = await stubAdmin(t, SECURE_CONFIG);
  const env = installedEnv(t, { ...bridge.env, ...probesOk(t) });
  const pin = mcr.__test.versionFile(env.HOME);
  fs.rmSync(pin);

  const result = await runCliAsync(t, ["doctor", "--deep"], { env });

  // Nothing is recorded, so the row keeps the default a fresh install writes: the state the row
  // above it already fails for. Only a value that is there and cannot be read reports itself.
  assert.ok(
    result.stdout.includes("\nOK   secure router version matches 4.0.2 (4.0.2)\n"),
    result.stdout,
  );
  // The match above is the default and not a read value: the fixture records a pin that is not
  // 4.0.2, and this row is the run saying the file it would read is not there.
  assert.ok(
    result.stdout.includes(`\nFAIL router version file exists (${pin})\n`),
    result.stdout,
  );
});

// The pair the fixture makes visible: it records a pin the default is not, so the expected value
// below can only come from that file. The sudo stub answers the installed router with 4.0.2.
test("the version row compares against the recorded pin, not the default", async (t) => {
  const bridge = await stubAdmin(t, SECURE_CONFIG);
  const env = installedEnv(t, { ...bridge.env, ...probesOk(t) });

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.ok(
    result.stdout.includes(
      "\nFAIL secure router version matches 4.0.9 (4.0.2)\n     fix: mcr upgrade\n",
    ),
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /secure router version matches 4\.0\.2 \(4\.0\.2\)/);
});

test("a bridge that answers a failed config command keeps its config rows", async (t) => {
  // The socket answered and the router's own command failed. The reachability row asks the socket,
  // so it says the bridge is reachable, and the config rows report the command rather than the
  // whole secure surface stepping aside the way it did while one field answered both questions.
  const bridge = await stubAdmin(t, "mcr: cannot read the config\n", 1);
  const env = installedEnv(t, { ...bridge.env, ...probesOk(t) });

  const result = await runCliAsync(t, ["doctor"], { env });

  // The socket answered, so the reachability row says so; the command's failure belongs to the
  // config rows, which is the split `SecureConfig` now states. At HEAD this run printed neither a
  // reachability OK nor any row for the secure config: both asked the command.
  assert.match(result.stdout, /^OK   bridge reachable\n/, result.stdout);
  assert.ok(
    result.stdout.includes(
      `\nFAIL secure config is valid JSON (${env.MCR_ROUTER_CONFIG})\n`,
    ),
    result.stdout,
  );
  // The surface answers from the socket: it is not told to be absent when the bridge answered.
  assert.doesNotMatch(result.stdout, /secure config is absent/);
});

test("a bridge that never answers is what the absent row means", async (t) => {
  // No admin socket: the answer the run holds did not come at all, so `bridge reachable` fails and
  // the config rows say the config is absent rather than reporting a command failure it did not see.
  const env = installedEnv(t, probesOk(t));

  const result = await runCliAsync(t, ["doctor"], { env });

  assert.match(result.stdout, /^FAIL bridge reachable\n/, result.stdout);
  // One FAIL for the bridge, not a second pair of socket failures with a kickstart hint.
  assert.doesNotMatch(result.stdout, /socket exists/);
  // The gate that asks for the bridge is the socket too: nothing answered, so the secure rows step
  // aside instead of reporting a config the run never read.
  assert.doesNotMatch(result.stdout, /secure config/);
  // The router version probe needs the running router, as it did before the split.
  assert.doesNotMatch(result.stdout, /secure router version/);
});

test("mcr status tells the daemon and the router command apart", async (t) => {
  // The socket answers and the router's own command fails. The `bridge` line is the daemon's state
  // and the server list is the command's, so a failure of the router must not be reported as a
  // bridge that is DOWN: the human would restart a service that is running.
  const bridge = await stubAdmin(t, "mcr: cannot read the config\n", 1);
  const env = { ...offlineEnv(t), ...bridge.env };

  const result = await runCliAsync(t, ["status"], { env });

  assert.match(result.stdout, /^ {2}bridge:  running$/m, result.stdout);
  assert.doesNotMatch(result.stdout, /bridge:  DOWN/, result.stdout);
  // The list and the secret names come from the failed command, so neither is printed as if it were.
  assert.doesNotMatch(result.stdout, /^ {2}secure:/m, result.stdout);
  assert.doesNotMatch(result.stdout, /^ {2}secrets:/m, result.stdout);
});

test("an unknown secret is named the same way by every hint that lacks it", () => {
  // `broker restart` and the doctor's broker step both fall back to one placeholder when the plist
  // names no secret. A literal NAME read as a secret called NAME, so both print the shape the
  // install hint uses for a value the human must supply.
  assert.equal(mcr.__test.UNKNOWN_SECRET_PLACEHOLDER, "<NAME>");
  // `broker restart` and the install failure pass the name the plist carries; when it carries none
  // they pass undefined and the hint itself prints the placeholder, so no caller can offer a secret
  // it calls NAME.
  assert.equal(mcr.__test.brokerHint("no-key", undefined), "run: mcr secret <NAME>");
  // Only the unknown case takes the placeholder: a plist that names its secret still names it.
  assert.equal(mcr.__test.brokerHint("no-key", "ACME_KEY"), "run: mcr secret ACME_KEY");
});

test("the next step for a server that does not answer names the command", async (t) => {
  // One server answers `tools` and one does not. The failing row must name the command the operator
  // runs next, in the words the register step uses for the same command; a fix line that drifts from
  // the command name would send the operator to a command that does not exist.
  const bridge = await stubAdmin(t, SECURE_CONFIG, 0, { toolsFailFor: ["probe"] });
  const env = installedEnv(t, { ...bridge.env, ...probesOk(t) });

  const result = await runCliAsync(t, ["doctor", "--deep"], { env });

  assert.ok(
    result.stdout.includes(
      '\nFAIL server "probe" answers (tools)\n     fix: mcr tools probe\n',
    ),
    result.stdout,
  );
  assert.ok(
    result.stdout.includes('\nOK   server "writ" answers (tools)\n'),
    result.stdout,
  );
});
