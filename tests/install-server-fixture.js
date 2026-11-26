"use strict";

// The install-server resolver tests' shared fixture: the sudo stub that is the only world these
// runs see, the log readers that make the resolver's choices observable, and the request, the
// output recorder and the die check its three consumers need. tests/install-entry.test.js pins
// the operator's --entry and the package check in front of it; tests/install-bin-entry.test.js
// pins the bin entry an installed package records for itself; tests/install-probes.test.js the
// probes and the containment around them. All three drive the resolver of src/install-package.ts
// and pin the same router registration, so that contract is one edit here and not three. The
// artifact loader and the env pinning are tests/helpers.js's; this file is what they agree on.
// `node --test` does not collect this file: only `*.test.js` is.

const assert = require("node:assert/strict");
const path = require("node:path");
const { mcr, sudoCaseStub, tempDir, useEnv } = require("./helpers");
// support.js owns the reader; the name these files' cases call it by stays here.
const { loggedCalls: sudoCalls } = require("./support");

// What the pinned Node prints for a package.json that names no bin; the resolver reports it as the
// probe's own failure, so one name serves the stub and the expected message.
const NO_BIN_ENTRY = "no bin entry";

// The bin probe is the only privileged call that requires a package.json, so that is how the log
// recognises it: both files pin what the probe does and that it asks as the service user, never the
// wording of the script the resolver hands the pinned Node, so a rename cannot redden them.
const BIN_PROBE_MARKER = "require(";

// Where npm put the package: the resolver's own root, re-derived here as the expectation, so a
// resolver that joins the entry against the server tree instead probes, registers and reports a
// different path, and reddens the test that names it.
function packageDir(name, packageName) {
  return path.join(mcr.__test.SERVERS_DIR, name, "node_modules", packageName);
}

// The sudo seam the resolver is asserted through. The bin probe (the pinned Node, run as the
// service user) answers `bin`, fails with the probe's own sentence when `bin` is null, and is never
// scripted when `bin` is absent; each path in `files` answers the `-f` probe naming exactly it, and
// every other path is missing; every other call — the npm install, the seals, the registration —
// succeeds, and every call is logged.
function stubResolverSudo(t, { bin, files }) {
  const cases = [];
  if (bin !== undefined) {
    const answer =
      bin === null
        ? `printf '%s\\n' ${JSON.stringify(NO_BIN_ENTRY)} >&2; exit 1`
        : `printf '%s' ${JSON.stringify(bin)}`;
    cases.push(`  *"${BIN_PROBE_MARKER}"*) ${answer} ;;`);
  }
  for (const [file, present] of Object.entries(files)) {
    cases.push(`  *"/bin/test -f ${file}") exit ${present ? 0 : 1} ;;`);
  }
  cases.push('  *"/bin/test -f "*) exit 1 ;;');
  return sudoCaseStub(t, cases).log;
}

// The files the access probes asked about, in the order they asked: how a test sees which paths the
// resolver resolved, without reading its source.
function probedFiles(calls) {
  const marker = "/bin/test -f ";
  return calls
    .filter((line) => line.includes(marker))
    .map((line) => line.slice(line.indexOf(marker) + marker.length));
}

// The access probes must ask as the service user: the router runs the entry point under that
// account, so a file only root can read is not an installed entry point. The probe's own argv shows
// who was asked.
function assertProbesAskAsTheServiceUser(calls) {
  const asked = `-n -u ${mcr.__test.RUSER} env `;
  for (const line of calls.filter((call) => call.includes("/bin/test -f "))) {
    assert.ok(line.startsWith(asked), line);
  }
}

// The bin probes the run made: an empty answer means the resolver never read the recorded entry.
function binProbes(calls) {
  return calls.filter((line) => line.includes(BIN_PROBE_MARKER));
}

