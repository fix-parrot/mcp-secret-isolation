"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  ROUTERUSER,
  assertSealed,
  captureExit,
  offlineEnv,
  runCli,
  captureOutput,
  homeDir,
  literalSecret,
  mcr,
  stubExecutable,
  stubSudo,
  sudoCaseStub,
  tempDir,
  useEnv,
} = require("./helpers");
const { loggedCalls } = require("./support");

function stubRouterInstall(t, version) {
  return sudoCaseStub(t, [
    `  *" --version") printf '%s\\n' ${JSON.stringify(version)} ;;`,
  ]);
}

function executable(dir, name, mode = 0o755) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\n");
  fs.chmodSync(file, mode);
  return file;
}

function addArgs({
  description = "demo server",
  source = ["--npm", "demo-package"],
} = {}) {
  return ["--name", "demo", "--description", description, ...source];
}

// The valid StdioSpec: only the fields a case differs on; an unknown key still reaches the expectation, so a typo is a red, not a silent drop.
function customServer(overrides = {}) {
  return { name: "demo", description: "demo server", command: "/usr/bin/true", args: [], envs: [], ...overrides };
}

const BASE_ARGS = addArgs();

function privArgs(...extra) {
  return [...BASE_ARGS, ...extra];
}

// The install-server helpers are root-only; the tests reach them through the __test seam with euid 0 mocked. The boundary has its own test below.
function asRoot(t) {
  t.mock.method(process, "geteuid", () => 0);
}

test("the install-server helpers refuse to run without root", (t) => {
  // Never root, whatever runs the suite: under a root runner the real geteuid would pass the
  // guard and the calls below would reach sudo.
  t.mock.method(process, "geteuid", () => 501);
  const calls = [
    () => mcr.__test.privInstallServer(BASE_ARGS),
    () => mcr.__test.installCustom(customServer({ command: "/bin/true" }), []),
  ];
  for (const call of calls) {
    assert.equal(
      captureExit(call, 1).stderr,
      "mcr: run mcr install-server as root\n",
    );
  }
});

test("privInstallServer rejects a literal secret in --env before any change", (t) => {
  asRoot(t);
  const home = homeDir(t);
  const { stdout, stderr } = captureExit(
    () =>
      mcr.__test.privInstallServer(privArgs("--env", `KEY=${literalSecret()}`)),
    1,
  );

  assert.equal(stdout, "");
  assert.equal(
    stderr,
    "mcr: --env KEY: the value looks like a literal secret; use '--env KEY' (bare) instead\n",
  );
  assert.deepEqual(fs.readdirSync(home), []);
});

test("privInstallServer rejects a reserved --env name", (t) => {
  asRoot(t);
  const cases = [
    ["PATH", "reserved --env name: PATH"],
    ["PATH=/tmp", "reserved --env name: PATH"],
    ["NODE_OPTIONS=--require=/tmp/x", "reserved --env name: NODE_OPTIONS"],
  ];
  for (const [value, message] of cases) {
    assert.equal(
      captureExit(() => mcr.__test.privInstallServer(privArgs("--env", value)), 1)
        .stderr,
      `mcr: ${message}\n`,
      value,
    );
  }
});

const INSTALL_SERVER_ARG_ERRORS = [
  ["invalid --env", privArgs("--env", "1BAD=value"), "invalid --env argument: 1BAD=value"],
  [
    "no source",
    addArgs({ source: [] }),
    "one of --npm, --local or --command is required",
  ],
  [
    "two sources",
    [...BASE_ARGS, "--local", "/tmp/demo"],
    "use only one of --npm, --local",
  ],
  ["empty source", addArgs({ source: ["--npm", ""] }), "--npm must not be empty"],
  ["empty description", addArgs({ description: "" }), "the description must not be empty"],
];

test("privInstallServer refuses an unusable argument line", (t) => {
  asRoot(t);
  for (const [name, argv, message] of INSTALL_SERVER_ARG_ERRORS) {
    assert.equal(
      captureExit(() => mcr.__test.privInstallServer(argv), 1).stderr,
      `mcr: ${message}\n`,
      name,
    );
  }
});

test("privInstallServer refuses an invalid server name with exit 1", (t) => {
  asRoot(t);
  assert.equal(
    captureExit(
      () =>
        mcr.__test.privInstallServer([
          "--name",
          "bad name",
          "--description",
          "demo server",
          "--npm",
          "demo-package",
        ]),
      1,
    ).stderr,
    "mcr: invalid server name: bad name\n",
  );
});

