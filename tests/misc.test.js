"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  CLI,
  homeDir,
  humanConfigFile,
  literalSecret,
  mcr,
  offlineEnv,
  runCli,
  runPrompt,
  stubExecutable,
  stubSudo,
  tempDir,
  useEnv,
  useRefusingSudo,
  writeShellStub,
  writeStubLauncher,
} = require("./helpers");

test("runForeground builds the router environment", (t) => {
  // A stub that prints the environment `runForeground` gives it, one field per line.
  const { dir } = writeShellStub(t, "print-env", [
    'printf "%s|%s|%s|%s|%s|%s\\n" "$HOME" "$PATH" "$TMPDIR" "$LANG" "$MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS" "$MCR_PROBE"',
  ]);
  const result = runPrompt(
    `m.__test.runForeground(${JSON.stringify(path.join(dir, "print-env"))}, [], {
      ...m.__test.routerEnv("/tmp/mcr-home", "/opt/bin:/usr/bin"),
      MCR_PROBE: "yes",
    });`,
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `${[
      "/tmp/mcr-home",
      "/opt/bin:/usr/bin",
      process.env.TMPDIR || "/tmp",
      process.env.LANG || "en_US.UTF-8",
      "25000",
      "yes",
    ].join("|")}\n`,
  );
});

test("runAsRouteruser gives the service user a service-owned environment", (t) => {
  const { calls, PATH } = stubSudo(t);
  useEnv(t, {
    PATH,
    MCR_RUN_DIR: tempDir(t, "mcr-run-"),
    TMPDIR: "/var/folders/human/T",
    LANG: "ru_RU.UTF-8",
  });

  mcr.__test.runAsRouteruser(["/bin/true"], { check: false });

  const expected = [
    `-u ${mcr.__test.RUSER}`,
    "env",
    `HOME=${mcr.__test.RHOME}`,
    `PATH=${mcr.__test.routerSearchPath(mcr.__test.RHOME)}`,
    `TMPDIR=${mcr.__test.serviceTmpDir()}`,
    "LANG=en_US.UTF-8",
    "/bin/true",
  ].join(" ");
  assert.deepEqual(calls(), [expected]);
});

test("runForeground exits with the child status", () => {
  const failed = runPrompt(
    'm.__test.runForeground(process.execPath, ["-e", "process.exit(7)"], { HOME: "/tmp", PATH: "/bin" });',
  );
  assert.equal(failed.status, 7);
});

// The offline doctor fixture every doctor case here shares: `useRefusingSudo` keeps the CLI's sudo off
// the real /usr/bin/sudo, and `offlineEnv` points every mcr path at a temp tree with the broker plist
// absent. Returns the env to run the CLI with, so a case cannot reach this machine's stack.
//
// The guard the fixture installs is kept in `doctorSudo`: it is the AGENTS.md rule that the suite never
// calls /usr/bin/sudo, and the only way to see that it ran is the stub's log. A case that asserts on
// `doctorSudo.log` therefore goes red when the guard is dropped from the helper's body, instead of the
// suite quietly reaching for a real sudo.
let doctorSudo;
function offlineDoctorEnv(t, overrides = {}) {
  doctorSudo = useRefusingSudo(t);
  return offlineEnv(t, overrides);
}

// A stub log or stdout as the non-empty lines it holds; every reader of one here goes through this.
const lines = (text) => text.trim().split("\n").filter(Boolean);

// Every sudo the CLI spawned since the last `offlineDoctorEnv` call, one argv per line.
function doctorSudoCalls() {
  assert.ok(doctorSudo !== undefined, "the offline doctor fixture must install the refusing-sudo guard");
  return lines(fs.readFileSync(doctorSudo.log, "utf8"));
}

// The user-router row compares the installed launcher with the script the program generates: an
// executable stub - the incident's 17-byte 'exit 1' one, or one that names the CLI - is not it.
const LAUNCHER_CASES = [
  {
    name: "the incident's stub is not the launcher",
    text: "#!/bin/sh\nexit 1\n",
    status: "FAIL",
    fix: "fix: mcr install",
  },
  {
    name: "a stub that names the CLI is not the launcher either",
    text: "#!/bin/sh\n# $HOME/.local/bin/mcr\nexit 1\n",
    status: "FAIL",
    fix: "fix: mcr install",
  },
  {
    name: "the generated launcher passes",
    generated: true,
    status: "OK",
  },
];

for (const c of LAUNCHER_CASES) {
  test(`user router launcher row: ${c.name}`, (t) => {
    const home = homeDir(t);
    const launcher = mcr.__test.launcherUserRouter();
    if (c.generated) {
      mcr.__test.writeAtomic(
        launcher,
        mcr.__test.launcherScript("mcr-user-router"),
        0o755,
      );
    } else {
      writeStubLauncher(launcher, c.text);
    }

    const result = runCli(["doctor"], { env: offlineDoctorEnv(t, { HOME: home }) });

    assert.match(
      result.stdout,
      new RegExp(`^${c.status} +user router launcher points at mcr`, "m"),
      result.stdout,
    );
    if (c.fix !== undefined) {
      assert.match(
        result.stdout,
        new RegExp(
          `FAIL user router launcher points at mcr \\(.*\\)\\n {5}${c.fix}\\n`,
        ),
        result.stdout,
      );
    }
  });
}

