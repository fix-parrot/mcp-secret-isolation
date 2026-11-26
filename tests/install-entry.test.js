"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const {
  mcr,
  offlineEnv,
  runCli,
  stubExecutable,
} = require("./helpers");
const {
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
} = require("./install-server-fixture");

// The entry resolver of `mcr install-server` (src/install-package.ts): resolveEntryPoint, the
// package check in front of it, and the bin probe that reads the recorded entry. The installed
// package lives under the service account's home, so every fact the resolver reads is a privileged
// probe: the sudo stub is the only world these tests describe, and its log is what makes the
// resolver's choices observable. These cases sit apart from tests/install.test.js because they
// need their own sudo stub: the answer they must give is the `-f` probe for one exact path
// (precedent: tests/install-keep.test.js). The stub, the log readers and the registration contract
// are shared with tests/install-bin-entry.test.js in tests/install-server-fixture.js.

// The installed `demo` package, with the paths a row names inside it resolved.
function demoPackage(name) {
  const at = (file) => path.join(packageDir("demo", "demo-package"), file);
  return { pkgJson: at("package.json"), file: name && at(name) };
}

// The stubs every resolver run needs: the sudo world it probes, and the recorder of what it prints.
function stubbedResolver(t, files, bin) {
  return { log: stubResolverSudo(t, { bin, files }), out: useInstallServer(t) };
}

test("installNpm resolves a relative --entry inside the installed package", async (t) => {
  const { pkgJson, file: entry } = demoPackage("cli.js");
  const { log } = stubbedResolver(t, { [pkgJson]: true, [entry]: true });

  await mcr.__test.installNpm(npmRequest({ entry: "cli.js" }));

  const calls = sudoCalls(log);
  assert.deepEqual(probedFiles(calls), [pkgJson, entry], calls.join("\n"));
  assertProbesAskAsTheServiceUser(calls);
  assert.deepEqual(binProbes(calls), [], "a given --entry never reads the recorded bin");
  assert.ok(registeredAdd(calls).endsWith(registeredEntryLine(entry)), calls.join("\n"));
});

test("installNpm resolves a nested --entry under a scoped package's own directory", async (t) => {
  const dir = packageDir("demo", "@scope/demo");
  const pkgJson = path.join(dir, "package.json");
  const entry = path.join(dir, "dist", "bin", "cli.js");
  const { log } = stubbedResolver(t, { [pkgJson]: true, [entry]: true });

  await mcr.__test.installNpm(
    npmRequest({ spec: "@scope/demo@1.2.3", entry: "dist/bin/cli.js" }),
  );

  const calls = sudoCalls(log);
  assert.deepEqual(probedFiles(calls), [pkgJson, entry], calls.join("\n"));
  assert.ok(registeredAdd(calls).endsWith(registeredEntryLine(entry)), calls.join("\n"));
});

// The containment check is what keeps an --entry out of the rest of the filesystem. Each value
// reaches a path outside the package by a different route, and none of them may reach a probe.
const OUTSIDE_ENTRIES = [
  "/etc/passwd",
  "../sibling/cli.js",
  "bin/../../outside/cli.js",
];

test("installNpm refuses an --entry that does not stay inside the package", async (t) => {
  const { pkgJson } = demoPackage();
  const { log, out } = stubbedResolver(t, { [pkgJson]: true });

  for (const entry of OUTSIDE_ENTRIES) {
    const run = () => mcr.__test.installNpm(npmRequest({ entry }));
    await expectDie(out, run, `invalid --entry: ${entry}`);
  }

  const calls = sudoCalls(log);
  // The property this row means, not the exact probe list: a refused --entry never reaches a
  // probe, whichever of the package check and the containment rule the resolver runs first.
  assert.deepEqual(
    probedFiles(calls).filter((file) => file !== pkgJson),
    [],
    "a refused --entry is never probed",
  );
  assert.deepEqual(registrations(calls), [], "and nothing is registered");
});

