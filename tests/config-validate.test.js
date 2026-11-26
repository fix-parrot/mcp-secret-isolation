"use strict";

// The config layer's pure helpers: name validation, JSON scanning and version parsing.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  captureExit,
  mcr,
  tempDir,
  useEnv,
} = require("./helpers");

test("reservedSecret flags environment names", () => {
  assert.equal(mcr.__test.reservedSecret("NODE_OPTIONS"), true);
  assert.equal(mcr.__test.reservedSecret("npm_config_cache"), true);
  assert.equal(mcr.__test.reservedSecret("HTTPS_PROXY"), true);
  assert.equal(mcr.__test.reservedSecret("MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS"), true);
  assert.equal(mcr.__test.reservedSecret("TOKENGUARD_API_KEY"), false);
});

test("serviceDirs lists the install directories and the path overrides", (t) => {
  const home = tempDir(t);
  useEnv(t, {
    MCR_SECRETS_ENV: path.join(home, "secrets.env"),
    MCR_ROUTER_CONFIG: path.join(home, "router", "mcp.json"),
  });
  const service = path.join(home, "svc");
  assert.deepEqual(mcr.__test.serviceDirs(service), [
    service,
    path.join(service, "opt"),
    path.join(service, "bin"),
    path.join(service, "tmp"),
    home,
    path.join(home, "router"),
    path.join(service, "Library", "Logs"),
  ]);
});

test("entryValues lists env, header, argument and URL strings", () => {
  const entry = {
    env: { A: "${A}" },
    headers: { Authorization: "Bearer ${TOKEN}" },
    args: ["--key=${KEY}"],
    url: "https://example.test/mcp?token=${T}",
  };
  const values = mcr.__test.entryValues(entry);
  assert.equal(values.length, 4);
  assert.ok(values.includes("--key=${KEY}"));
  assert.ok(values.includes("https://example.test/mcp?token=${T}"));
  assert.deepEqual(mcr.__test.entryValues("not-an-object"), []);
});

test("envRefs and bareEnvRefs share one reference rule", () => {
  const text = "${A} ${B:-fallback} ${C";
  assert.deepEqual(mcr.__test.envRefs(text), ["A", "B", "C"]);
  assert.deepEqual(mcr.__test.bareEnvRefs(text), ["A"]);
  assert.equal(mcr.__test.hasEnvRef("${C"), true);
  assert.equal(mcr.__test.hasEnvRef("plain"), false);
});

test("checkUrl accepts http and https and rejects the rest", () => {
  mcr.__test.checkUrl("https://example.test/mcp");
  mcr.__test.checkUrl("http://127.0.0.1:8787/api/v1");
  const rejected = [
    ["ftp://example.test", "mcr: url must start with http:// or https://\n"],
    ["https://", "mcr: url has no host\n"],
    ["https://u:p@example.test", "mcr: userinfo (user:pass@) in the url is not allowed\n"],
    ["https://exa mple.test", "mcr: url must not contain whitespace\n"],
  ];
  for (const [bad, message] of rejected) {
    assert.equal(captureExit(() => mcr.__test.checkUrl(bad), 2).stderr, message);
  }
});

test("checkServerName reports one message with the caller's exit code", () => {
  mcr.__test.checkServerName("demo-server");
  for (const [options, code] of [
    [undefined, 2],
    [{ code: 1 }, 1],
  ]) {
    assert.equal(
      captureExit(() => mcr.__test.checkServerName("bad name", options), code)
        .stderr,
      "mcr: invalid server name: bad name\n",
    );
  }
  // The admin path prints its usage instead of the message.
  assert.match(
    captureExit(
      () =>
        mcr.__test.checkServerName("bad name", {
          onInvalid: mcr.__test.adminUsage,
        }),
      2,
    ).stderr,
    /^usage: mcr-admin <command>\n/,
  );
});

test("checkDescription rejects empty, over-length, and multiline text", () => {
  mcr.__test.checkDescription("ok");

  // The CLI default is a plain die with the code; only the admin path asks for the usage block.
  assert.equal(
    captureExit(() => mcr.__test.checkDescription(""), 2).stderr,
    "mcr: the description must not be empty\n",
  );
  assert.match(
    captureExit(
      () => mcr.__test.checkDescription("", { onEmpty: "usage" }),
      2,
    ).stderr,
    /^usage: mcr-admin <command>\n/,
  );
  assert.equal(
    captureExit(() => mcr.__test.checkDescription("x".repeat(301)), 2).stderr,
    "mcr: description is too long (max 300 chars)\n",
  );
  assert.equal(
    captureExit(() => mcr.__test.checkDescription("two\nlines"), 2).stderr,
    "mcr: description must be a single line\n",
  );
});

test("readJsonFile tells an unreadable file from an invalid one", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, "not json");

  assert.match(
    captureExit(() => mcr.__test.readJsonFile(file), 1).stderr,
    /^mcr: invalid .*config\.json: /,
  );
  // A directory is not invalid JSON: the file cannot be read at all.
  assert.match(
    captureExit(() => mcr.__test.readJsonFile(dir), 1).stderr,
    /^mcr: cannot read .*mcr-test-.*: /,
  );
  assert.equal(mcr.__test.readJsonFile(path.join(dir, "missing.json")), null);
});

test("parseConfig returns the object or null for a non-object", () => {
  assert.deepEqual(mcr.__test.parseConfig('{"mcpServers": {}}'), { mcpServers: {} });
  assert.equal(mcr.__test.parseConfig("[]"), null);
  assert.equal(mcr.__test.parseConfig("null"), null);
  assert.equal(mcr.__test.parseConfig("not json"), null);
});

test("derivePackageName strips the version", () => {
  assert.equal(mcr.__test.derivePackageName("@scope/pkg@1.2.3"), "@scope/pkg");
  assert.equal(mcr.__test.derivePackageName("pkg@1.2.3"), "pkg");
  assert.equal(mcr.__test.derivePackageName("pkg"), "pkg");
});

test("versionTuple and compareVersions order stable above prerelease", () => {
  assert.deepEqual(mcr.__test.versionTuple("4.0.0"), [4, 0, 0, 1]);
  assert.deepEqual(mcr.__test.versionTuple("4.0.0-beta.1"), [4, 0, 0, 0]);
  const order = [
    ["4.0.10", "4.0.9", 1],
    ["4.0.0", "4.0.0-beta.1", 1],
    ["4.0.0-beta.1", "4.0.0", -1],
    ["4.0.0", "4.0.0", 0],
  ];
  for (const [left, right, sign] of order) {
    const compared = mcr.__test.compareVersions(
      mcr.__test.versionTuple(left),
      mcr.__test.versionTuple(right),
    );
    assert.equal(Math.sign(compared), sign, `${left} vs ${right}`);
  }
});
