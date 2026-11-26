"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  expectMcrDie,
  mcr,
  occurrences,
  offlineEnv,
  runBridgeChild,
  runCli,
  runCliAsync,
  stubBridge,
  stubSudo,
  tempDir,
  useEnv,
} = require("./helpers");
const { UPSTREAM_CASES, upstreamMessage } = require("./support");

// What the process inherited for the broker plist key before any test here ran, so the last row can
// prove that no test of this file kept it.
const BROKER_PLIST_BEFORE = process.env.MCR_BROKER_PLIST;

// The origin every row configures: no row contacts it, so the flags and the plist share one spelling.
const BROKER_UPSTREAM = "https://api.example.com";
const brokerPlistSettings = (secret, provider) => ({ upstream: BROKER_UPSTREAM, secret, provider });
const BROKER_INSTALL_ARGS = [
  "broker",
  "install",
  "--upstream",
  BROKER_UPSTREAM,
  "--secret-name",
  "ACME_KEY",
  "--provider",
  "acme",
];

test("brokerSettings requires all three values", () => {
  const expected =
    "broker install needs --upstream URL --secret-name NAME --provider ID";
  for (const flags of [
    { secretName: "OPENAI_API_KEY", provider: "openai" },
    { upstream: "https://api.example.com", provider: "openai" },
    { upstream: "https://api.example.com", secretName: "OPENAI_API_KEY" },
    { upstream: "", secretName: "OPENAI_API_KEY", provider: "openai" },
    { upstream: "https://api.example.com", secretName: "", provider: "openai" },
    {
      upstream: "https://api.example.com",
      secretName: "OPENAI_API_KEY",
      provider: "",
    },
  ]) {
    expectMcrDie(() => mcr.__test.brokerSettings(flags), expected);
  }
});

test("brokerSettings validates the upstream origin", () => {
  for (const testCase of UPSTREAM_CASES) {
    const { url, accepted } = testCase;
    const settings = () =>
      mcr.__test.brokerSettings({
        upstream: url,
        secretName: "OPENAI_API_KEY",
        provider: "openai",
      });
    if (!accepted) {
      expectMcrDie(settings, upstreamMessage(testCase));
      continue;
    }
    assert.deepEqual(settings(), {
      upstream: url.replace(/\/+$/, ""),
      secret: "OPENAI_API_KEY",
      provider: "openai",
    });
  }
});

test("brokerSettings validates the secret name and provider id", () => {
  const upstream = "https://api.example.com";
  const invalid = [
    ["1BAD", "openai", "invalid --secret-name: '1BAD'"],
    ["BAD-NAME", "openai", "invalid --secret-name: 'BAD-NAME'"],
    ["HOME", "openai", "reserved --secret-name: 'HOME'"],
    // The prefix rule lives in secrets.ts; the flag must inherit it, not keep a copy.
    ["LD_PRELOAD", "openai", "reserved --secret-name: 'LD_PRELOAD'"],
    ["npm_config_registry", "openai", "reserved --secret-name: 'npm_config_registry'"],
    ["OPENAI_API_KEY", "bad/provider", "invalid --provider id: 'bad/provider'"],
  ];
  for (const [secretName, provider, message] of invalid) {
    expectMcrDie(
      () => mcr.__test.brokerSettings({ upstream, secretName, provider }),
      message,
    );
  }

  assert.deepEqual(
    mcr.__test.brokerSettings({
      upstream,
      secretName: "OPENAI_API_KEY",
      provider: "openai",
    }),
    { upstream, secret: "OPENAI_API_KEY", provider: "openai" },
  );
});

