"use strict";

// The one sentence every reader of secrets.env tells when the read fails: the admin listing, the
// locked writer and the router launch. A caller that rebuilds the sentence is red, by name. The
// router launch is the site whose order matters: secrets first, then the router-build guard.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { captureExit, captureReturn, mcr, secretsEnv, useEnv, withUnreadablePath } =
  require("./helpers");

// Every site of the sentence and the code it answers with: the listing reports one instead of
// throwing. `runRouter` reads secrets before it guards the router build, whose fixed service-home
// path no test machine has, and `tools` is a secrets command, so the read precedes that guard.
const SECRET_READERS = [
  { name: "admin secrets", at: 1, run: () => mcr.__test.runAdmin(["secrets"]) },
  { name: "storeSecret", at: 1, run: () => mcr.__test.storeSecret("A", "v"), throws: true },
  { name: "runRouter", at: 78, run: () => mcr.__test.runRouter(["tools", "demo"]), throws: true },
];

// The unreadable case runs in the shared withUnreadablePath subtest: skipped under root, the mode
// back in an after-hook registered before the hostile chmod (the shape 7ec09ac landed here).
for (const site of SECRET_READERS) {
  test(`${site.name} names the secrets file it cannot read`, async (t) => {
    const file = secretsEnv(t, "A=1\n");
    useEnv(t, { MCR_SERVICE_NODE: `${file}.no-node` }); // absent: no case can exec a live router

    await withUnreadablePath(t, "a 000 store is not readable by a human uid", file, () => {
      // A real failure to open, not ENOENT: no empty store is owed.
      const failed = site.throws ? captureExit(site.run, site.at) : captureReturn(site.run);
      const want = `mcr: cannot read ${file}: EACCES: permission denied, open '${file}'\n`;
      assert.equal(failed.stderr, want, failed.stderr);
      assert.equal(failed.stdout, "", "a failed read must not answer anything");
      if (!site.throws) assert.equal(failed.value, site.at, "the listing must not be empty");
    });

    // The after-hook above has put the mode back; a failed read must not have eaten the store.
    assert.equal(fs.readFileSync(file, "utf8"), "A=1\n", "the file must survive");
  });
}
