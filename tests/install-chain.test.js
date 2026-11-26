"use strict";

// The chain verdicts `mcr install-server` takes before it touches anything privileged: the helper
// check the human wrapper runs (rootOwnershipProblem, src/install.ts) and the command check the
// root side runs before it registers a stdio server (commandProblem, src/install-register.ts).
// Both walk the chain through a stat source the caller supplies, and this file pins the one verdict
// that source can return which the other two states cannot: a stat it could not perform. The rest
// of the two adapters' verdicts are pinned in tests/install.test.js, which is where the missing,
// writable and owner sentences live; this file is apart because that file is at its line budget and
// sits with another batch this run. No row here reads a file or runs sudo: the adapters are handed
// a source that answers `unknown`, the state a sudo needing a password leaves behind.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mcr } = require("./helpers");

// The path is never touched: a source that answers `unknown` decides before any walk step matters.
const CANNOT_STAT = () => "unknown";
const HELPER = "/usr/local/libexec/mcr/mcr";
const COMMAND = "/opt/app/tool";

// The sudo sentence has one spelling, in describeChainProblem (src/paths.ts), and neither adapter
// carries its own copy: these two rows are what prove an adapter still reaches it, so an unreachable
// security branch cannot come back as a per-adapter wording, and a lost forwarding cannot hide.
test("rootOwnershipProblem says the sudo verdict for a chain its caller could not stat", () => {
  assert.equal(
    mcr.__test.rootOwnershipProblem(HELPER, CANNOT_STAT),
    `${HELPER} cannot be verified without sudo; run: mcr install`,
  );
});

test("commandProblem says the sudo verdict for a command its caller could not stat", () => {
  assert.equal(
    mcr.__test.commandProblem(COMMAND, { statOf: CANNOT_STAT }),
    `${COMMAND} cannot be verified without sudo`,
  );
});