test("brokerPlistDict carries the provider, the secret and the upstream", () => {
  const dict = mcr.__test.brokerPlistDict(
    brokerPlistSettings("OPENAI_API_KEY", "openai"),
  );

  // Every field launchd reads: the job, its program paths from the artifact, the environment the
  // broker cannot start without, and the account it runs under - without UserName launchd runs the
  // broker as root. The dictionary is spelled from what the job needs, not by calling the builder.
  assert.deepEqual(dict, {
    Label: "dev.mcr.broker",
    ProgramArguments: [mcr.__test.serviceNodePath(), mcr.__test.serviceBrokerPath()],
    EnvironmentVariables: {
      MCR_BROKER_PORT: String(mcr.__test.BROKER_PORT), MCR_BROKER_UPSTREAM: BROKER_UPSTREAM,
      MCR_BROKER_SECRET: "OPENAI_API_KEY", MCR_BROKER_PROVIDER: "openai",
      MCR_SECRETS: mcr.__test.secretsEnv(), HOME: mcr.__test.RHOME,
    },
    RunAtLoad: true, KeepAlive: true,
    StandardOutPath: mcr.__test.BROKER_LOG, StandardErrorPath: mcr.__test.BROKER_LOG,
    UserName: mcr.__test.RUSER, GroupName: mcr.__test.RGROUP, ThrottleInterval: 5,
  });
});

test("brokerConfig reads the settings from the broker plist", (t) => {
  const settings = brokerPlistSettings("OPENAI_API_KEY", "openai");
  writeBrokerPlist(t, settings);
  assert.deepEqual(mcr.__test.brokerConfig(), settings);

  // A plist without the upstream is unreadable as settings: nothing can be said about the origin.
  writeBrokerPlist(t, { secret: settings.secret, provider: settings.provider });
  assert.equal(mcr.__test.brokerConfig(), null);
  writeBrokerPlist(t, { upstream: settings.upstream, provider: settings.provider });
  assert.equal(mcr.__test.brokerConfig(), null);
});

test("a provider-less plist still names the real secret to the hints", async (t) => {
  // The provider id is metadata the broker ignores. A plist that lacks it must still give the
  // doctor and the restart hint the secret name, or the fix line would say `mcr secret NAME`.
  writeProviderlessPlist(t);

  const status = await mcr.__test.brokerStatus();

  assert.equal(status.installed, true);
  assert.equal(status.settings.provider, "");
  assert.equal(status.settings.secret, "OPENAI_API_KEY");
  // What the doctor's fix line and the restart hint are built from.
  assert.equal(
    mcr.__test.secretHint(status.settings.secret),
    "run: mcr secret OPENAI_API_KEY",
  );
  assert.equal(
    mcr.__test.brokerHint("no-key", status.settings.secret),
    "run: mcr secret OPENAI_API_KEY",
  );
});

test("brokerConfig keeps the settings when the provider id is absent", (t) => {
  // The provider is metadata the broker ignores, so its absence must not cost the secret name.
  writeProviderlessPlist(t);

  assert.deepEqual(mcr.__test.brokerConfig(), {
    upstream: "https://api.example.com",
    secret: "OPENAI_API_KEY",
    provider: "",
  });
});

// The broker usage block, told from the top-level one and from any other command's by its first
// line and by the install row only the broker's own block carries.
const BROKER_USAGE_LINE =
  /^usage: mcr broker <install\|status\|restart\|uninstall> \[options\]\n/;
const BROKER_INSTALL_ROW =
  /^ {2}install\s+--upstream URL --secret-name NAME --provider ID$/m;

test("broker with no action prints its usage block to stderr and exits 2", (t) => {
  const result = runCli(["broker"], { env: offlineEnv(t) });

  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, BROKER_USAGE_LINE, result.stderr);
  assert.match(result.stderr, BROKER_INSTALL_ROW, result.stderr);
  // The refusal is the whole answer: the block is not shared with stdout.
  assert.doesNotMatch(result.stdout, /usage:/, result.stdout);
  assert.equal(result.stdout, "");
});

test("broker --help prints its usage block on stdout and exits 0", (t) => {
  const result = runCli(["broker", "--help"], { env: offlineEnv(t) });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, BROKER_USAGE_LINE, result.stdout);
  assert.match(result.stdout, BROKER_INSTALL_ROW, result.stdout);
  // Help is an answer, not a refusal: the block does not travel on stderr as well.
  assert.doesNotMatch(result.stderr, /usage:/, result.stderr);
});