// What the resolver prints when the bin probe fails: the probe's own command, with the value after
// `-e` masked as an assignment (the masking rule belongs to describeCmd in process.ts), and the
// probe's sentence as the detail. The command is the call the resolver logged, so the row pins the
// failure and not the wording of the script the resolver hands the pinned Node.
function failedBinProbe(calls) {
  const script = binProbes(calls)[0].match(/ -e (.*)$/)[1];
  const command = `${mcr.__test.serviceNodePath()} -e ${script.split("=")[0]}=***`;
  return `command failed as routeruser (${command}): ${NO_BIN_ENTRY}`;
}

// The router registrations the run made.
function registrations(calls) {
  return calls.filter((line) =>
    line.includes(`${mcr.__test.serviceRouterPath()} add`),
  );
}

// The one registration: the run registered exactly one entry point. `label` is what a table row
// calls itself, so a failure names the row whose calls these are.
function registeredAdd(calls, label) {
  const rows = registrations(calls);
  const why = calls.join("\n");
  assert.equal(rows.length, 1, label ? `${label}: ${why}` : why);
  return rows[0];
}

// The tail that registration must end with: the router's add, the pinned Node as the command, and
// this entry as its only argument. The whole tail is pinned, so a resolver that registers the bare
// name `node` for the command cannot pass.
function registeredEntryLine(entry) {
  const { serviceRouterPath, serviceNodePath } = mcr.__test;
  return `${serviceRouterPath()} add --description demo server demo ${serviceNodePath()} ${entry}`;
}

// The `mcr install-server --npm` request the cases share; `spec` is what npm was given, so the
// package name the resolver walks into the tree is derived from it. Nothing sets --entry unless an
// override does: a row that pins the recorded bin needs a resolver with only the package's own
// words to go on.
function npmRequest(overrides = {}) {
  return {
    name: "demo",
    description: "demo server",
    spec: "demo-package",
    entry: undefined,
    envs: [],
    kind: "npm",
    ...overrides,
  };
}

// The run environment the install-server helpers need: euid 0 for the root assertion, and a run
// directory as the cwd of every service command. The die's line is recorded rather than printed:
// that recorder is how each refusal is pinned; the install's `== ...` progress lines stay visible,
// as they do in tests/install.test.js. Both shapes come back, because the two files read the
// recorder in the shape each of them uses: `printed` is the raw array a loop drains itself,
// `takeStderr` is the same text already joined and reset.
function useInstallServer(t) {
  t.mock.method(process, "geteuid", () => 0);
  useEnv(t, { MCR_RUN_DIR: tempDir(t, "mcr-run-") });
  const printed = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    printed.push(String(chunk));
    return true;
  });
  return {
    printed,
    // What the install printed since the last call, so a loop can pin one refusal per round.
    takeStderr() {
      const text = printed.join("");
      printed.length = 0;
      return text;
    },
  };
}

// The text this run printed, taken once and reset, from either shape of the recorder above.
function takePrinted(out) {
  if (!Array.isArray(out)) return out.takeStderr();
  const text = out.join("");
  out.length = 0;
  return text;
}

// The die an async install path rejects with: exit 1, this message, and this one line printed.
// The resolver dies before the install ever awaits, so the rejection is taken by hand: a function
// that throws on its way in is not what `assert.rejects` was built for.
async function expectDie(out, run, message) {
  let thrown;
  try {
    await run();
  } catch (err) {
    thrown = err;
  }
  // A row whose expected text comes from the call the resolver logged passes a builder, so that the
  // sudo log is read after the run rather than before it.
  const expected = typeof message === "function" ? message() : message;
  assert.ok(thrown instanceof mcr.McrExit, `the install did not die: ${String(thrown)}`);
  assert.equal(thrown.code, 1);
  assert.equal(thrown.message, expected);
  assert.equal(takePrinted(out), `mcr: ${expected}\n`);
}

module.exports = {
  assertProbesAskAsTheServiceUser,
  binProbes,
  expectDie,
  failedBinProbe,
  npmRequest,
  packageDir,
  probedFiles,
  registeredAdd,
  registeredEntryLine,
  registrations,
  stubResolverSudo,
  sudoCalls,
  useInstallServer,
};
