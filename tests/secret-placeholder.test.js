"use strict";

// The one spelling of a secret name the tool was never given: `<NAME>`, which no reader can mistake
// for a secret literally called NAME. The docs were aligned to it (d1e47cd, 424a993); these cases
// align the product to them and keep the six sentences that name no secret from drifting back.
// tests/docs-consistency.test.js owns the pages and the argument shapes on them; this file owns
// src/, where the sentences are printed.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureOutput,
  captureExit,
  literalSecret,
  mcr,
  offlineEnv,
  runCli,
  stubExecutable,
  useEnv,
  withoutComments,
} = require("./helpers");

const SRC = path.join(__dirname, "..", "src");

// The sentence and the file that prints it. Each row is the source line a rename must not miss;
// the cases below reach the same text through the CLI or the function, so a row cannot be satisfied
// by an edit that nothing prints.
const SENTENCES = [
  ["add.ts", "is a secret already stored with 'mcr secret <NAME>'"],
  ["commands.ts", "1. add secrets: mcr secret <NAME>"],
  ["config.ts", "run 'mcr secret <NAME>' and pass"],
  ["install-files.ts", "add keys with: mcr secret <NAME>"],
  ["install-migrate.ts", "move each value to secrets.env with 'mcr secret <NAME>'"],
  ["install.ts", "in the service home (fill it later with: mcr secret <NAME>)"],
];

function sourceOf(file) {
  return withoutComments(fs.readFileSync(path.join(SRC, file), "utf8"));
}

test("every sentence that names no secret prints the aligned placeholder", () => {
  for (const [file, sentence] of SENTENCES) {
    assert.ok(sourceOf(file).includes(sentence), `${file} no longer prints '${sentence}':`);
  }
});

// The stale form, the same pattern tests/docs-consistency.test.js runs against the pages, now
// against the tree that prints it. `mcr secret <NAME>` cannot match, and neither can the argument
// vocabulary, which never says `mcr secret`.
const STALE_SECRET = /\bmcr\s+secret\s+NAME\b/g;

test("no source file prints the stale 'mcr secret NAME' placeholder", () => {
  const hits = [];
  for (const file of fs.readdirSync(SRC)) {
    if (!file.endsWith(".ts")) continue;
    sourceOf(file)
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(STALE_SECRET)) {
          hits.push(`${file}:${index + 1}: ${match[0]}`);
        }
      });
  }
  assert.deepEqual(hits, [], "sentences that name no secret the way the tool no longer does:");
});

// The argument vocabulary the alignment must not swallow: a bare `--env NAME` takes a stored
// secret, a `${NAME}` header value is a reference, and both are what the human types. The rows that
// pin them are the ones this batch rewrote the sentence around.
test("mcr add --help keeps the aligned sentence and the argument shapes it sits beside", (t) => {
  const result = runCli(["add", "--help"], { env: offlineEnv(t) });

  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes("is a secret already stored with 'mcr secret <NAME>'"),
    result.stdout,
  );
  assert.ok(result.stdout.includes("A bare --env NAME\n"), result.stdout);
  assert.ok(
    result.stdout.includes('--header "Authorization: Bearer ${NAME}"'),
    result.stdout,
  );
});

test("normalizeHeaderFlags refuses a literal secret with the aligned placeholder", () => {
  assert.deepEqual(mcr.__test.normalizeHeaderFlags(["Authorization: Bearer basic"]), [
    "Authorization: Bearer basic",
  ]);

  const stderr = captureExit(
    () => mcr.__test.normalizeHeaderFlags([`Authorization: Bearer ${literalSecret()}`]),
    2,
  ).stderr;
  assert.equal(
    stderr,
    "mcr: --header Authorization: a literal secret must not travel in argv; " +
      "run 'mcr secret <NAME>' and pass --header \"Authorization: ${NAME}\"\n",
  );
});

// The migration's own warning: the kept server is an HTTP entry, so it stays in the secure router
// and is named. The stub answers the secure config's `-f` probe as absent, because a config that is
// already there is kept and the migration never runs, and lets every other privileged call pass so
// installSecureConfig reaches the warning.
test("adoptRouterConfig names the placeholder when the migrated config leaks a secret", (t) => {
  useEnv(t, offlineEnv(t));
  const probe = mcr.__test.routerConfigPath();
  stubExecutable(
    t,
    "sudo",
    [
      `if [ "$*" = ${JSON.stringify(`/bin/test -f ${probe}`)} ]; then exit 1; fi`,
      "exit 0",
    ],
    { env: true },
  );
  const config = {
    mcpServers: {
      leaky: {
        type: "http",
        url: "https://example.test/mcp",
        headers: { Authorization: `Bearer ${literalSecret()}` },
      },
    },
  };

  const { stderr } = captureOutput(() => mcr.__test.adoptRouterConfig(config));

  assert.ok(stderr.includes("the migrated config holds literal secrets: leaky"), stderr);
  assert.ok(
    stderr.includes(
      "move each value to secrets.env with 'mcr secret <NAME>', then re-add the server with 'mcr add'",
    ),
    stderr,
  );
});

// The install plan, printed above the confirmation, which a piped stdin stops before any write.
test("mcr install prints the secrets.env step with the aligned placeholder", (t) => {
  const result = runCli(["install"], { env: offlineEnv(t), input: "" });

  assert.equal(result.stderr, "mcr: no input: run this command in a terminal\n", result.stderr);
  assert.ok(
    result.stdout.includes(
      "create an empty secrets.env in the service home (fill it later with: mcr secret <NAME>)",
    ),
    result.stdout,
  );
});

// The seventh sentence, the one that already agreed: the broker hint falls back to the same
// placeholder when the plist names no secret. It is here because the six above are only consistent
// with it, and a rename moves all of them at once.
test("brokerHint names the same placeholder for a secret no one set", () => {
  assert.equal(mcr.__test.brokerHint("no-key", undefined), "run: mcr secret <NAME>");
  assert.equal(
    mcr.__test.secretHint("TOKENGUARD_API_KEY"),
    "run: mcr secret TOKENGUARD_API_KEY",
  );
});