test("installNpm reports an --entry the installed package does not have", async (t) => {
  const { pkgJson, file: entry } = demoPackage("missing.js");
  const { log, out } = stubbedResolver(t, { [pkgJson]: true, [entry]: false });

  const run = () => mcr.__test.installNpm(npmRequest({ entry: "missing.js" }));
  await expectDie(out, run, `entry point not found: ${entry}`);

  assert.deepEqual(probedFiles(sudoCalls(log)), [pkgJson, entry], "both probes, in order");
});

// No --entry: the resolver asks the pinned Node for the package's own bin entry, so a package that
// records `bin: "bin/cli.js"` installs as <package>/bin/cli.js.
test("installNpm with no --entry resolves the package's recorded bin entry", async (t) => {
  // A value no other expectation in this file produces: a resolver that read the package.json and
  // threw the probe's answer away could not land on this path by accident.
  const recorded = "bin/recorded-only.js";
  const { pkgJson, file: entry } = demoPackage(recorded);
  const { log, out } = stubbedResolver(t, { [pkgJson]: true, [entry]: true }, recorded);

  await mcr.__test.installNpm(npmRequest());

  const calls = sudoCalls(log);
  assert.deepEqual(probedFiles(calls), [pkgJson, entry], calls.join("\n"));
  assertProbesAskAsTheServiceUser(calls);
  assert.equal(binProbes(calls).length, 1, calls.join("\n"));
  // P2.3 built this path inside the resolver: the probe must read the package.json of that package
  // and nothing else, or one package's recorded bin is installed for another, and it must ask for
  // the `bin` property, running as the service user by the same rule as the access probes.
  const probe = binProbes(calls)[0];
  assert.ok(probe.startsWith(`-u ${mcr.__test.RUSER} `), probe);
  assert.ok(probe.includes(".bin"), probe);
  assert.ok(probe.includes(`require(${JSON.stringify(pkgJson)})`), probe);
  assert.ok(registeredAdd(calls).endsWith(registeredEntryLine(entry)), calls.join("\n"));
});

// The package check sits in front of the resolution, so a package npm never installed is named by
// its package.json path and its bin entry is never read; with --entry it is the same refusal,
// because the check neither knows nor cares how the entry would be found.
const MISSING_PACKAGE_VECTORS = [undefined, "cli.js"];

test("installNpm reports a package that is not there by its package.json path", async (t) => {
  const { pkgJson } = demoPackage();

  for (const entry of MISSING_PACKAGE_VECTORS) {
    const { log, out } = stubbedResolver(t, { [pkgJson]: false }, "bin/cli.js");

    const run = () => mcr.__test.installNpm(npmRequest({ entry }));
    await expectDie(out, run, `installed package not found at ${pkgJson}`);

    const calls = sudoCalls(log);
    assert.deepEqual(probedFiles(calls), [pkgJson], "the package check, and nothing after it");
    assert.deepEqual(binProbes(calls), [], "a package that is not there has no bin to read");
  }
});

// A package.json that names no bin is the probe's own failure: the resolver stops there rather than
// resolve an empty entry against the package directory and register that.
test("installNpm reports a package with no bin entry as the probe's failure", async (t) => {
  const { pkgJson } = demoPackage();
  const { log, out } = stubbedResolver(t, { [pkgJson]: true }, null);

  const run = () => mcr.__test.installNpm(npmRequest());
  await expectDie(out, run, () => failedBinProbe(sudoCalls(log)));

  const calls = sudoCalls(log);
  const why = "the failed probe stops the run, so the entry is never probed";
  assert.deepEqual(probedFiles(calls), [pkgJson], why);
  assert.equal(binProbes(calls).length, 1, calls.join("\n"));
});

// The npm query in front of a router upgrade (src/upgrade.ts): a failed one prints npm's own detail
// from stderr, not its stdout, and --check stops there, so this run installs nothing.
test("upgrade --router-only reports the npm stderr text when the version query fails", (t) => {
  stubExecutable(t, "npm", [
    "printf '5.0.0\\n'", "printf 'npm ERR! code E404\\n' >&2", "exit 1",
  ], { env: true });

  const result = runCli(["upgrade", "--router-only", "--check"], { env: offlineEnv(t) });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "mcr: cannot query npm: npm ERR! code E404\n");
});