test("installCustom refuses a relative command path", (t) => {
  asRoot(t);
  assert.equal(
    captureExit(
      () => mcr.__test.installCustom(customServer({ command: "bin/demo" }), []),
      1,
    ).stderr,
    "mcr: --command must be an absolute path: bin/demo\n",
  );
});

test("stdioAddArgs escapes arguments that begin with a dash", () => {
  assert.deepEqual(
    mcr.__test.stdioAddArgs(
      customServer({ command: "/usr/bin/demo", args: ["--flag", "value"], envs: ["KEY=${KEY}"] }),
    ),
    [
      "add",
      "--description",
      "demo server",
      "-e",
      "KEY=${KEY}",
      "demo",
      "--",
      "/usr/bin/demo",
      "--flag",
      "value",
    ],
  );
  assert.deepEqual(
    mcr.__test.stdioAddArgs(customServer({ command: "/usr/bin/demo", args: ["value"] })),
    ["add", "--description", "demo server", "demo", "/usr/bin/demo", "value"],
  );
});

test("install-server stops with the helper problem, prefixed", (t) => {
  // The human side of the install entry: under a root runner the entry refuses before it ever
  // reads the helper, so pin the euid to a human uid for the duration of the case.
  t.mock.method(process, "geteuid", () => 501);
  // useEnv restores in registration order, so MCR_HELPER_PATH is registered once and the loop
  // moves the value: a second registration would leave the first, deleted path set afterwards.
  const helpers = [path.join(tempDir(t), "mcr"), executable(tempDir(t), "mcr")];
  useEnv(t, { MCR_HELPER_PATH: helpers[0] });
  for (const helper of helpers) {
    process.env.MCR_HELPER_PATH = helper;
    const expected = `mcr: ${mcr.__test.rootOwnershipProblem(helper)}\n`;
    assert.equal(captureExit(() => mcr.__test.installServer([]), 1).stderr, expected);
  }
});

test("a staged local spec keeps the extension npm needs", () => {
  assert.equal(mcr.__test.localSpecStageName("demo", "dir"), "demo-spec");
  assert.equal(
    mcr.__test.localSpecStageName("demo", "tarball"),
    "demo-spec.tgz",
  );
  assert.equal(mcr.__test.localSpecStageName("demo", "file"), "demo-spec");
  assert.equal(mcr.__test.localSpecStageName("demo", null), "demo-spec");
});

test("parseServiceIds reads both flag forms and keeps the rest at default", () => {
  assert.deepEqual(mcr.__test.parseServiceIds([]), {});
  assert.deepEqual(
    mcr.__test.parseServiceIds(["--service-uid", "450", "--service-gid=499"]),
    { uid: 450, gid: 499 },
  );
});

test("serviceIdsForAccount uses the defaults on a fresh account", () => {
  assert.deepEqual(mcr.__test.serviceIdsForAccount(null), {
    uid: 499,
    gid: 499,
  });
  assert.deepEqual(mcr.__test.serviceIdsForAccount(null, { uid: 470 }), {
    uid: 470,
    gid: 499,
  });
});

test("serviceIdsForAccount keeps the ids of an installed account", () => {
  const ids = { uid: 470, gid: 471 };
  assert.deepEqual(mcr.__test.serviceIdsForAccount(ids), ids);
  assert.deepEqual(mcr.__test.serviceIdsForAccount(ids, ids), ids);
});

test("serviceIdsForAccount refuses to change the ids of an installed account", () => {
  const { stderr } = captureExit(
    () =>
      mcr.__test.serviceIdsForAccount({ uid: 470, gid: 471 }, { uid: 480 }),
    2,
  );
  assert.match(
    stderr,
    /^mcr: --service-uid 480 does not match the existing routeruser \(uid 470\)/,
  );
  assert.ok(
    stderr.endsWith(`remove ${ROUTERUSER} and the group routeruser first\n`),
    stderr,
  );
});

test("bridgePlistDict carries the service ids it is given", () => {
  const dict = mcr.__test.bridgePlistDict({ uid: 470, gid: 471 });
  assert.equal(dict.EnvironmentVariables.MCR_SERVICE_UID, "470");
  assert.equal(dict.EnvironmentVariables.MCR_SERVICE_GID, "471");
});

test("rootOwnershipProblem reports a missing file", (t) => {
  const file = path.join(tempDir(t), "mcr");
  assert.equal(
    mcr.__test.rootOwnershipProblem(file),
    `${file} is missing; run: mcr install`,
  );
});