test("broker status answers on stdout without a usage block", (t) => {
  const result = runCli(["broker", "status"], { env: offlineEnv(t) });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "broker: not installed\n");
  // The exit-2 refusal belongs to the missing action alone; a verb that answers never falls into it.
  assert.equal(result.stderr, "");
});

// What `awaitBrokerHealthy` prints before it polls: the phrase, and the line as `info` writes it.
const BROKER_WAIT_LINE = "waiting for the broker";
const BROKER_WAIT_PRINTED = `   ${BROKER_WAIT_LINE}\n`;

// The health reply the CLI child answers for itself: `brokerHealth` reaches the fixed broker origin,
// so the wait runs with `fetch` stubbed inside the child, the way a bridge case answers the stub
// socket. Each probe marks stdout with the URL it was asked for, which is what tells a line printed
// before the probe from one printed after its answer came back.
const HEALTH_PROBE_MARK = "[health-probe]";
const HEALTH_REPLY =
  'JSON.stringify({ ok: true, upstream: "https://api.example.com", requests: 1 })';
// The URL the probe must ask for and the line that reports its answer, from the artifact, so a
// rename on either side fails here by name. Spelled with `+`: the reachability scan reads a test
// file with its template delimiters gone, so two `${...}` in a row read as one identifier.
const BROKER_HEALTH_URL = mcr.__test.BROKER_URL + mcr.__test.BROKER_HEALTH_PATH;
const BROKER_RESTARTED_LINE = `broker restarted (${mcr.__test.BROKER_URL})`;

// What `src/broker.ts`'s `awaitBrokerHealthy` asks for: 30 probes a second apart. The budget is a
// literal there and has no seam to give, so the cases that never turn healthy pin it as a literal.
const BROKER_HEALTH_ATTEMPTS = 30;
const BROKER_KICKSTART_CALL = "launchctl kickstart -k system/dev.mcr.broker";
// The two hint sentences, spelled out: the fix line `secretHint` tells for a named secret, and the
// placeholder `brokerHint` falls back to when the plist names none.
const BROKER_SECRET_HINT = "run: mcr secret OPENAI_API_KEY";
const BROKER_PLACEHOLDER_HINT = "run: mcr secret <NAME>";
const BROKER_KEY_UNAVAILABLE = "the broker is running, but the key is unavailable";

// The `broker restart` cases: one child, one health answer, and the sentence the verb owes that
// answer. Long timers are shrunk there: the poll above would otherwise spend half a minute waiting
// for an answer that is already written.
const BROKER_RESTART_CASES = [
  {
    name: "broker restart prints the wait line once, on stdout, before the health answer",
    secret: "ACME_KEY",
    reply: HEALTH_REPLY,
    status: 200,
    exit: 0,
    probes: 1,
    out: [`${HEALTH_PROBE_MARK} ${BROKER_HEALTH_URL}`, `${BROKER_RESTARTED_LINE}\n`],
    // Told once, on the stream `info` writes to: a second printing, or the line moved to stderr, is red.
    once: [BROKER_WAIT_PRINTED, BROKER_WAIT_LINE],
    stderrAbsent: [BROKER_WAIT_LINE],
    order: [BROKER_WAIT_LINE, HEALTH_PROBE_MARK, BROKER_RESTARTED_LINE],
  },
  {
    name: "broker restart names the plist's secret in the no-key hint",
    secret: "OPENAI_API_KEY",
    reply: "{}",
    status: 503,
    exit: 0,
    probes: BROKER_HEALTH_ATTEMPTS,
    out: [`${BROKER_RESTARTED_LINE}\n`],
    err: [
      `mcr: ${BROKER_KEY_UNAVAILABLE} (${BROKER_KEY_UNAVAILABLE}); ${BROKER_SECRET_HINT}\n`,
    ],
    // The name comes from the plist: an invented one, or the placeholder, is red here.
    absent: [BROKER_PLACEHOLDER_HINT, "<NAME>"],
  },
  {
    name: "broker restart falls back to the placeholder when the plist names no secret",
    secret: undefined,
    reply: "{}",
    status: 503,
    exit: 0,
    probes: BROKER_HEALTH_ATTEMPTS,
    out: [`${BROKER_RESTARTED_LINE}\n`],
    err: [`mcr: ${BROKER_KEY_UNAVAILABLE} (${BROKER_KEY_UNAVAILABLE}); ${BROKER_PLACEHOLDER_HINT}\n`],
    absent: [BROKER_SECRET_HINT],
  },
  {
    name: "broker restart tells the operator which log to inspect when the broker is down",
    secret: "OPENAI_API_KEY",
    refuse: true,
    reply: "{}",
    status: 200,
    exit: 1,
    probes: BROKER_HEALTH_ATTEMPTS,
    err: [
      `mcr: the broker did not come up (connection refused (test stub)); ` +
        `inspect ${mcr.__test.BROKER_LOG}\n`,
    ],
    // A down broker has no key to set: the secret line belongs to the no-key state alone.
    absent: [BROKER_SECRET_HINT, BROKER_RESTARTED_LINE],
  },
];

