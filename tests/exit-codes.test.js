"use strict";

// The exit-code contract: every failure carries a core constant, never a bare number, so a
// usage error cannot silently become a generic failure when the constants move.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { captureExit, codeOnly, mcr } = require("./helpers");

const SRC = path.resolve(__dirname, "..", "src");

function sources() {
  return fs
    .readdirSync(SRC)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => [file, fs.readFileSync(path.join(SRC, file), "utf8")]);
}

// The arguments of a call whose opening parenthesis ends at `start`: the text up to the matching
// close parenthesis, split at top-level commas. A wrapped or multi-line call reads like a flat one,
// and a trailing comma does not change the last argument.
function callArguments(text, start) {
  let depth = 1;
  let end = start;
  for (; end < text.length && depth > 0; end += 1) {
    if (text[end] === "(") depth += 1;
    else if (text[end] === ")") depth -= 1;
  }
  const args = [];
  let current = "";
  let nested = 0;
  for (const character of text.slice(start, end - 1)) {
    if (character === "(" || character === "[" || character === "{") nested += 1;
    if (character === ")" || character === "]" || character === "}") nested -= 1;
    if (character === "," && nested === 0) {
      args.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim() !== "") args.push(current);
  return args;
}

// A numeric literal as a whole token: decimal or hex. One spelling, so the guards that read a number from the source cannot drift apart.
const NUMERIC = "(?:0[xX][0-9a-fA-F]+|\\d+)";
const NUMERIC_LITERAL = new RegExp(`(?<![\\w$.])${NUMERIC}(?![\\w$])`);

// A call's arguments as a short diagnostic; the scanned text has its string literals removed.
function describeArgs(args) {
  return args.map((arg) => arg.trim() || "...").join(", ");
}

// The names a file binds to a numeric literal (`const code = 2`): a call that passes one of them
// carries the number without spelling it at the call. An ALL-CAPS name is a named constant by the
// repository's convention (EXIT_USAGE = 2 in core.ts), so it is the constant form, not indirection.
function numericConstants(text) {
  const names = new Set();
  for (const match of text.matchAll(
    new RegExp(String.raw`\b(?:const|let|var)\s+(\w+)\s*=\s*${NUMERIC}\s*(?:as\s+[\w<>|\[\] ]+)?[;,\n]`, "g"),
  )) {
    if (/^[A-Z0-9_]+$/.test(match[1])) continue;
    names.add(match[1]);
  }
  return names;
}

// The names a file binds to die or McrExit (`const fail = die`): a call through the alias is the
// same call.
function callAliases(text) {
  const textAliases = new Set();
  const ctorAliases = new Set();
  for (const match of text.matchAll(
    /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:[\w$]+\.)*(die|McrExit)\b/g,
  )) {
    (match[2] === "die" ? textAliases : ctorAliases).add(match[1]);
  }
  return { textAliases, ctorAliases };
}

