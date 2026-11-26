"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  CLI,
  assertOwnerMode,
  assertSealed,
  mcr,
  runCli,
  stubSudo,
  tempDir,
  useEnv,
  useRefusingSudo,
} = require("./helpers");
const { clearMcrEnv } = require("./support");

test("MCR_VERSION equals the version in package.json", () => {
  const pkg = require("../package.json");
  assert.equal(mcr.MCR_VERSION, pkg.version);
});

test("--version prints the version and exits before any other dispatch", () => {
  const result = runCli(["--version", "--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${mcr.MCR_VERSION}\n`);
});

test("the artifact starts with the node shebang", () => {
  const text = fs.readFileSync(CLI, "utf8");
  assert.ok(text.startsWith("#!/usr/bin/env node\n"));
});

test("requiring the artifact does not run the program", () => {
  const result = spawnSync(
    process.execPath,
    ["-e", `require(${JSON.stringify(CLI)})`],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("--help prints the usage block and exits 0", () => {
  const result = runCli(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^usage: mcr /);
  // The command groups precede the hidden-mode line; the first word after "mcr" on a line is its key.
  const listed = result.stdout
    .split("\nHidden modes:")[0]
    .split("\n")
    .map((line) => /^ {2}mcr ([a-z][a-z-]*)(?: |$)/.exec(line)?.[1])
    .filter((name) => name !== undefined);
  assert.deepEqual(listed, mcr.__test.commandNames);
});

test("install --help prints its flags and exits before sudo", () => {
  const result = runCli(["install", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^usage: mcr install \[--service-uid N\] \[--service-gid N\]/);
  assert.match(result.stdout, /--service-uid N/);
  assert.match(result.stdout, /--service-gid N/);
});

test("a command that matches a prototype property is unknown", () => {
  for (const name of ["toString", "constructor", "__proto__"]) {
    const result = runCli([name]);
    assert.equal(result.status, 2, name);
    assert.match(result.stderr, /unknown command/, name);
  }
});

test("writeAtomic creates the parent directory and applies the mode", (t) => {
  const root = tempDir(t);
  const cases = [
    ["nested/deeper/file.txt", "hello\n", undefined, 0o600],
    ["launcher.sh", "#!/bin/sh\n", 0o755, 0o755],
  ];
  for (const [name, text, mode, expected] of cases) {
    const target = path.join(root, name);
    mcr.__test.writeAtomic(target, text, mode);
    assert.equal(fs.readFileSync(target, "utf8"), text);
    assertOwnerMode(target, expected);
  }
});

test("fileSha256 hashes a file and reports what it could not read", (t) => {
  const root = tempDir(t);
  const file = path.join(root, "data.txt");
  fs.writeFileSync(file, "abc");

  assert.deepEqual(mcr.__test.fileSha256(file), {
    kind: "ok",
    digest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  });
  assert.deepEqual(mcr.__test.fileSha256(path.join(root, "missing.txt")), {
    kind: "unreadable",
  });
  assert.equal(
    mcr.__test.sameDigest(
      { kind: "unreadable" },
      { kind: "unreadable" },
    ),
    false,
  );
});

test("probeOutcome recognizes both sudo password wordings", () => {
  const failure = (stderr, status = 1) => ({
    status,
    stderr,
    stdout: "",
    error: undefined,
    pid: 1,
    signal: null,
    output: [],
  });
  for (const stderr of [
    "sudo: a password is required\n",
    "Password:",
  ]) {
    assert.deepEqual(mcr.__test.probeOutcome(failure(stderr)), {
      status: "unavailable",
    });
  }
  assert.equal(
    mcr.__test.probeOutcome(failure("shasum: /root/mcr: No such file")).status,
    "failed",
  );
  assert.equal(
    mcr.__test.probeOutcome({
      ...failure("", null),
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
    }).status,
    "timedout",
  );
});

test("fileSha256 through sudo goes through the bounded probe", (t) => {
  const runDir = tempDir(t, "mcr-run-");
  useEnv(t, { MCR_RUN_DIR: runDir });
  // The shared refusing sudo, with the stub recording "$PWD|$*" so the probe's cwd is pinned.
  const { dir, seen } = useRefusingSudo(t, { cwd: true });

  assert.deepEqual(mcr.__test.fileSha256("/root/mcr", { via: "sudo" }), {
    kind: "unverified",
  });
  const [cwd, argv] = fs.readFileSync(seen, "utf8").trim().split("\n")[0].split("|");
  assert.equal(cwd, fs.realpathSync(runDir), "the probe's cwd is the run directory");
  assert.equal(argv, "-n /usr/bin/shasum -a 256 /root/mcr");

  // An interactive prompt (capital P) is the same skip, not a mismatch.
  fs.writeFileSync(
    path.join(dir, "sudo"),
    "#!/bin/sh\nprintf 'Password:' >&2\nexit 1\n",
  );
  assert.deepEqual(mcr.__test.fileSha256("/root/mcr", { via: "sudo" }), {
    kind: "unverified",
  });
});

test("describeCmd hides the value after -e and --env", () => {
  assert.equal(
    mcr.__test.describeCmd([
      "npm",
      "install",
      "-e",
      "NAME=value",
      "--env",
      "OTHER=secret",
      "plain",
    ]),
    "npm install -e NAME=*** --env OTHER=*** plain",
  );
  assert.equal(mcr.__test.describeCmd(["cmd", "-e", "barevalue"]), "cmd -e ***");
  assert.equal(mcr.__test.describeCmd(["cmd", "--env"]), "cmd --env");
});


// The service tree under a MCR_SERVICE_HOME override: a temp root for what install stages, the
// home it lays out, a sudo that logs every call, and a broker source to copy. Built once per case.
function serviceTreeFixture(t) {
  const root = tempDir(t);
  const home = path.join(root, "service-home");
  useEnv(t, { ...clearMcrEnv(), MCR_SERVICE_HOME: home });
  const sudo = stubSudo(t);
  const source = path.join(root, "broker.mjs");
  fs.writeFileSync(source, "");
  return { root, home, sudo, source };
}

test("install writes the service tree the resolvers name", (t) => {
  const { home, sudo, source } = serviceTreeFixture(t);

  mcr.__test.installBrokerServiceFile({ path: source, fromRelease: true });

  const calls = fs.readFileSync(sudo.log, "utf8").trim().split("\n");
  const install = calls.find((line) => line.startsWith("install "));
  assert.ok(install !== undefined, "the broker copy was not installed");
  assert.ok(
    install.endsWith(` ${path.join(home, "bin", "broker.mjs")}`),
    install,
  );
});

// The install-time tree follows the override too: the directories it creates and the modes it seals.
test("createDirs creates and seals the service tree the resolvers name", (t) => {
  const { home, sudo } = serviceTreeFixture(t);

  mcr.__test.createDirs();

  const after = fs.readFileSync(sudo.log, "utf8").trim().split("\n");
  assert.ok(
    after.includes(`mkdir -p ${mcr.__test.serviceDirs(home).join(" ")}`),
    after.join("\n"),
  );
  assert.ok(
    after.includes(`chmod 700 ${home} ${path.join(home, "tmp")}`),
    after.join("\n"),
  );
});

// The bridge plist hands the daemon the resolved service home; the arguments of both plists are
// pinned once, in tests/integrations.test.js and tests/broker-cli.test.js.
test("the bridge plist hands the daemon the resolved service home", (t) => {
  const { home } = serviceTreeFixture(t);

  assert.equal(
    mcr.__test.bridgePlistDict().EnvironmentVariables.MCR_SERVICE_HOME,
    home,
  );
});
