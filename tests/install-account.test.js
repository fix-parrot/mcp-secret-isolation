"use strict";

// The service account layer: ensureUserAndGroup driven over canned dscl records, the one path
// that creates, refuses and re-locks the account the whole stack chowns.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  captureExit,
  captureOutput,
  mcr,
  stubExecutable,
} = require("./helpers");
const { loggedCalls } = require("./support");

// The ids this file installs: not the defaults, so a comparison that reads the wrong number
// cannot pass by coincidence.
const IDS = { uid: 471, gid: 471 };
const RUSER = mcr.__test.RUSER;
const RGROUP = mcr.__test.RGROUP;
const GROUP_DN = `/Groups/${RGROUP}`;
const USER_DN = `/Users/${RUSER}`;
const NO_RECORDS = { [GROUP_DN]: null, [USER_DN]: null };

// The attributes the create step writes, as argv pairs in the order serviceUserAttrs spells
// them: the create case expects them in the log, the re-lock fixture reads them back as lines.
const USER_ATTRS = [
  "UserShell /usr/bin/false",
  "RealName mcp-compress-router service user",
  "UniqueID 471",
  "PrimaryGroupID 471",
  `NFSHomeDirectory ${mcr.__test.RHOME}`,
  "IsHidden 1",
];
const USER_RECORD = USER_ATTRS.map((pair) => pair.replace(" ", ": "));

// The sudo seam the account steps are asserted through: each canned record answers one `-read`
// (null is an absent record, exit 1), every other call — the creates — succeeds, and each call
// is logged. `occupants` answers the unprivileged `dscl -list` that idOccupant reads, keyed by its
// `<scope> <attr>` query; a query that is not listed leaves that id free. Both stubs share the one
// case list because neither of them ever sees the privileged verbs.
function stubAccountReads(t, records, occupants = {}) {
  const lines = ['case "$*" in'];
  for (const [dn, record] of Object.entries(records)) {
    const answer =
      record === null
        ? "exit 1"
        : `printf '%s\\n' ${record.map((item) => JSON.stringify(item)).join(" ")}`;
    lines.push(`  *"-read ${dn}"*) ${answer} ;;`);
  }
  for (const [query, holder] of Object.entries(occupants))
    lines.push(`  *"-list ${query}"*) printf '%s\\n' ${JSON.stringify(holder)} ;;`);
  lines.push("esac", "exit 0");
  const stub = stubExecutable(t, "sudo", lines, { env: true });
  stubExecutable(t, "dscl", lines, { env: true });
  return stub.log;
}

test("ensureUserAndGroup creates the group and user in the dscl argv order", (t) => {
  const log = stubAccountReads(t, NO_RECORDS);

  captureOutput(() => mcr.__test.ensureUserAndGroup(IDS));

  assert.deepEqual(loggedCalls(log), [
    `dscl . -read ${GROUP_DN}`,
    `dscl . -read ${USER_DN}`,
    `dscl . -create ${GROUP_DN}`,
    `dscl . -create ${GROUP_DN} PrimaryGroupID 471`,
    `dscl . -create ${USER_DN}`,
    ...USER_ATTRS.map((pair) => `dscl . -create ${USER_DN} ${pair}`),
  ]);
});

test("ensureUserAndGroup refuses a group whose gid belongs to another account", (t) => {
  stubAccountReads(t, { [GROUP_DN]: ["PrimaryGroupID: 470"], [USER_DN]: null });

  const { stdout, stderr } = captureExit(
    () => mcr.__test.ensureUserAndGroup(IDS),
    1,
  );
  assert.ok(stdout.includes("user and group"), stdout);
  assert.equal(
    stderr,
    `mcr: ${GROUP_DN} exists with gid 470, not 471; remove the group and run mcr install again\n`,
  );
});

test("ensureUserAndGroup refuses a user record that is not the service account", (t) => {
  stubAccountReads(t, {
    [GROUP_DN]: ["GID: 471", "PrimaryGroupID: 471"],
    [USER_DN]: ["UniqueID: 501", "PrimaryGroupID: 471"],
  });

  const { stderr } = captureExit(() => mcr.__test.ensureUserAndGroup(IDS), 1);
  assert.equal(
    stderr,
    `mcr: ${USER_DN} exists but is not the mcr service account ` +
      `(UniqueID is not 471); remove ${USER_DN} and the group ${RGROUP}, ` +
      "then run mcr install again\n",
  );
});

// A free record whose id somebody else holds: the refusal names the holder and precedes the creates.
test("ensureUserAndGroup refuses a gid that another account already holds", (t) => {
  const log = stubAccountReads(t, NO_RECORDS, { "/Groups PrimaryGroupID": "postgres 471" });

  const { stderr } = captureExit(() => mcr.__test.ensureUserAndGroup(IDS), 1);
  assert.equal(
    stderr,
    "mcr: gid 471 is already taken by postgres; mcr never picks another number. " +
      "Free 471 or pass --service-gid N with N in 450-499\n",
  );
  assert.deepEqual(loggedCalls(log).filter((call) => call.includes(" -create ")), []);
});

test("ensureUserAndGroup refuses a uid that another account already holds", (t) => {
  const log = stubAccountReads(t, NO_RECORDS, { "/Users UniqueID": "mailnull 471" });

  const { stderr } = captureExit(() => mcr.__test.ensureUserAndGroup(IDS), 1);
  assert.equal(
    stderr,
    "mcr: uid 471 is already taken by mailnull; mcr never picks another number. " +
      "Free 471 or pass --service-uid N with N in 450-499\n",
  );
  assert.deepEqual(loggedCalls(log).filter((call) => call.includes(" -create ")), []);
});

test("ensureUserAndGroup re-locks an existing account and warns about its authentication data", (t) => {
  const log = stubAccountReads(t, {
    [GROUP_DN]: ["GID: 471", "PrimaryGroupID: 471"],
    [USER_DN]: [
      ...USER_RECORD.slice(0, 5),
      "IsHidden: 0",
      "AuthenticationAuthority: ;dsTypeBasicAuth;1",
    ],
  });

  const { stdout, stderr } = captureOutput(() =>
    mcr.__test.ensureUserAndGroup(IDS),
  );
  assert.ok(
    loggedCalls(log).includes(`dscl . -create ${USER_DN} IsHidden 1`),
    loggedCalls(log).join("\n"),
  );
  assert.equal(
    stdout,
    "\n== user and group\n   user already exists — re-locking it\n",
  );
  assert.equal(
    stderr,
    `mcr: ${USER_DN} carries authentication data (AuthenticationAuthority); ` +
      "mcr never sets a password — review the account\n",
  );
});
