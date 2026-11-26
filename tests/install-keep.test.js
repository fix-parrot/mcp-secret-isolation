"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureOutput,
  homeDir,
  mcr,
  stubExecutable,
  tempDir,
  useEnv,
} = require("./helpers");
const { loggedCalls } = require("./support");

// The two if-missing installers keep an existing destination instead of overwriting it.

// The sudo seam the two installers are asserted through: every call is logged, the `-f` probe for
// `probe` answers `exists`, every other call succeeds. This file keeps its own sudo stub because
// the answer it must give is the `-f` probe, unlike the shared `stubSudo`.
function stubKeepSudo(t, probe, exists) {
  return stubExecutable(
    t,
    "sudo",
    [
      `if [ "$*" = ${JSON.stringify(`/bin/test -f ${probe}`)} ]; then exit ${exists ? 0 : 1}; fi`,
      "exit 0",
    ],
    { env: true },
  );
}

// An absent destination costs the run the probe and one 0600 install owned by the service user;
// it returns the source that install copied from.
function assertInstalled(log, stdout, dest) {
  const calls = loggedCalls(log);
  assert.equal(calls.length, 2, calls.join("\n"));
  assert.equal(calls[0], `/bin/test -f ${dest}`);
  const head = "install -m 600 -o routeruser -g routeruser ";
  assert.ok(calls[1].startsWith(head) && calls[1].endsWith(` ${dest}`), calls[1]);
  assert.doesNotMatch(stdout, /exists — kept/);
  return calls[1].slice(head.length, -dest.length - 1);
}

// A present destination costs the run the probe alone, the kept sentence, and no write at all.
function assertKept(log, dest, stdout, existing) {
  assert.deepEqual(loggedCalls(log), [`/bin/test -f ${dest}`], "the probe is the only privileged call");
  assert.ok(stdout.includes(`   ${dest} exists — kept\n`), stdout);
  assert.equal(fs.readFileSync(dest, "utf8"), existing, "the existing bytes are read back unchanged");
}

// The credentials move under a temp service tree: the human copy is always there, `kept` is what
// an existing service copy holds, and the probe is told just that.
function credentialsMove(t, kept) {
  const home = homeDir(t);
  const source = mcr.__test.humanCredentials(home);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, '{"token":"human"}\n');
  const service = tempDir(t);
  useEnv(t, { MCR_ROUTER_CONFIG: path.join(service, "router-mcp.json") });
  const dest = mcr.__test.serviceCredentials();
  assert.equal(dest, path.join(service, "credentials.json"), "the step installs where the fixture points");
  if (kept !== undefined) fs.writeFileSync(dest, kept);
  return { dest, log: stubKeepSudo(t, dest, kept !== undefined).log, source };
}

test("ensureSecretsFile installs an absent secrets.env and says it created one", (t) => {
  const dest = path.join(tempDir(t), "secrets.env");
  useEnv(t, { MCR_SECRETS_ENV: dest });
  const { log } = stubKeepSudo(t, dest, false);

  const { stdout } = captureOutput(() => mcr.__test.ensureSecretsFile());

  assert.match(assertInstalled(log, stdout, dest), /mcr-install-[^/]+\/secrets\.env$/);
  assert.ok(stdout.includes(`created an empty ${dest}; add keys with: mcr secret <NAME>`), stdout);
});

test("ensureSecretsFile keeps an existing secrets.env and installs nothing", (t) => {
  const existing = "TOKENGUARD_API_KEY=kept\n";
  const dest = path.join(tempDir(t), "secrets.env");
  fs.writeFileSync(dest, existing);
  useEnv(t, { MCR_SECRETS_ENV: dest });
  const { log } = stubKeepSudo(t, dest, true);

  const { stdout } = captureOutput(() => mcr.__test.ensureSecretsFile());

  assertKept(log, dest, stdout, existing);
  assert.doesNotMatch(stdout, /created an empty/);
});

test("moveCredentials installs the service copy when it is absent", (t) => {
  const { dest, log, source } = credentialsMove(t, undefined);

  const { stdout } = captureOutput(() => mcr.__test.moveCredentials());

  assert.equal(assertInstalled(log, stdout, dest), source, "the step copies the human file");
  assert.match(stdout, /the human credentials\.json copy was removed/);
});

test("moveCredentials keeps an existing service copy and installs nothing", (t) => {
  const existing = '{"token":"service"}\n';
  const { dest, log, source } = credentialsMove(t, existing);

  const { stdout } = captureOutput(() => mcr.__test.moveCredentials());

  assertKept(log, dest, stdout, existing);
  assert.equal(fs.existsSync(source), false, "the human copy goes either way");
});