// The code argument as the guard reads it: a literal (in any base or inside a ternary), a conversion
// that produces the number, or a name bound to a literal.
function codeArgumentProblem(argument, numericNames) {
  const text = argument.trim();
  if (text === "") return false;
  if (/\bNumber\s*\(/.test(text)) return true;
  if (NUMERIC_LITERAL.test(text)) return true;
  return numericNames.has(text);
}

// A default parameter that carries the exit code as a literal: `die(msg, code = 2)`.
const DEFAULT_CODE = new RegExp(String.raw`(?<![\w$.])(?:code|exitCode|status)\s*=\s*${NUMERIC}\s*(?=[,)])`, "g");

// The call shapes the guard scans, one row each: callee names, the opening pattern, the code argument's position, and the offender's label.
const EXIT_CALL_KINDS = [
  {
    names: ({ textAliases }) => ["die", ...textAliases],
    pattern: (name) => `(?<![\\w$.])(?:[\\w$]+\\.)*${name}\\s*\\(`,
    codeAt: 1,
    label: "die",
  },
  {
    names: ({ ctorAliases }) => ["McrExit", ...ctorAliases],
    pattern: (name) => `new\\s+(?:[\\w$]+\\.)*${name}\\s*\\(`,
    codeAt: 0,
    label: "new McrExit",
  },
];

// Every call to die() or McrExit() with a numeric code: the source is scanned as code, so a string
// or a comment cannot hide one, and the call shapes include a qualified name, an alias, a wrapped
// multi-line call and a ternary argument.
function numericExitCalls(file, text) {
  const offenders = [];
  const numericNames = numericConstants(text);
  const aliases = callAliases(text);
  for (const { names, pattern, codeAt: at, label } of EXIT_CALL_KINDS) {
    for (const name of names(aliases)) {
      for (const match of text.matchAll(new RegExp(pattern(name), "g"))) {
        const args = callArguments(text, match.index + match[0].length);
        if (args.length > at && codeArgumentProblem(args[at], numericNames)) {
          offenders.push(`${file}: ${label}(${describeArgs(args)})`);
        }
      }
    }
  }
  for (const match of text.matchAll(DEFAULT_CODE)) {
    offenders.push(`${file}: default ${match[0].trim()}`);
  }
  return offenders;
}

test("no call passes a numeric literal to die() or McrExit", () => {
  const offenders = sources().flatMap(([file, raw]) =>
    numericExitCalls(file, codeOnly(raw)),
  );
  assert.deepEqual(offenders, [], "numeric exit codes:");
});

// The guard itself: every escape the review found must be seen, and the constant forms must stay
// clean.
test("the numeric exit-code guard reads every call shape", () => {
  const offenders = codeOnly(`
    die("plain", EXIT_USAGE);
    die(message, 2);
    die(
      message,
      2,
    );
    die(cond ? "a" : "b", 78);
    die(message, ok ? EXIT_USAGE : 2);
    die(message, 0x2);
    die(message, 2 as number);
    die(message, Number("2"));
    throw new McrExit(2, "boom");
    throw new core.McrExit(2, "boom");
    const derived = 2;
    die(message, derived);
    const fail = die;
    fail(message, 2);
    const Fail = core.McrExit;
    throw new Fail(2);
    function withDefault(message, code = 2) {
      throw new McrExit(code);
    }
  `);

  assert.deepEqual(numericExitCalls("sample.ts", offenders), [
    "sample.ts: die(message, 2)",
    "sample.ts: die(message, 2)",
    "sample.ts: die(cond ?  :, 78)",
    "sample.ts: die(message, ok ? EXIT_USAGE : 2)",
    "sample.ts: die(message, 0x2)",
    "sample.ts: die(message, 2 as number)",
    "sample.ts: die(message, Number())",
    "sample.ts: die(message, derived)",
    "sample.ts: die(message, 2)",
    "sample.ts: new McrExit(2)",
    "sample.ts: new McrExit(2)",
    "sample.ts: new McrExit(2)",
    "sample.ts: default code = 2",
  ]);

  // The constant forms stay clean: the control that keeps the guard from crying wolf.
  const clean = codeOnly(`
    die("plain", EXIT_USAGE);
    die(message, code);
    throw new McrExit(EXIT_UNAVAILABLE);
    const code = EXIT_USAGE;
    die(message, code);
    function withDefault(message, code = EXIT_USAGE) {
      throw new McrExit(code);
    }
  `);
  assert.deepEqual(numericExitCalls("clean.ts", clean), []);
});

test("the Node-missing sentence has one source", () => {
  const hint = mcr.__test.NODE_MISSING_HINT;
  // The generated launcher renders the sentence and the code itself.
  const launcher = mcr.__test.launcherScript("mcr-user-router");
  assert.ok(launcher.includes(`: node not found; ${hint}" >&2`), launcher);
  assert.ok(launcher.includes("exit 78"), "the launcher hardcodes 78");
  // The render alone cannot tell a constant from a literal: the source must keep the constant, so
  // hardcoding 78 in plist.ts fails here even though the rendered launcher is unchanged.
  const plist = fs.readFileSync(path.join(SRC, "plist.ts"), "utf8");
  assert.ok(
    plist.includes("exit ${EXIT_UNAVAILABLE}"),
    "plist.ts hardcodes the launcher's exit code",
  );
  assert.doesNotMatch(plist, /exit 78\b/);
  // The user router composes the same sentence for a missing npx.
  const { stderr } = captureExit(
    () => mcr.__test.requireNpx("/nonexistent-mcr-bin"),
    78,
  );
  assert.equal(stderr, `mcr-user-router: npx not found; ${hint}\n`);
  // The sentence itself is not retyped beside the constant.
  for (const name of ["plist.ts", "user-router.ts"]) {
    assert.ok(
      !fs
        .readFileSync(path.join(SRC, name), "utf8")
        .includes("install Node 24+ and run mcr install again"),
      name,
    );
  }
});

test("the exit constants keep the values the shell launcher publishes", () => {
  const published = {
    EXIT_OK: 0,
    EXIT_FAILURE: 1,
    EXIT_USAGE: 2,
    EXIT_UNAVAILABLE: 78,
    EXIT_SIGPIPE: 141,
    EXIT_INTERRUPT: 130,
  };
  for (const [name, value] of Object.entries(published)) {
    assert.equal(mcr.__test[name], value, name);
  }
});