for (const c of BROKER_RESTART_CASES) {
  test(c.name, async (t) => {
    writeBrokerPlist(t, brokerPlistSettings(c.secret, "acme"));
    const sudo = stubSudo(t);
    // offlineEnv points MCR_BROKER_PLIST at a file that does not exist, so the case would test the
    // wrong plist without the delete below: it is what keeps this run reading the fixture
    // writeBrokerPlist just wrote. useEnv restores a key a test pinned more than once correctly now,
    // so this delete is about the value the body sees, not about the value the test ends with.
    const env = offlineEnv(t);
    delete env.MCR_BROKER_PLIST;
    useEnv(t, env);

    const result = await runBridgeChild(
      t,
      [
        "const realSetTimeout = globalThis.setTimeout;",
        "globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms > 50 ? 0 : ms, ...rest);",
        "globalThis.fetch = async (url) => {",
        `  process.stdout.write(${JSON.stringify(`${HEALTH_PROBE_MARK} `)} + url + "\\n");`,
        `  if (${c.refuse === true}) throw new Error("connection refused (test stub)");`,
        `  return new Response(${c.reply}, { status: ${c.status}, headers: { "content-type": "application/json" } });`,
        "};",
        "await m.__test.BROKER_VERBS.restart.run({});",
      ].join("\n"),
    );

    // The verb that waits is the restart: the daemon was kicked, and nothing else was asked of sudo.
    const where = `${result.stdout}\n--- stderr ---\n${result.stderr}`;
    assert.equal(result.status, c.exit, where);
    assert.equal(occurrences(result.stdout, HEALTH_PROBE_MARK), c.probes, where);
    for (const line of c.out ?? []) assert.ok(result.stdout.includes(line), where);
    for (const line of c.err ?? []) assert.ok(result.stderr.includes(line), where);
    for (const line of c.absent ?? []) {
      assert.ok(!result.stdout.includes(line) && !result.stderr.includes(line), where);
    }
    for (const line of c.once ?? []) {
      assert.equal(occurrences(result.stdout, line), 1, where);
    }
    for (const line of c.stderrAbsent ?? []) {
      assert.equal(occurrences(result.stderr, line), 0, where);
    }
    if (c.order) {
      const at = c.order.map((needle) => result.stdout.indexOf(needle));
      assert.ok(at.every((index) => index >= 0), where);
      assert.deepEqual(at, [...at].sort((left, right) => left - right), where);
    }
    assert.deepEqual(sudo.calls(), ["-v", BROKER_KICKSTART_CALL], where);
  });
}

