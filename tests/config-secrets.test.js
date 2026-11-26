"use strict";

// The secrets store: reading secrets.env and the locked write path that `mcr secret NAME` uses.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureExit,
  captureOutput,
  mcr,
  secretsEnv,
  tempDir,
  useEnv,
} = require("./helpers");

test("readSecrets skips comments, malformed lines, and reserved names", (t) => {
  secretsEnv(
    t,
    "API_KEY=abc\nPATH=/bad\n# comment\nBAD LINE\nlower=ok\n",
  );

  assert.deepEqual(mcr.__test.readSecrets(), { API_KEY: "abc", lower: "ok" });
});

test("readSecretsResult tells a missing store from a read failure", (t) => {
  secretsEnv(t);
  assert.deepEqual(mcr.__test.readSecretsResult(), { ok: true, secrets: {} });

  useEnv(t, { MCR_SECRETS_ENV: tempDir(t) });
  assert.equal(mcr.__test.readSecretsResult().ok, false);
});

test("storeSecret replaces one entry and keeps mode 0600", (t) => {
  const file = secretsEnv(t, "A=old\nB=keep\n");

  const { stdout } = captureOutput(() => {
    mcr.__test.storeSecret("A", "new");
  });

  assert.equal(fs.readFileSync(file, "utf8"), "B=keep\nA=new\n");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(stdout, "secret A set\n");
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test("storeSecret rejects reserved names, empty values, and values with quotes or spaces", (t) => {
  const file = secretsEnv(t);

  const rejected = [
    [
      "PATH",
      "x",
      "mcr: reserved secret name: PATH (it would change the service environment)\n",
    ],
    ["A", "", "mcr: empty value\n"],
    [
      "A",
      "has space",
      "mcr: the value must not contain quotes, spaces, backslashes or newlines\n",
    ],
    [
      "A",
      'has"quote',
      "mcr: the value must not contain quotes, spaces, backslashes or newlines\n",
    ],
    [
      "A",
      "has'quote",
      "mcr: the value must not contain quotes, spaces, backslashes or newlines\n",
    ],
  ];
  for (const [name, value, message] of rejected) {
    assert.equal(
      captureExit(() => mcr.__test.storeSecret(name, value), 2).stderr,
      message,
    );
  }
  assert.equal(fs.existsSync(file), false);
});

test("storeSecret takes over a lock older than 60 seconds", (t) => {
  const file = secretsEnv(t, "A=old\n");
  fs.mkdirSync(`${file}.lock`);
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(`${file}.lock`, past, past);

  mcr.__test.storeSecret("A", "new");

  assert.ok(fs.readFileSync(file, "utf8").includes("A=new"));
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test("storeSecret rejects a fresh lock with the pinned busy message", (t) => {
  const file = secretsEnv(t, "A=old\n");
  fs.mkdirSync(`${file}.lock`);

  assert.equal(
    captureExit(() => mcr.__test.storeSecret("B", "other"), 1).stderr,
    `mcr: ${file} is busy\n`,
  );
  assert.equal(fs.readFileSync(file, "utf8"), "A=old\n");
});
