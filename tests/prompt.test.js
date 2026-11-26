"use strict";

// The terminal prompts: ask over a pipe, and the hidden raw-mode secret prompt.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { captureExit, captureOutput, mcr, runPrompt } = require("./helpers");

test("the prompts reject a piped terminal", () => {
  const cases = [
    [
      'm.__test.askSecret("value")',
      "no input: the secret value is prompted in a terminal, not through a pipe",
    ],
    ['m.__test.ask("Server name")', "no input: run this command in a terminal"],
  ];
  for (const [source, message] of cases) {
    const result = runPrompt(source, "");
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(message), `unexpected stderr: ${result.stderr}`);
  }
});

test("ask reads a piped line and treats an empty line as the default", () => {
  const line = runPrompt('process.stdout.write(m.__test.ask("Name"))', "demo\n");
  assert.equal(line.status, 0);
  assert.ok(line.stdout.endsWith("demo"), line.stdout);

  const empty = runPrompt(
    'process.stdout.write(m.__test.ask("Name", "fallback"))',
    "\n",
  );
  assert.equal(empty.status, 0);
  assert.ok(empty.stdout.endsWith("fallback"), empty.stdout);
});

test("askRequired prints (required) and asks again for an empty line", () => {
  const retry = runPrompt(
    'process.stdout.write(m.__test.askRequired("Name"))',
    "\ndemo\n",
  );
  assert.equal(retry.status, 0);
  assert.ok(retry.stdout.endsWith("demo"), retry.stdout);
  assert.ok(retry.stdout.includes("   (required)"), retry.stdout);
});

// The hidden prompt entered in-process: readByte calls fs.readSync on the node:fs
// module object, so one mock there feeds the artifact's byte loop; stdin is pinned
// to a terminal and raw mode is stubbed.
function driveSecretPrompt(t, queue) {
  t.mock.method(fs, "readSync", (_fd, buffer, offset) => {
    if (queue.length === 0) return 0;
    buffer[offset] = queue.shift();
    return 1;
  });
  const saved = {
    tty: process.stdin.isTTY,
    raw: process.stdin.setRawMode,
  };
  process.stdin.isTTY = true;
  process.stdin.setRawMode = () => process.stdin;
  t.after(() => {
    process.stdin.isTTY = saved.tty;
    process.stdin.setRawMode = saved.raw;
  });
}

test("askSecret deletes a mistyped byte at the hidden prompt", (t) => {
  driveSecretPrompt(t, [0x61, 0x62, 0x7f, 0x63, 0x0a]);

  let value = "";
  const { stdout } = captureOutput(() => {
    value = mcr.__test.askSecret("value");
  });
  assert.equal(value, "ac");
  assert.equal(stdout, "value: \n");
});

test("askSecret cancels on Ctrl-C with the interrupt code", (t) => {
  driveSecretPrompt(t, [0x03]);

  const { stdout } = captureExit(() => mcr.__test.askSecret("value"), 130);
  assert.equal(stdout, "value: \n");
});

test("askSecret reads Ctrl-D as no input, not as a byte", (t) => {
  driveSecretPrompt(t, [0x04, 0x6f, 0x6b, 0x0a]);

  const { stdout, stderr } = captureExit(
    () => mcr.__test.askSecret("value"),
    1,
  );
  assert.equal(stdout, "value: \n");
  assert.equal(
    stderr,
    "mcr: no input: the secret value is prompted in a terminal\n",
  );
});

test("askSecret retries a value with a space before accepting one", (t) => {
  driveSecretPrompt(t, [0x61, 0x20, 0x62, 0x0a, 0x6f, 0x6b, 0x0a]);

  const { stdout } = captureOutput(() => mcr.__test.askSecret("value"));
  assert.equal(
    stdout,
    "value: \n   (the value must not contain quotes, spaces or backslashes)\n" +
      "value: \n",
  );
});

test("askSecret retries an empty line with (required)", (t) => {
  driveSecretPrompt(t, [0x0a, 0x6f, 0x6b, 0x0a]);

  const { stdout } = captureOutput(() => mcr.__test.askSecret("value"));
  assert.equal(stdout, "value: \n   (required)\nvalue: \n");
});