// A broker plist the reader can parse: `settings` become its environment.
function writeBrokerPlist(t, settings) {
  const plist = path.join(tempDir(t), "dev.mcr.broker.plist");
  useEnv(t, { MCR_BROKER_PLIST: plist });
  const environment = Object.fromEntries(
    Object.entries({
      MCR_BROKER_UPSTREAM: settings.upstream,
      MCR_BROKER_SECRET: settings.secret,
      MCR_BROKER_PROVIDER: settings.provider,
    }).filter(([, value]) => value !== undefined),
  );
  fs.writeFileSync(
    plist,
    mcr.__test.plistXml({
      Label: "dev.mcr.broker",
      EnvironmentVariables: environment,
    }),
  );
  return plist;
}

const writeProviderlessPlist = (t) => writeBrokerPlist(t, brokerPlistSettings("OPENAI_API_KEY"));

const CLIENT_CONFIG_TEXT = '{"mcp": {"servers": {}}}\n';
const CLIENT_AUTH_TEXT = '{"acme": {"type": "api", "key": "real-key"}}\n';

// A client config and credential store with known content: a command that reads, writes or deletes them shows as a change.
function clientFiles(home) {
  const config = path.join(home, ".config", "opencode", "opencode.json");
  const auth = path.join(home, ".local", "share", "opencode", "auth.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.writeFileSync(config, CLIENT_CONFIG_TEXT);
  fs.writeFileSync(auth, CLIENT_AUTH_TEXT);
  return { config, auth };
}

function assertClientFilesKept(client) {
  assert.equal(fs.readFileSync(client.config, "utf8"), CLIENT_CONFIG_TEXT);
  assert.equal(fs.readFileSync(client.auth, "utf8"), CLIENT_AUTH_TEXT);
}

// `broker uninstall` on a plist it must clean up after itself. One scaffold: the fixture writes the
// plist, the driver runs the verb and reads back what the command printed and what it asked of sudo.
// The provider-id rows are the placeholder half of the same command: a blank id must fall back to
// `<provider>`, never to an empty `remove the "" baseURL`.
const UNINSTALL_CASES = [
  {
    name: "broker uninstall prints the return steps without touching the client",
    provider: "acme",
    printed: [
      /remove the "acme" baseURL/,
      /opencode auth login acme --method key/,
      /opencode auth list/,
      // The printed path is the one the docs and the skill print.
      /~\/\.config\/opencode\/opencode\.json\(c\)/,
    ],
    absent: [/auth\.json/],
    clientKept: true,
    sudoCalls: (plist) => [
      "-v",
      "launchctl bootout system/dev.mcr.broker",
      `rm -f ${plist}`,
    ],
  },
  ...[
    { name: "broker uninstall names the account placeholder without a provider id", provider: undefined },
    { name: "broker uninstall treats a blank provider id as unknown", provider: "" },
    { name: "broker uninstall treats a whitespace provider id as unknown", provider: "   " },
  ].map(({ name, provider }) => ({
    name,
    provider,
    printed: [/remove the "<provider>" baseURL/],
    absent: [/remove the " *" baseURL/],
  })),
];

for (const c of UNINSTALL_CASES) {
  test(c.name, (t) => {
    const plist = writeBrokerPlist(t, brokerPlistSettings("ACME_KEY", c.provider));
    const sudo = stubSudo(t);
    const env = offlineEnv(t, { MCR_BROKER_PLIST: plist, PATH: sudo.PATH });
    const client = c.clientKept ? clientFiles(env.HOME) : undefined;

    const result = runCli(["broker", "uninstall"], { env });

    assert.equal(result.status, 0, result.stderr);
    for (const pattern of c.printed) assert.match(result.stdout, pattern, c.name);
    for (const pattern of c.absent ?? []) {
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, pattern, c.name);
    }
    if (c.clientKept) assertClientFilesKept(client);
    if (c.sudoCalls) assert.deepEqual(sudo.calls(), c.sudoCalls(plist), c.name);
  });
}

