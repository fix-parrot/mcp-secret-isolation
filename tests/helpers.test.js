"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { tempDir, useEnv } = require("./helpers");

// A key no fixture sets, so what the test leaves behind is what the test itself wrote.
const PROBE = "MCR_PIN_PROBE";

// useEnv owns the restore. node:test runs after-hooks in registration order, so one hook per
// registration would give a repeated key back the value the later registration saw.
test("useEnv gives a key a test pinned twice the value it had before", async (t) => {
  process.env[PROBE] = "before";
  await t.test("pins the same key twice", (t) => {
    useEnv(t, { [PROBE]: "first" });
    useEnv(t, { [PROBE]: "second" });
    // The last pin is what the body sees, as it did with one hook per registration.
    assert.equal(process.env[PROBE], "second");
  });
  assert.equal(process.env[PROBE], "before");
});

test("useEnv unsets a key a test pinned twice that was absent before", async (t) => {
  delete process.env[PROBE];
  await t.test("pins an absent key twice", (t) => {
    useEnv(t, { [PROBE]: "first" });
    useEnv(t, { [PROBE]: "second" });
  });
  assert.equal(process.env[PROBE], undefined);
});

test("useEnv leaves no key naming a deleted temp dir", async (t) => {
  process.env[PROBE] = "outside";
  await t.test("pins the key to two temp dirs of its own", (t) => {
    useEnv(t, { [PROBE]: tempDir(t) });
    useEnv(t, { [PROBE]: tempDir(t) });
  });
  // Both directories went with the subtest; the key must name neither of them.
  assert.equal(process.env[PROBE], "outside");
});

test("useEnv restores every key a test pinned, not only the last one", async (t) => {
  process.env.MCR_PIN_A = "a";
  await t.test("pins two keys in two calls", (t) => {
    useEnv(t, { MCR_PIN_A: "A" });
    useEnv(t, { MCR_PIN_B: "B" });
    assert.equal(process.env.MCR_PIN_A, "A");
    assert.equal(process.env.MCR_PIN_B, "B");
  });
  assert.equal(process.env.MCR_PIN_A, "a");
  assert.equal(process.env.MCR_PIN_B, undefined);
});