test("rootOwnershipProblem refuses a human-owned file", (t) => {
  const file = executable(tempDir(t), "mcr");
  assert.equal(
    mcr.__test.rootOwnershipProblem(file),
    `${file} is not root-owned and read-only for the group and others; run: mcr install`,
  );
});

test("rootOwnershipProblem refuses a human-owned directory", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "mcr");
  // A symlink to a root-owned file passes the file check, so the reported problem is the human-owned directory.
  fs.symlinkSync("/usr/bin/true", file);
  assert.equal(
    mcr.__test.rootOwnershipProblem(file),
    `${dir} is not root-owned and read-only for the group and others; run: mcr install`,
  );
});

test("commandProblem flags a group/other-writable command file", (t) => {
  const bin = path.join(tempDir(t), "bin");
  fs.mkdirSync(bin);
  const command = executable(bin, "tool", 0o757);
  assert.equal(
    mcr.__test.commandProblem(command),
    `${command} is group/other-writable`,
  );
});

test("commandProblem flags a writable parent directory", (t) => {
  const dir = tempDir(t);
  fs.chmodSync(dir, 0o777);
  const command = executable(dir, "tool");
  assert.equal(
    mcr.__test.commandProblem(command, { requireOwner: false }),
    `${dir} is group/other-writable`,
  );
});

const PRIVATE_CHAIN_CASES = [
  {
    name: "commandProblem accepts a private chain",
    options: { requireOwner: false },
    expected: null,
  },
  {
    name: "commandProblem requires the service user or root to own the command",
    options: {},
    expected: `command must be owned by routeruser or root (got uid ${process.getuid()})`,
  },
  {
    name: "commandProblem accepts a command owned by the configured service uid",
    options: { serviceUid: process.getuid() },
    expected: null,
  },
];

for (const c of PRIVATE_CHAIN_CASES) {
  test(c.name, (t) => {
    const dir = tempDir(t, "mcr-chain-");
    fs.chmodSync(dir, 0o755);
    const command = executable(dir, "tool");
    assert.equal(mcr.__test.commandProblem(command, c.options), c.expected);
  });
}

test("commandProblem exempts a sticky directory", (t) => {
  const base = tempDir(t, "mcr-chain-");
  const sticky = path.join(base, "sticky");
  fs.mkdirSync(sticky);
  fs.chmodSync(sticky, 0o1777);
  const bin = path.join(sticky, "bin");
  fs.mkdirSync(bin);
  fs.chmodSync(bin, 0o755);
  const command = executable(bin, "tool");
  assert.equal(
    mcr.__test.commandProblem(command, { requireOwner: false }),
    null,
  );
});

test("chainProblem reports a stat it could not perform as unverifiable", () => {
  assert.deepEqual(
    mcr.__test.chainProblem("/opt/app/tool", () => "unknown"),
    { kind: "unverifiable", path: "/opt/app/tool" },
  );
  assert.deepEqual(
    mcr.__test.chainProblem("/opt/app/tool", (file) =>
      file === "/opt/app/tool" ? { uid: 0, mode: 0o755 } : "unknown",
    ),
    { kind: "unverifiable", path: "/opt/app" },
  );
});

test("chainProblem walks the ancestors and checks the parent owner on demand", () => {
  const tool = "/opt/app/bin/tool";
  const user = process.getuid();
  const stats = {
    [tool]: { uid: 0, mode: 0o755 },
    "/opt/app/bin": { uid: user, mode: 0o755 },
    "/opt/app": { uid: 0, mode: 0o755 },
    "/opt": { uid: 0, mode: 0o755 },
    "/": { uid: 0, mode: 0o755 },
  };
  const statOf = (file) => stats[file] ?? null;

  assert.equal(mcr.__test.chainProblem(tool, statOf, { owners: [0] }), null);
  assert.deepEqual(
    mcr.__test.chainProblem(tool, statOf, { owners: [0], parentOwners: true }),
    { kind: "owner", path: "/opt/app/bin", uid: user },
  );
});


// --- the router install and its pin ---

test("installRouterAtVersion keeps the pin when the installed router differs", (t) => {
  homeDir(t);
  stubRouterInstall(t, "9.9.9");

  const { stderr } = captureExit(
    () =>
      mcr.__test.installRouterAtVersion("1.2.3", {
        announce: "router 1.2.3",
      }),
    1,
  );

  assert.equal(
    stderr,
    "mcr: installed router 9.9.9, expected 1.2.3; the pin was not changed\n",
  );
  assert.equal(fs.existsSync(mcr.__test.versionFile()), false);
});