// The two stops `broker install` owes before it touches launchd or the client, told apart by what
// the admin socket answers the stored-secret question with: an empty store, or a failed command.
const BROKER_INSTALL_STOPS = [
  {
    name: "broker install stops on a missing secret without the client config",
    reply: `\n${mcr.__test.formatExitTrailer(0)}`,
    stderr: /secret ACME_KEY is not in /,
  },
  {
    // An unanswered store is not an empty one, so the hint must be the whole answer.
    name: "broker install stops with the bridge hint when the admin cannot answer secrets",
    reply: mcr.__test.formatExitTrailer(1),
    stderrExact: `mcr: ${mcr.__test.BRIDGE_UNREACHABLE_HINT}\n`,
  },
];

for (const c of BROKER_INSTALL_STOPS) {
  test(c.name, async (t) => {
    const sudo = stubSudo(t);
    const bridge = await stubBridge(t, c.reply);
    const env = offlineEnv(t, { PATH: sudo.PATH, ...bridge.env });

    const result = await runCliAsync(t, BROKER_INSTALL_ARGS, { env });

    assert.equal(result.status, 1);
    if (c.stderrExact !== undefined) {
      // The stop is the whole answer: every byte of both streams, not a line among others.
      assert.equal(result.stderr, c.stderrExact, result.stderr);
      assert.equal(result.stdout, "", result.stderr);
    } else {
      assert.match(result.stderr, c.stderr);
    }
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /opencode\.json|auth\.json/,
    );
    for (const dir of [".config/opencode", ".local/share/opencode"]) {
      assert.equal(fs.existsSync(path.join(env.HOME, dir)), false);
    }

    // Nothing was installed before the stop: no plist, and no privileged call that copies a file,
    // removes one, or touches the client domain.
    assert.equal(fs.existsSync(env.MCR_BROKER_PLIST), false);
    const calls = sudo.calls().join("\n");
    assert.doesNotMatch(calls, /\b(install|tee|mkdir|rm)\b|opencode|auth\.json/);
  });
}

// The refusal a privileged verb prints at the root guard: the sentence `requireHumanFor` tells in
// src/process.ts, which `die` writes as one `mcr:` line on stderr. Pinned whole, so a guard that is
// dropped, moved behind a later check, or reworded is red here by name.
function humanRefusal(action) {
  return `mcr: run mcr ${action} as the human user (it uses sudo internally)\n`;
}

// `asRoot` from tests/install.test.js, told to a CLI child: the verb reaches `sudo` from the child,
// so euid must read 0 there, and `t.mock.method` lives in the parent. `lines` run after the mock,
// the way the restart case above appends its fetch stub.
function runVerbAsRoot(t, lines) {
  return runBridgeChild(t, ["process.geteuid = () => 0;", ...lines].join("\n"));
}

// The three checks every privileged verb owes the guard, in the order that tells them apart: the
// exit code, then the untouched sudo log (the ordering proof, so a verb that got past the guard is
// named for the privileged call it made), then the sentence itself.
function assertRefusedByTheGuard(result, action, when, sudo) {
  const label = `mcr ${action} ${when} as root`;
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.deepEqual(sudo.calls(), [], `${label}: sudo ran before the guard`);
  assert.equal(result.stderr, humanRefusal(action), `${label}: ${result.stderr}`);
}