test("a launcher stub may only be written inside the temp tree", () => {
  // The guard's own case: a path outside os.tmpdir() is refused before anything is written, which
  // is what keeps a forgetful test (or a throwaway copy with the real HOME) from replacing the
  // installed launcher.
  const outside = path.resolve(
    __dirname,
    "..",
    ".temp",
    "guard-outside",
    "mcr-user-router",
  );

  assert.throws(
    () => writeStubLauncher(outside, "#!/bin/sh\nexit 1\n"),
    new RegExp(
      `refusing to write a launcher outside the temp dir: ${outside.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    ),
  );
  assert.equal(fs.existsSync(outside), false);
});

// A launcher that never answers: both the user-router timeout and the deep probe's budget have to
// outrun it, so the two cases that measure a bound share one stub body.
const SLEEPING_LAUNCHER = "#!/bin/sh\nsleep 30\n";

test("userRouter reports a timeout instead of dying", (t) => {
  homeDir(t);
  writeStubLauncher(mcr.__test.launcherUserRouter(), SLEEPING_LAUNCHER);

  const started = Date.now();
  const result = mcr.__test.userRouter(["tools", "demo"], {
    capture: true,
    timeout: 1,
  });

  assert.equal(result.status, null, "a timed-out probe has no status");
  assert.equal(result.error.code, "ETIMEDOUT");
  assert.ok(Date.now() - started < 10_000, "the probe must bound the wait");
});

test("a staged release that is unusable throws instead of printing", (t) => {
  const dir = tempDir(t);
  // A plain Error, not an McrExit: the release probe prints its one "cannot check" line.
  const thrown = (fn) => {
    try {
      fn();
    } catch (err) {
      assert.ok(!(err instanceof mcr.McrExit), String(err));
      return err;
    }
    assert.fail("the unusable release was accepted");
  };
  assert.match(
    thrown(() => mcr.__test.readReleasePackage(dir)).message,
    /has no mcr at/,
  );

  const pkgDir = path.join(dir, "node_modules", "@fix-parrot", "mcr");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "mcr"), "");
  fs.writeFileSync(path.join(pkgDir, "package.json"), "{");
  assert.match(
    thrown(() => mcr.__test.readReleasePackage(dir)).message,
    /has no readable package\.json/,
  );
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    '{"version":"not-a-version"}',
  );
  assert.match(
    thrown(() => mcr.__test.readReleasePackage(dir)).message,
    /unexpected tarball version/,
  );
});

test("upgrade stops when npm is absent", (t) => {
  const emptyPath = tempDir(t, "mcr-empty-path-");
  const result = runCli(["upgrade"], { env: { PATH: emptyPath } });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm is not in PATH/);
});

// The `mcr upgrade --router-only` fixture: a HOME of its own, an npm stub reporting `latest`, and a
// sudo stub that leaves `sudoRan` and its call log behind, so a test can assert whether sudo was
// reached and what it answered. With `service` the bridge plist exists, so the upgrade takes the service path.
function routerUpgradeEnv(t, latest, { service = false } = {}) {
  const home = tempDir(t);
  const sudoRan = path.join(home, "sudo-ran");
  const npm = writeShellStub(t, "npm", [`echo ${latest}`]);
  const sudo = writeShellStub(t, "sudo", [
    `touch ${JSON.stringify(sudoRan)}`,
    'case "$*" in',
    `  *" --version") echo ${latest} ;;`,
    "esac",
    "exit 0",
  ]);
  const overrides = {
    HOME: home,
    PATH: `${sudo.dir}:${npm.dir}:${process.env.PATH}`,
  };
  if (service) {
    const plist = path.join(home, "dev.mcr.bridge.plist");
    fs.writeFileSync(plist, "");
    overrides.MCR_BRIDGE_PLIST = plist;
  }
  return {
    env: offlineEnv(t, overrides),
    pin: mcr.__test.versionFile(home),
    sudoRan,
    sudoLog: sudo.log,
  };
}

// The `mcr upgrade --router-only` case table: what the npm stub reports (`latest`, default 5.0.0),
// a recorded pin when the fixture writes one, and the line the plan must print. `check` runs
// --check, so nothing installs and the prompt is never reached; `plan: false` is the "nothing to
// do" verdict (the pin keeps its recorded version); `answer` is the prompt's input; `sock` = live admin socket, not a plist.
const ROUTER_ONLY_CASES = [
  {
    name: "upgrade --router-only records the pin with no service installed",
    service: false,
    sudo: false,
    sentence: /mcp-compress-router: not installed \(latest 5\.0\.0\)/,
  },
  {
    name: "upgrade --router-only records the pin through the service router install",
    service: true,
    sudo: true,
    sentence:
      /mcp-compress-router: no pin recorded, default 4\.0\.2 \(latest 5\.0\.0\)/,
  },
  { name: "upgrade reads a live admin socket as an installed stack",
    latest: "5.0.0", sock: true, sudo: true,
    sentence: /mcp-compress-router: no pin recorded, default 4\.0\.2 \(latest 5\.0\.0\)/ },
  { name: "upgrade --check names a router that is not installed", latest: "4.0.2", check: true,
    sentence: /mcp-compress-router: not installed \(latest 4\.0\.2\)/, absent: [/pin/, /up to date/] },
  { name: "upgrade --check says the pin is missing when only the pin is", latest: "4.0.2",
    service: true, check: true,
    sentence: /mcp-compress-router: no pin recorded, default 4\.0\.2 \(latest 4\.0\.2\)/, absent: [/not installed/] },
  { name: "upgrade --check keeps the installed wording when the pin is recorded", latest: "4.0.2",
    pin: "4.0.2", check: true, sentence: /^mcp-compress-router: 4\.0\.2 \(up to date\)$/m, absent: [/not installed/] },
  // A pin ahead of npm gets the "is newer" sentence; an equal tuple - prerelease or leading zeros - moves.
  { name: "upgrade --router-only leaves a pin newer than npm latest alone", latest: "4.0.2",
    pin: "5.0.0", plan: false, sentence: /^mcp-compress-router: 5\.0\.0 is newer than npm latest 4\.0\.2; nothing to do$/m },
  { name: "upgrade --router-only leaves a release pin newer than the prerelease on npm alone",
    latest: "4.0.3-beta.2", pin: "4.0.3", plan: false,
    sentence: /^mcp-compress-router: 4\.0\.3 is newer than npm latest 4\.0\.3-beta\.2; nothing to do$/m },
  { name: "upgrade --router-only plans the move between two prereleases of one version tuple",
    latest: "4.0.3-beta.2", pin: "4.0.3-beta.1",
    sentence: [/^mcp-compress-router: 4\.0\.3-beta\.1 -> 4\.0\.3-beta\.2$/m,
      /^release notes: \S+compare\/v4\.0\.3-beta\.1\.\.\.v4\.0\.3-beta\.2$/m] },
  { name: "upgrade --router-only plans the move from a prerelease pin to the release on npm",
    latest: "4.0.3", pin: "4.0.3-beta.1",
    sentence: [/^mcp-compress-router: 4\.0\.3-beta\.1 -> 4\.0\.3$/m,
      /^release notes: \S+compare\/v4\.0\.3-beta\.1\.\.\.v4\.0\.3$/m] },
  { name: "upgrade --router-only plans the move to a leading-zero spelling of the default",
    latest: "4.00.2", sentence: [/^mcp-compress-router: not installed \(latest 4\.00\.2\)$/m,
      /^release notes: \S+compare\/v4\.0\.2\.\.\.v4\.00\.2$/m], absent: [/is newer than npm latest/, / -> /] },
  { name: "upgrade --router-only declines the prerelease move and leaves the recorded pin alone",
    latest: "4.0.3-beta.2", pin: "4.0.3-beta.1", answer: "n",
    sentence: /^mcp-compress-router: 4\.0\.3-beta\.1 -> 4\.0\.3-beta\.2$/m },
  { name: "upgrade --router-only stops when npm is behind the default and no pin is recorded",
    latest: "4.0.1", plan: false, sentence: /^mcp-compress-router: not installed \(latest 4\.0\.1\)$/m,
    absent: [/release notes/, /is newer than npm latest/] },
];

for (const c of ROUTER_ONLY_CASES) {
  test(c.name, (t) => {
    const latest = c.latest ?? "5.0.0";
    const { env, pin, sudoRan, sudoLog } = routerUpgradeEnv(t, latest, { service: c.service });
    if (c.pin !== undefined) {
      fs.mkdirSync(path.dirname(pin), { recursive: true });
      fs.writeFileSync(pin, `${c.pin}\n`);
    }
    if (c.sock) fs.writeFileSync(path.join(env.MCR_RUN_DIR, "admin.sock"), "");

    const args = ["upgrade", ...(c.check ? ["--check"] : []), "--router-only"];
    const result = runCli(args, { env, input: `${c.answer ?? "y"}\n` });

    assert.equal(result.status, c.answer === "n" ? 1 : 0, result.stderr);
    assert.equal(result.stderr, "", result.stderr);
    // The plan names the state (nothing installed, or only the pin missing), then writes the pin.
    for (const re of [c.sentence].flat()) assert.match(result.stdout, re, result.stdout);
    for (const re of c.absent ?? []) assert.doesNotMatch(result.stdout, re, result.stdout);
    const nothingToDo = c.plan === false;
    const writes = !nothingToDo && c.check !== true && c.answer !== "n";
    const servicePath = writes && (c.service === true || c.sock === true);
    const asked = result.stdout.includes(`Upgrade the router to ${latest}? (y/n) [n]: `);
    assert.equal(asked, !nothingToDo && c.check !== true, result.stdout);
    const installed = result.stdout.includes(`installing mcp-compress-router@${latest} into the service home`);
    assert.equal(installed, servicePath, result.stdout);
    const refreshed = result.stdout.includes("installed CLI, helper and service copy refreshed");
    assert.equal(refreshed, servicePath, result.stdout);
    for (const line of ["pinned version recorded in ", "user router reads the pin at runtime", "Restart OpenChamber"])
      assert.equal(result.stdout.includes(line), writes, result.stdout);
    const recorded = writes ? latest : c.pin;
    assert.equal(fs.existsSync(pin), recorded !== undefined, result.stdout);
    if (recorded !== undefined) assert.equal(fs.readFileSync(pin, "utf8"), `${recorded}\n`);
    if (writes) {
      const modes = [pin, path.dirname(pin)].map((f) => (fs.statSync(f).mode & 0o777).toString(8));
      assert.equal(modes.join(":"), "600:700", result.stdout);
    }
    if (!nothingToDo) assert.doesNotMatch(result.stdout, /is newer than npm latest/, result.stdout);
    if (nothingToDo) assert.doesNotMatch(result.stdout, / -> /, result.stdout);
    assert.equal(fs.existsSync(sudoRan), c.sudo ?? false, result.stdout);
    if (servicePath) {
      // The "refreshed" sentence is a promise: the human copy is what proves the refresh ran at all.
      assert.deepEqual(fs.readFileSync(mcr.__test.installedCli(env.HOME)), fs.readFileSync(CLI));
      if (c.service !== true) return; // the service half needs the bridge plist the row writes
      useEnv(t, { MCR_SERVICE_HOME: env.MCR_SERVICE_HOME }); // name the service paths as the child resolves them
      const cli = fs.realpathSync(CLI);
      assert.deepEqual(lines(fs.readFileSync(sudoLog, "utf8")).slice(-3), [
        `install -m 755 -o ${mcr.__test.RUSER} -g ${mcr.__test.RGROUP} ${cli} ${mcr.__test.serviceMcrPath()}`,
        `ln -sfn mcr ${mcr.__test.serviceAdminPath()}`,
        `ln -sfn mcr ${mcr.__test.serviceRouterPath()}`,
      ]);
    }
  });
}

test("plistProgramArgsMatch accepts only the pinned arguments", () => {
  const pinned = mcr.__test.bridgePlistDict().ProgramArguments;

  assert.equal(mcr.__test.plistProgramArgsMatch({ ProgramArguments: [...pinned] }), true);
  assert.equal(
    mcr.__test.plistProgramArgsMatch({
      ProgramArguments: ["/usr/local/bin/node", ...pinned.slice(1)],
    }),
    false,
  );
  assert.equal(mcr.__test.plistProgramArgsMatch({ ProgramArguments: pinned.slice(0, 2) }), false);
});

test("doctor reports failures and exits non-zero on an empty machine", (t) => {
  const result = runCli(["doctor"], { env: offlineDoctorEnv(t) });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /FAIL/);
  assert.match(result.stdout, /problem\(s\) found/);
  assert.doesNotMatch(result.stdout, /user router config is valid JSON/);
  assert.doesNotMatch(result.stdout, /router version file is valid/);
  const launcherLines = lines(result.stdout).filter((line) => /^(?:OK|FAIL|SKIP) .*user router launcher/.test(line));
  assert.equal(launcherLines.length, 1);
  // The sudo guard is pinned here rather than trusted from the helper's body: the stub is the only
  // thing between an offline doctor and this machine's /usr/bin/sudo, and every call it answers is
  // the non-interactive form a read-only command owes.
  const sudoCalls = doctorSudoCalls();
  assert.ok(sudoCalls.length > 0, "the offline doctor must probe sudo through the guard's stub");
  assert.deepEqual(sudoCalls.filter((line) => !line.startsWith("-n ")), []);
});

test("the router version probe runs the pinned Node exactly once", (t) => {
  const log = path.join(tempDir(t), "sudo-version.log");
  stubExecutable(
    t,
    "sudo",
    [
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      'case "$*" in',
      '  *--version*) printf "%s" "4.0.2" ;;',
      "esac",
      "exit 0",
    ],
    { env: true },
  );

  const probe = mcr.__test.routerVersionProbe();

  assert.equal(probe.status, "ok");
  assert.equal(probe.result.stdout, "4.0.2");
  const calls = lines(fs.readFileSync(log, "utf8"));
  const node = mcr.__test.serviceNodePath();
  // RouterVersionArgs already names the Node; a probe that prepends it again runs `node <node>`.
  assert.equal(calls.join("\n").split(node).length - 1, 1, calls.join("\n"));
  assert.ok(
    calls.every((call) => call.trimEnd().endsWith(`${mcr.__test.ROUTER_ENTRY} --version`)),
    calls.join("\n"),
  );
});

// The fake doctor-report run the probe and broker rows are asserted through: rows collected in
// order, summary a no-op. `extra` adds what a check reads on the run itself, such as `broker`.
function fakeRun(extra) {
  const rows = [];
  const run = {
    report: { problems: 0, check: (row) => rows.push(row), summary: () => {} },
    ...extra,
  };
  return { run, rows };
}

test("the version row reads as a match, a mismatch or a bare failure", () => {
  const { run, rows } = fakeRun();
  const answered = (stdout) => ({
    status: "ok",
    result: {
      stdout,
      status: 0,
      stderr: "",
      error: undefined,
      pid: 1,
      signal: null,
      output: [],
    },
  });
  const options = {
    subject: "secure router version",
    expected: "4.0.2",
    fix: "mcr upgrade",
  };

  mcr.__test.reportVersionProbe(run, answered("4.0.2\n"), options);
  mcr.__test.reportVersionProbe(run, answered("9.9.9\n"), options);
  mcr.__test.reportVersionProbe(
    run,
    { status: "failed", result: { stdout: "", stderr: "boom" } },
    options,
  );

  assert.deepEqual(
    rows.map((row) => [row.label, row.status]),
    [
      ["secure router version matches 4.0.2 (4.0.2)", "ok"],
      // A mismatch still names both versions, so it is not the bare "check" form below.
      ["secure router version matches 4.0.2 (9.9.9)", "fail"],
      // A probe that could not answer is distinguishable from a mismatch.
      ["secure router version check", "fail"],
    ],
  );
});

test("read-only commands only ever spawn a non-interactive sudo", (t) => {
  // The rule: a command a human runs to read state must never block on a password prompt, so every
  // sudo it spawns carries -n. Interactive sudo belongs to the install paths, which ask on purpose.
  const { log } = useRefusingSudo(t);

  const results = [
    ["status"],
    ["list"],
    ["config", "--user"],
    ["doctor"],
    ["doctor", "--deep"],
  ].map((args) => runCli(args, { env: offlineEnv(t) }));

  const calls = lines(fs.readFileSync(log, "utf8"));
  assert.ok(calls.length > 0, "the doctor probes sudo at all");
  assert.deepEqual(calls.filter((line) => !line.startsWith("-n ")), []);
  // The prompt classifier turns the refusal into a skip, not a failure of the read-only command.
  assert.match(results.at(-2).stdout, /SKIP .*cannot verify without sudo/);
});

test("a deep probe that throws is a failed row, not a stopped run", async () => {
  const { run, rows } = fakeRun();

  await mcr.__test.reportProbes(run, [
    {
      subject: "server",
      names: ["throwing", "ok"],
      probe: async (name) => {
        if (name === "throwing") throw new Error("boom");
        return true;
      },
    },
  ]);

  assert.deepEqual(
    rows.map((row) => [row.label, row.status]),
    [
      ['server "throwing" answers (tools)', "fail"],
      ['server "ok" answers (tools)', "ok"],
    ],
  );
});

test("the deep probe's budget is 60 seconds and the probe applies it", (t) => {
  assert.equal(mcr.__test.DEEP_PROBE_TIMEOUT_SECONDS, 60);

  // The probe applies its budget: a hanging launcher is given one second, not sixty.
  homeDir(t);
  writeStubLauncher(mcr.__test.launcherUserRouter(), "#!/bin/sh\nsleep 30\n");
  const started = Date.now();
  assert.equal(mcr.__test.probeUserServer("demo", 1), false);
  assert.ok(Date.now() - started < 10_000, "the probe must bound the wait");
});

test("doctor does not read the client configuration", (t) => {
  const result = runCli(["doctor"], { env: offlineDoctorEnv(t) });

  assert.doesNotMatch(result.stdout, /opencode/);
  assert.doesNotMatch(result.stdout, /auth\.json/);
});

test("doctor reports an unreadable human config instead of crashing", (t) => {
  const env = offlineDoctorEnv(t);
  fs.mkdirSync(humanConfigFile(env.HOME), { recursive: true });
  const result = runCli(["doctor"], { env });

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /human mcp\.json is valid JSON/);
  assert.doesNotMatch(result.stderr, /EISDIR/);
});

test("doctor attributes a literal secret to its own config surface", (t) => {
  const env = offlineDoctorEnv(t);
  const human = humanConfigFile(env.HOME);
  fs.mkdirSync(path.dirname(human), { recursive: true });
  fs.writeFileSync(
    human,
    JSON.stringify({
      mcpServers: {
        leak: { command: "node", args: ["server.js"], env: { A: literalSecret() } },
      },
    }),
  );

  const result = runCli(["doctor"], { env });

  // The descriptor the check selects by name; a positional pairing would land on another surface.
  assert.match(result.stdout, /FAIL human mcp\.json has no literal secrets \(1 servers\)/);
  assert.match(result.stdout, /fix: move leak to the secure router/);
  assert.doesNotMatch(result.stdout, /user router config has no literal secrets/);
});

test("stdioVerdict words a missing command and an ownership verdict apart", () => {
  const cases = [
    {
      name: "a non-absolute command is missing, whatever the walk says",
      target: { absolute: false, executable: false, problem: null },
      label: /command is missing or not service-owned$/,
      status: "fail",
      file: "tool",
    },
    {
      name: "an absent command is missing",
      target: {
        absolute: true,
        executable: false,
        problem: { kind: "missing", path: "/nonexistent/tool" },
      },
      label: /command is missing or not service-owned$/,
      status: "fail",
      file: "/nonexistent/tool",
    },
    {
      name: "a writable parent keeps the ownership sentence and names the directory",
      target: {
        absolute: true,
        executable: true,
        problem: { kind: "writable", path: "/tmp/bin" },
      },
      label: /command is service-owned and not group\/other-writable$/,
      status: "fail",
      file: "/tmp/bin",
    },
    {
      name: "a resolved chain passes",
      target: { absolute: true, executable: true, problem: null },
      label: /command is service-owned and not group\/other-writable$/,
      status: "ok",
      file: "/bin/sh",
    },
  ];
  for (const c of cases) {
    const verdict = mcr.__test.stdioVerdict(
      "demo",
      c.file,
      c.target,
    );
    assert.match(verdict.label, c.label, c.name);
    assert.equal(verdict.status, c.status, c.name);
    assert.equal(verdict.file, c.file, c.name);
  }
});

// A run directory whose admin.sock exists but refuses: the transport fails with a real error, so
// the client-side hint path runs (a missing socket is probed quietly instead). The offline doctor
// fixture is the one every doctor case here shares, so this path keeps the sudo guard too.
function deadSocketEnv(t) {
  const env = offlineDoctorEnv(t);
  fs.writeFileSync(path.join(env.MCR_RUN_DIR, "admin.sock"), "");
  return env;
}

test("a client command tells the operator to run the doctor", (t) => {
  const result = runCli(["list"], { env: deadSocketEnv(t) });

  assert.match(result.stderr, /the bridge is not reachable .*run: mcr doctor/);
});

test("the doctor does not tell the operator to run the doctor", (t) => {
  const result = runCli(["doctor"], { env: deadSocketEnv(t) });

  assert.match(result.stdout, /FAIL bridge reachable/);
  // The warning still names the failing socket; the hint would point at the running command.
  assert.match(result.stderr, /the bridge is not reachable \(/);
  assert.doesNotMatch(result.stderr, /run: mcr doctor/);
  // The dead-socket fixture keeps the sudo guard the offline doctor cases share: every privileged
  // spawn this path makes is the non-interactive form.
  assert.deepEqual(doctorSudoCalls().filter((line) => !line.startsWith("-n ")), []);
});

// checkBroker with the report injected: the rows for a broker status built by hand, so the plist
// state and the port state are controlled independently of this machine's broker.
function brokerRows(broker) {
  const { run, rows } = fakeRun({ broker });
  mcr.__test.checkBroker(run);
  return rows;
}

// The broker a case describes, in one place: the doctor's fix rows and the plist a fixture writes
// both read it, so a row that names a secret and a plist that carries it cannot drift apart.
const BROKER_SETTINGS = {
  upstream: "https://api.example.com",
  secret: "OPENAI_API_KEY",
  provider: "openai",
};
const BROKER_LABEL = mcr.__test.BROKER_LABEL;

// What a plist with exactly one of the four broker keys leaves out, as the doctor words it.
const SINGLE_SETTING_MISSING = {
  MCR_BROKER_PORT: "missing MCR_BROKER_UPSTREAM, MCR_BROKER_SECRET, MCR_SECRETS",
  MCR_BROKER_UPSTREAM: "missing MCR_BROKER_PORT, MCR_BROKER_SECRET, MCR_SECRETS",
  MCR_BROKER_SECRET: "missing MCR_BROKER_PORT, MCR_BROKER_UPSTREAM, MCR_SECRETS",
  MCR_BROKER_PROVIDER: "missing MCR_BROKER_PORT, MCR_BROKER_UPSTREAM, MCR_BROKER_SECRET, MCR_SECRETS",
};

// A hint may only name a command that can leave the state: a restart reloads the same plist, so a
// plist-state row must ask for the install, and only the port rows may ask for a restart or a secret.
const BROKER_FIX_CASES = [
  {
    name: "a broker without a key asks for the secret",
    broker: {
      plistState: "ok",
      settings: BROKER_SETTINGS,
      missingSettings: [],
      state: "no-key",
    },
    label: /provider broker reachable/,
    // The hint must name the very secret the settings above carry, so the expectation is derived.
    fix: new RegExp(`^mcr secret ${BROKER_SETTINGS.secret}$`),
  },
  {
    name: "a broker without settings marks the secret step as a placeholder",
    broker: {
      plistState: "no-settings",
      settings: null,
      missingSettings: ["MCR_BROKER_UPSTREAM", "MCR_BROKER_SECRET"],
      state: "no-key",
    },
    label: /provider broker reachable/,
    fix: /^mcr secret <NAME>$/,
  },
  {
    name: "a broker that does not answer asks for a restart",
    broker: {
      plistState: "ok",
      settings: BROKER_SETTINGS,
      missingSettings: [],
      state: "down",
    },
    label: /provider broker reachable/,
    fix: /^mcr broker restart$/,
  },
];

for (const c of BROKER_FIX_CASES) {
  test(c.name, () => {
    const rows = brokerRows({
      installed: true,
      ...c.broker,
    });
    const row = rows.find(
      (candidate) => c.label.test(candidate.label) && candidate.status === "fail",
    );
    assert.ok(row !== undefined, JSON.stringify(rows));
    assert.match(row.fix ?? "", c.fix);
  });
}

test("the broker rows tell an unparsed plist from a plist without settings", () => {
  const base = { installed: true, state: "ok" };

  const unparsed = brokerRows({
    ...base,
    settings: null,
    missingSettings: [],
    plistState: "unparsed",
  });
  assert.deepEqual(
    unparsed.map((row) => [row.label, row.status, row.fix]),
    [
      [
        "provider broker plist is unreadable",
        "fail",
        "mcr broker install --upstream URL --secret-name NAME --provider ID",
      ],
      // A working broker is still reported as reachable: its plist is not its port.
      ["provider broker reachable (http://127.0.0.1:8787)", "ok", "mcr broker restart"],
    ],
  );

  const noSettings = brokerRows({
    ...base,
    settings: null,
    missingSettings: ["MCR_BROKER_UPSTREAM", "MCR_BROKER_SECRET"],
    plistState: "no-settings",
  });
  assert.deepEqual(
    noSettings.map((row) => [row.label, row.status, row.fix]),
    [
      [
        "provider broker plist has no broker settings (missing MCR_BROKER_UPSTREAM, MCR_BROKER_SECRET)",
        "fail",
        "mcr broker install --upstream URL --secret-name NAME --provider ID",
      ],
      ["provider broker reachable (http://127.0.0.1:8787)", "ok", "mcr broker restart"],
    ],
  );

  const complete = brokerRows({
    ...base,
    settings: BROKER_SETTINGS,
    missingSettings: [],
    plistState: "ok",
  });
  assert.deepEqual(
    complete.map((row) => [row.label, row.status]),
    [["provider broker reachable (http://127.0.0.1:8787)", "ok"]],
  );

  const absent = brokerRows({ installed: false });
  assert.deepEqual(
    absent.map((row) => [row.status, row.label.startsWith("provider broker is not installed")]),
    [["skip", true]],
  );
});

// The account listing the row reads: one `dscl` call, answered by `others`. The current account is
// listed too, so the check has its own id to skip.
function dsclAccountsStub(t, me, others = []) {
  const lines = ["root 0", "routeruser 499", `me ${me}`, ...others];
  return stubExecutable(
    t,
    "dscl",
    [
      'case "$*" in',
      '  *"-list /Users UniqueID"*)',
      `    ${lines.map((line) => `echo "${line}";`).join(" ")} exit 0 ;;`,
      "esac",
      "exit 1",
    ],
    { env: true },
  );
}

test("the local account row names another account that can use the broker", (t) => {
  const me = process.getuid();
  const other = me + 1000;
  dsclAccountsStub(t, me, [`other ${other}`]);
  const { run, rows } = fakeRun({ broker: { installed: true } });
  mcr.__test.checkLocalAccounts(run);
  assert.deepEqual(
    rows.map((row) => [row.label, row.status, row.fix]),
    [
      [
        `another local account can use the broker: other (${other})`,
        "fail",
        "mcr broker uninstall, or give the provider key a spend limit",
      ],
    ],
  );
});

test("the local account row needs a broker and a second account", (t) => {
  dsclAccountsStub(t, process.getuid(), []);
  const absent = fakeRun({ broker: { installed: false } });
  mcr.__test.checkLocalAccounts(absent.run);
  assert.deepEqual(absent.rows, []);

  const only = fakeRun({ broker: { installed: true } });
  mcr.__test.checkLocalAccounts(only.run);
  assert.deepEqual(
    only.rows.map((row) => [row.label, row.status]),
    [["only the current account can use the broker", "ok"]],
  );
});

// The shapes of a broker plist the doctor must tell apart, as data: an unreadable file, a readable
// file with none of the broker keys, one key of the four, and a plist that carries them all. The
// fixture writes the file and the driver reads the rows back, so another shape is a row here.
// `BROKER_SETTINGS` is what the readable plist is built from, so the settings a case describes and
// the plist that carries them cannot drift apart.
const BROKER_PLIST_CASES = [
  {
    name: "doctor names a broker plist it cannot read",
    plist: "",
    rows: [
      /FAIL provider broker plist is unreadable \(.*missing-broker\.plist\)/,
      // The port's row stays: a broker can answer while its plist is unusable.
      /(?:OK|FAIL) +provider broker reachable/,
    ],
    absent: [/provider broker plist has no broker settings/],
  },
  {
    name: "doctor says a readable plist carries no broker settings",
    plist: mcr.__test.plistXml({ Label: BROKER_LABEL }),
    rows: [
      /FAIL provider broker plist has no broker settings \(.*missing-broker\.plist\)/,
      // Whatever the machine's broker answers, the row is the state row and no plist row appears.
      /(?:OK|FAIL) +provider broker reachable/,
    ],
    absent: [/provider broker plist is unreadable/],
  },
  {
    name: "doctor reports the broker's state when its plist is readable",
    plist: mcr.__test.plistXml({
      Label: BROKER_LABEL,
      EnvironmentVariables: {
        MCR_BROKER_UPSTREAM: BROKER_SETTINGS.upstream,
        MCR_BROKER_SECRET: BROKER_SETTINGS.secret,
        MCR_BROKER_PROVIDER: BROKER_SETTINGS.provider,
      },
    }),
    rows: [/(?:OK|FAIL) +provider broker reachable/],
    absent: [/provider broker plist is unreadable/, /provider broker plist has no broker settings/],
  },
  // Each of the four plist keys alone: the row names the required keys that are absent, whichever one
  // the writer left in.
  ...Object.entries(SINGLE_SETTING_MISSING).map(([present, missing]) => ({
    name: `the no-settings row names what ${present} leaves out`,
    plist: mcr.__test.plistXml({
      Label: BROKER_LABEL,
      EnvironmentVariables: { [present]: "x" },
    }),
    rows: [
      new RegExp(
        `FAIL provider broker plist has no broker settings \\(${missing}\\) \\(.*missing-broker\\.plist\\)`,
      ),
    ],
  })),
];

for (const c of BROKER_PLIST_CASES) {
  test(c.name, (t) => {
    const env = offlineDoctorEnv(t);
    fs.writeFileSync(env.MCR_BROKER_PLIST, c.plist);

    const result = runCli(["doctor"], { env });

    for (const row of c.rows) assert.match(result.stdout, row, c.name);
    for (const line of c.absent ?? []) assert.doesNotMatch(result.stdout, line, c.name);
  });
}

test("doctor names the service home when it is missing", (t) => {
  const env = offlineDoctorEnv(t, {
    MCR_SERVICE_HOME: path.join(tempDir(t), "missing-service-home"),
  });

  const result = runCli(["doctor"], { env });

  assert.match(result.stdout, /FAIL service home is 0700 \(/);
  assert.doesNotMatch(result.stdout, /FAIL exists/);
});

test("doctor checks the service home and the service secret files", (t) => {
  // sudo answers the `stat -f` probe as a missing file (exit 1, no password wording) and refuses every other call.
  stubExecutable(t, "sudo", [
    'case "$*" in *"stat -f"*) echo "stat: No such file or directory" >&2; exit 1 ;; esac',
    'echo "sudo: a password is required" >&2; exit 1',
  ], { env: true });
  const env = offlineEnv(t);
  const result = runCli(["doctor"], { env });

  // The temp service home is 0700, so that check passes; the sudo stub reports both files missing.
  assert.match(result.stdout, /OK   service home is 0700/);
  assert.match(result.stdout, /(?:FAIL|SKIP) .*secrets\.env/);
  assert.match(result.stdout, /(?:FAIL|SKIP) .*router-mcp\.json/);
  // The rows the sudo check names for its absent branch, in the order it emits them: the label word,
  // the exact " (path)" suffix and the fix line under each, never the reporter's default "exists".
  const row = (file) => `FAIL service file is ${mcr.__test.RUSER}-owned with mode 0600 (${file})\n     fix: mcr install`;
  assert.ok(result.stdout.includes(`\n${row(env.MCR_SECRETS_ENV)}\n${row(env.MCR_ROUTER_CONFIG)}\n`), result.stdout);
});

test("menu prints the status header and returns on piped stdin", (t) => {
  const result = runCli([], { env: offlineEnv(t) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], `mcr ${mcr.MCR_VERSION}`);
  assert.ok(
    !result.stdout.includes("What do you want to do?"),
    "the menu body must not print on piped stdin",
  );
});

test("readLineSync drops a CRLF line ending", () => {
  for (const [input, expected] of [
    ["value\r\n", "value"],
    ["value\n", "value"],
    ["value\r", "value"],
  ]) {
    const result = runPrompt(
      'process.stdout.write(m.__test.readLineSync() ?? "null")',
      input,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected, JSON.stringify(input));
  }
});