test("installRouterAtVersion records the pin after the version check", (t) => {
  homeDir(t);
  stubRouterInstall(t, "1.2.3");

  const { stdout } = captureOutput(() =>
    mcr.__test.installRouterAtVersion("1.2.3", { announce: "router 1.2.3" }),
  );

  assert.match(stdout, /router 1\.2\.3/);
  const pin = mcr.__test.versionFile();
  assert.equal(fs.readFileSync(pin, "utf8"), "1.2.3\n");
  assert.equal(fs.statSync(pin).mode & 0o777, 0o600);
});

// The state where only the kernel could answer: a directory stands where the pin goes, so `rename`
// fails naming the staged temp file the operator never asked about. files.ts keeps its own sentence
// and names the pin. tests/files-pin.test.js holds the same no-bare-error contract for the writer.
test("installRouterAtVersion names the pin when a directory stands in its place", (t) => {
  homeDir(t);
  stubRouterInstall(t, "1.2.3");
  const pin = mcr.__test.versionFile();
  fs.mkdirSync(pin, { recursive: true });

  const { stderr } = captureExit(
    () => mcr.__test.installRouterAtVersion("1.2.3", { announce: "router 1.2.3" }),
    1,
  );

  assert.equal(stderr, `mcr: cannot write ${pin}: it is a directory\n`);
});

test("stageServiceNode copies the pinned tree and seals it", (t) => {
  const root = tempDir(t);
  const extracted = path.join(root, "node-v26");
  fs.mkdirSync(extracted);
  const sudo = stubSudo(t);

  mcr.__test.stageServiceNode(extracted);

  const calls = fs.readFileSync(sudo.log, "utf8").trim().split("\n");
  const tree = path.dirname(path.dirname(mcr.__test.serviceNodePath()));
  assert.ok(
    calls.includes(`cp -R ${extracted} ${tree}`),
    calls.join("\n"),
  );
  assert.equal(calls.filter((line) => line === `chown -R routeruser:routeruser ${tree}`).length, 1);
  assertSealed(calls, tree);
});

function stubInstallSudo(t) {
  return sudoCaseStub(t, ['  *" -e "*) printf "%s" "bin.js" ;;']);
}

test("a local package install seals its staging tree and its target tree", async (t) => {
  asRoot(t);
  const { log } = stubInstallSudo(t);
  const spec = tempDir(t);
  fs.writeFileSync(
    path.join(spec, "package.json"),
    JSON.stringify({ name: "@scope/demo", bin: "bin.js" }),
  );
  fs.writeFileSync(path.join(spec, "bin.js"), "");

  await mcr.__test.installNpm({
    name: "demo",
    description: "demo server",
    spec,
    entry: undefined,
    envs: [],
    kind: "local",
  });

  const calls = loggedCalls(log);
  assertSealed(calls, mcr.__test.serviceTmpDir());
  assertSealed(calls, path.join(mcr.__test.SERVERS_DIR, "demo"));
});

test("install --copy seals the server tree it staged", async (t) => {
  asRoot(t);
  const { log } = stubInstallSudo(t);
  const copy = path.join(tempDir(t), "server.js");
  fs.writeFileSync(copy, "");

  await mcr.__test.installCustom(customServer(), [copy]);

  assertSealed(loggedCalls(log), path.join(mcr.__test.SERVERS_DIR, "demo"));
});

// No --arg and no --copy: the parser gives neither flag a default, so the installers' own `?? []`
// is what keeps the router call alive; slice(7) skips "-u NAME env" and the four service variables.
test("privInstallServer installs a --command with no --arg and no --copy", async (t) => {
  asRoot(t);
  useEnv(t, { MCR_RUN_DIR: tempDir(t, "mcr-run-") });
  const { log } = stubInstallSudo(t);
  await mcr.__test.privInstallServer(addArgs({ description: "demo", source: ["--command", "/usr/bin/true", "--env", "TOKEN"] }));
  const added = loggedCalls(log).filter((line) => line.includes(`${mcr.__test.serviceRouterPath()} add`));
  assert.equal(added.length, 1, loggedCalls(log).join("\n"));
  assert.deepEqual(added[0].split(" ").slice(0, 3), ["-u", mcr.__test.RUSER, "env"], added[0]);
  assert.deepEqual(added[0].split(" ").slice(7), [mcr.__test.serviceRouterPath(), "add",
    "--description", "demo", "-e", "TOKEN=${TOKEN}", "demo", "/usr/bin/true"]);
  assert.ok(loggedCalls(log).every((line) => !line.includes("--arg") && !line.includes("--copy")), added[0]);
});