test("broker verbs refuse to run as root; broker status is not one of them", async (t) => {
  // What the children inherit is pinned, not assumed. `runBridgeChild` gives the child no env of its
  // own (`spawnNode` in tests/support.js gets no `env`, so the child inherits this process's), so a
  // verb reads `MCR_BROKER_PLIST` from here. `brokerConfig reads the settings from the broker plist`
  // above registers that key three times through `t.after`, which node:test runs in registration
  // order, so it hands the next test a stale path: this test starts with one today, and it is absent
  // only because that temp dir is already gone. Should the leak ever name a file that exists, the
  // three no-plist rows below would answer from the installed branch, not the guard's. This is the
  // one place it can be seen: the offline tree below points the key at its own path for every row.
  assert.equal(
    fs.existsSync(process.env.MCR_BROKER_PLIST ?? ""),
    false,
    `inherited MCR_BROKER_PLIST: ${process.env.MCR_BROKER_PLIST}`,
  );

  const sudo = stubSudo(t);
  // Nothing installed and no bridge reachable: every row below answers from the guard or from its
  // own offline refusal. The sudo stub is first on PATH for the children as well.
  const env = offlineEnv(t, { PATH: sudo.PATH });
  useEnv(t, env);

  // The three verbs AGENTS.md calls the human's, each with the flags it takes. `--secret-name` is a
  // NAME and the upstream is never contacted, so no secret value crosses the child's script.
  const install = await runVerbAsRoot(t, [
    "await m.__test.BROKER_VERBS.install.run({",
    '  upstream: "https://api.example.com",',
    '  secretName: "ACME_KEY",',
    '  provider: "acme",',
    "});",
  ]);
  assertRefusedByTheGuard(install, "broker install", "offline", sudo);

  const uninstall = await runVerbAsRoot(t, [
    "await m.__test.BROKER_VERBS.uninstall.run({});",
  ]);
  assertRefusedByTheGuard(uninstall, "broker uninstall", "with no broker plist", sudo);

  const restart = await runVerbAsRoot(t, [
    "await m.__test.BROKER_VERBS.restart.run({});",
  ]);
  // The installed check is the other refusal `broker restart` can print and it comes after the
  // guard: with no plist the human sentence must be the whole answer, never that one.
  assert.doesNotMatch(
    restart.stderr,
    /the broker is not installed/,
    `mcr broker restart with no broker plist as root: ${restart.stderr}`,
  );
  assertRefusedByTheGuard(restart, "broker restart", "with no broker plist", sudo);

  // The read-only verb is the contrast: at euid 0 it still runs and answers, so the guard has not
  // crept onto it. The line is the one the offline status cases above expect.
  const status = await runVerbAsRoot(t, [
    "await m.__test.BROKER_VERBS.status.run({});",
  ]);
  assert.doesNotMatch(
    status.stderr,
    /as the human user/,
    `mcr broker status as root: ${status.stderr}`,
  );
  assert.equal(status.status, 0, `mcr broker status as root: ${status.stderr}`);
  assert.equal(status.stdout, "broker: not installed\n", status.stderr);
  assert.equal(status.stderr, "");

  // The guard ahead of the privileged work it guards, told where an absent guard would show: with
  // the broker installed the verb would reach `sudo -v` and the kickstart, so the empty log there
  // is the ordering proof and not an early stop. `writeBrokerPlist` is the only row that registers
  // MCR_BROKER_PLIST, and it is the last one, so every row above really runs with no plist. The
  // health fetch is stubbed the way the restart case above stubs it, so a regression that gets past
  // the guard answers at once instead of polling for 30 seconds.
  writeBrokerPlist(t, brokerPlistSettings("ACME_KEY", "acme"));
  const configured = await runVerbAsRoot(t, [
    `globalThis.fetch = async () => new Response(${HEALTH_REPLY}, { status: 200 });`,
    "await m.__test.BROKER_VERBS.restart.run({});",
  ]);
  assertRefusedByTheGuard(configured, "broker restart", "with the broker installed", sudo);
});

// The witness for the row F-tests-broker-cli-1, kept as a test so the leak cannot come back
// quietly: `brokerConfig reads the settings from the broker plist` above calls `writeBrokerPlist`
// three times in one test, and node:test runs after-hooks in registration order, so one hook per
// registration restores the key to what the last of them saw and every row after it inherits a
// fixture path. `useEnv` owns the rule now: a key's value is saved at its first pin and a single
// hook per test returns it. The key is deliberately not pinned again here: registering one key
// twice in one test is the bug this row is about, not a way to test it.
test("MCR_BROKER_PLIST is back to the value the file started with", () => {
  assert.equal(
    process.env.MCR_BROKER_PLIST,
    BROKER_PLIST_BEFORE,
    `MCR_BROKER_PLIST leaked: ${process.env.MCR_BROKER_PLIST}`,
  );
});

