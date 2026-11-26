"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { mcr } = require("./helpers");
const {
  binProbes,
  expectDie,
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

// The bin entry an installed package records for itself (src/install-package.ts), and what the
// install may let it say. A recorded entry is the package's own words, not an operator argument,
// and the router re-launches whatever the install registers, so a value that leaves the package
// directory is persistence outside every sealed tree the stack checks. These rows sit apart from
// tests/install-entry.test.js, which pins the operator's --entry, and, as
// tests/install-keep.test.js does, they run against a sudo stub whose answer is the `-f` probe for
// one exact path. The stub, the log readers and the registration contract are the shared ones in
// tests/install-server-fixture.js; what is this file's own is the recorded bin and the rule on it.

// The rule the resolver applies to the operator's --entry now covers these too. A `..` hop leaves
// the package directory; an absolute value is refused with it, because the resolver joins the
// recorded value onto the package directory, so such a value stays inside only thanks to that join.
// The last row is what a package may still record, and it is the state the earlier ledger left
// open: no refused value below ever reaches a probe or the router.
const RECORDED_BINS = [
  { bin: "../../evil.js", inside: false },
  { bin: "../../../../../../../../etc/passwd", inside: false },
  { bin: "/opt/evil.js", inside: false },
  { bin: "bin/cli.js", inside: true },
];

test(
  "installNpm guards the bin entry a package records, refusing one that leaves the package",
  async (t) => {
    const dir = packageDir("demo", "demo-package");
    const pkgJson = path.join(dir, "package.json");
    for (const { bin, inside } of RECORDED_BINS) {
      const { printed } = useInstallServer(t);
      const entry = inside ? path.join(dir, ...bin.split("/")) : null;
      const files = { [pkgJson]: true, ...(entry ? { [entry]: true } : null) };
      const log = stubResolverSudo(t, { bin, files });

      if (entry === null) {
        await expectDie(
          printed,
          () => mcr.__test.installNpm(npmRequest()),
          `invalid bin entry: ${bin}`,
        );
        const calls = sudoCalls(log);
        assert.deepEqual(probedFiles(calls), [pkgJson], `${bin}: refused, never probed`);
        assert.deepEqual(registrations(calls), [], `${bin}: nothing registered`);
        continue;
      }

      await mcr.__test.installNpm(npmRequest());
      const calls = sudoCalls(log);
      const [probe] = binProbes(calls);
      assert.ok(probe?.startsWith(`-u ${mcr.__test.RUSER} `), `${bin}: ${probe}`);
      assert.deepEqual(probedFiles(calls), [pkgJson, entry], `${bin}: ${calls.join("\n")}`);
      assert.ok(
        registeredAdd(calls, bin).endsWith(registeredEntryLine(entry)),
        `${bin}: ${calls.join("\n")}`,
      );
    }
  },
);