// --- the local package-spec reader ---

// A tarball whose member holds a `package.json` with exactly `pkg`: an object goes as JSON, a
// string verbatim, for the malformed ones.
function packTarball(t, member, pkg) {
  const root = tempDir(t);
  const staging = path.join(root, "staging");
  fs.mkdirSync(path.join(staging, member), { recursive: true });
  fs.writeFileSync(
    path.join(staging, member, "package.json"),
    typeof pkg === "string" ? pkg : JSON.stringify(pkg),
  );
  const archive = path.join(root, "demo.tgz");
  const packed = spawnSync("tar", ["-czf", archive, "-C", staging, member], {
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr);
  return { root, archive };
}

test("localSpecKind classifies a directory, a tarball, a plain file and a missing path", (t) => {
  const root = tempDir(t);
  const dir = path.join(root, "pkg");
  fs.mkdirSync(dir);
  const { archive } = packTarball(t, "package", {
    name: "demo",
    version: "1.0.0",
  });
  const file = path.join(root, "server.js");
  fs.writeFileSync(file, "");

  assert.equal(mcr.__test.localSpecKind(dir), "dir");
  assert.equal(mcr.__test.localSpecKind(archive), "tarball");
  assert.equal(mcr.__test.localSpecKind(file), "file");
  assert.equal(mcr.__test.localSpecKind(path.join(root, "missing")), null);
});

test("readLocalPackageName reads the name from a directory", (t) => {
  const root = tempDir(t);
  const spec = path.join(root, "pkg");
  fs.mkdirSync(spec);
  fs.writeFileSync(
    path.join(spec, "package.json"),
    JSON.stringify({ name: "@scope/demo", version: "1.0.0" }),
  );

  assert.equal(mcr.__test.readLocalPackageName(spec), "@scope/demo");
});

test("readLocalPackageName reports an unreadable package.json as a read error", (t) => {
  const root = tempDir(t);
  const spec = path.join(root, "pkg");
  fs.mkdirSync(spec);
  fs.mkdirSync(path.join(spec, "package.json"));

  assert.equal(
    captureExit(() => mcr.__test.readLocalPackageName(spec), 1).stderr,
    `mcr: cannot read ${path.join(spec, "package.json")}: ` +
      "EISDIR: illegal operation on a directory, read\n",
  );
});

test("readLocalPackageName reads the member from a tarball without extracting", (t) => {
  const { root, archive } = packTarball(t, "package", {
    name: "tarball-demo",
    version: "1.0.0",
  });
  const before = fs.readdirSync(root).sort();

  assert.equal(mcr.__test.readLocalPackageName(archive), "tarball-demo");
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

test("readLocalPackageName names the file that is not valid JSON", (t) => {
  const root = tempDir(t);
  const spec = path.join(root, "pkg");
  fs.mkdirSync(spec);
  const pkgJson = path.join(spec, "package.json");
  fs.writeFileSync(pkgJson, "{");

  assert.match(
    captureExit(() => mcr.__test.readLocalPackageName(spec), 1).stderr,
    new RegExp(`^mcr: invalid package\\.json at ${pkgJson}: `),
  );
});

test("readLocalPackageName names the archive that is not valid JSON", (t) => {
  const { archive } = packTarball(t, "package", "{");

  assert.match(
    captureExit(() => mcr.__test.readLocalPackageName(archive), 1).stderr,
    new RegExp(`^mcr: invalid package\\.json at ${archive}: `),
  );
});

test("readLocalPackageName reports a package.json without a name", (t) => {
  const root = tempDir(t);
  const spec = path.join(root, "pkg");
  fs.mkdirSync(spec);
  fs.writeFileSync(path.join(spec, "package.json"), '{"version":"1.0.0"}');

  assert.equal(
    captureExit(() => mcr.__test.readLocalPackageName(spec), 1).stderr,
    `mcr: the local spec has no package name: ${spec}\n`,
  );
});

test("readLocalPackageName fails on a tarball without that member", (t) => {
  const { root, archive } = packTarball(t, "other", {
    name: "not-the-root-member",
  });
  const before = fs.readdirSync(root).sort();

  assert.equal(
    captureExit(() => mcr.__test.readLocalPackageName(archive), 1).stderr,
    `mcr: no package.json in the local spec: ${archive}\n`,
  );
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});
