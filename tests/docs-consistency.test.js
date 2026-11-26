"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { mcr, occurrences } = require("./helpers");

// AGENTS.md makes skills/operating-mcr/ a page that must change in the same commit as the fact it
// repeats, and makes README.md the landing page for the install steps, the client entries and the
// command list. Nothing in tests/ read either file, so seven skill lines and one README line kept
// the old `mcr secret NAME` spelling after f716942 changed the tool to print `mcr secret <NAME>`,
// and no run of the suite noticed. These cases read the pages: a fact that drifts from the tool or
// from a sibling page now stops the build, and the failure names the page and the line.

const ROOT = path.resolve(__dirname, "..");

// They are read from the repository, never from an installed copy: the drift this file catches
// is between these files and the artifact, and between the pages themselves.
const PAGES = [
  "README.md",
  path.join("skills", "operating-mcr", "SKILL.md"),
  path.join("skills", "operating-mcr", "references", "operations.md"),
  path.join("docs", "guides", "operating.md"),
];
const SKILL_DIR = path.join("skills", "operating-mcr");

function readPage(page) {
  const file = path.join(ROOT, page);
  assert.ok(fs.existsSync(file), `${page} is gone, and this file reads it by name:`);
  return fs.readFileSync(file, "utf8");
}

// matchAll copies the pattern, so one constant is reusable.
function hitsOn(page, text, pattern) {
  const hits = [];
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(pattern)) {
      hits.push({ where: `${page}:${index + 1}`, token: match[0] });
    }
  });
  return hits;
}

function asLines(hits) {
  return hits.map((hit) => `${hit.where}: ${hit.token}`);
}

// The stale placeholder: the tool cannot know a name it has not been given, so it prompts and
// prints `<NAME>`. A page that drops the brackets tells the reader to type a name the tool will
// read literally, which is the spelling f716942 removed from the tool and the pages kept.
const STALE_SECRET = /\bmcr\s+secret\s+NAME\b/g;
const ALIGNED_SECRET = "mcr secret <NAME>";
// One mention per page is the contract; the tree carries 13 today. A floor and not an expectation:
// wording may tighten, but a rewrite has to drop real content to trip it.
const MIN_ALIGNED_SECRET = PAGES.length * 2;

test("no page prints the stale 'mcr secret NAME' placeholder", () => {
  for (const page of PAGES) {
    const hits = hitsOn(page, readPage(page), STALE_SECRET);
    assert.deepEqual(asLines(hits), [], `${page} still prints the placeholder the tool dropped:`);
  }
});

test("every page still prints the aligned 'mcr secret <NAME>' placeholder", () => {
  let total = 0;
  for (const page of PAGES) {
    const count = occurrences(readPage(page), ALIGNED_SECRET);
    total += count;
    assert.ok(count >= 1, `${page} no longer prints '${ALIGNED_SECRET}' anywhere:`);
  }
  assert.ok(
    total >= MIN_ALIGNED_SECRET,
    `the four pages carry ${total} '${ALIGNED_SECRET}' mentions, below the floor ` +
      `of ${MIN_ALIGNED_SECRET}:`,
  );
});

// An over-eager pass that angles them would make the pages disagree with `--help`, so the
// printed form is pinned and its angle-bracket lookalike is refused page by page, where a
// partial "fix" is what goes unnoticed.
// When the tool itself starts printing a bracketed name (tests/misc.test.js keeps that case pending
// for `--secret-name`), the pages and the two constants below move in the same commit.
const SECRET_NAME_SHAPE = "--secret-name NAME";
const SECRET_NAME_ANGLED = /--secret-name\s+</g;
// Three, the count today: the quick reference in SKILL.md, the command catalog in operations.md and
// the broker section in operating.md each print the install line. A floor, not an equality, so an
// ordinary edit may reword a table around it; a page that stops documenting the broker at all must
// lower this number in the same commit, which is the review the rule wants.
const MIN_SECRET_NAME = 3;

test("the pages keep the '--secret-name NAME' shape the broker usage prints", () => {
  let total = 0;
  for (const page of PAGES) {
    const text = readPage(page);
    total += occurrences(text, SECRET_NAME_SHAPE);
    const angled = hitsOn(page, text, SECRET_NAME_ANGLED);
    assert.deepEqual(asLines(angled), [], `${page} angles a placeholder the tool prints bare:`);
  }
  assert.ok(total >= MIN_SECRET_NAME, `only ${total} pages print '${SECRET_NAME_SHAPE}':`);
});

const ENV_SHAPE = "--env NAME";
const ENV_ANGLED = /--env\s+</g;
// One, not the six it holds today: `--env` is a flag inside a synopsis, and a page may legitimately
// drop a synopsis it repeats. The drift worth stopping is the printed shape disappearing from the
// tree, and the per-page angled check is what catches a partial rewrite of it.
const MIN_ENV = 1;

test("the pages keep the '--env NAME' shape the add and install-server usages print", () => {
  let total = 0;
  for (const page of PAGES) {
    const text = readPage(page);
    total += occurrences(text, ENV_SHAPE);
    const angled = hitsOn(page, text, ENV_ANGLED);
    assert.deepEqual(asLines(angled), [], `${page} angles a placeholder the tool prints bare:`);
  }
  assert.ok(total >= MIN_ENV, `no page prints '${ENV_SHAPE}' any more:`);
});

// Both are read here, because the skill is installed from the tree and neither tool checks them.
function frontmatterOf(page) {
  const block = readPage(page).match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(block !== null, `${page} has no frontmatter block to read:`);
  return block[1];
}

test("the skill's metadata.version equals the package.json version", () => {
  const metadata = frontmatterOf(path.join(SKILL_DIR, "SKILL.md")).match(
    /^metadata:\n((?:[ \t]+.*\n)+)/m,
  );
  assert.ok(metadata !== null, "SKILL.md frontmatter declares no metadata block:");
  const declared = metadata[1].match(/^\s+version:\s*"?([^"\n]+?)"?\s*$/m);
  assert.ok(declared !== null, "SKILL.md frontmatter declares no metadata.version:");
  const { version } = JSON.parse(readPage("package.json"));
  assert.equal(declared[1], version, "SKILL.md metadata.version against package.json:");
});

// AGENTS.md's shipped-tarball contract; release.yml ships npm pack's output, npm run check the
// only gate, so the four fields that assemble the tarball are pinned as declared values.
test("package.json keeps the shipped-tarball contract", () => {
  const pkg = JSON.parse(readPage("package.json"));
  assert.equal(pkg.bin.mcr, "mcr");
  assert.deepEqual(pkg.files, ["mcr", "broker/broker.mjs"]);
  assert.equal(pkg.engines.node, ">=24");
  assert.equal(pkg.dependencies, undefined);
});

test("the skill's directory name equals its frontmatter name", () => {
  const declared = frontmatterOf(path.join(SKILL_DIR, "SKILL.md")).match(
    /^name:\s*"?([^"\n]+?)"?\s*$/m,
  );
  assert.ok(declared !== null, "SKILL.md frontmatter declares no name:");
  // The installer reads the directory name and `npx skills` reads the field; they must agree.
  assert.equal(declared[1], path.basename(SKILL_DIR), "SKILL.md name against its directory:");
});

// AGENTS.md keeps internal hostnames, personal paths and tokens out of a tree meant for public
// release. The service home is the product's own account and a `<...>` segment is a placeholder the
// README prints for the reader, so those two pass and nothing else may name an account.
const SERVICE_HOME_ACCOUNTS = new Set(["routeruser"]);
const HOME_PATH = /\/Users\/[^/\s"'`,):;\]]+/g;

function isServiceHome(hit) {
  const account = hit.token.replace(/^.*\/Users\//, "");
  return SERVICE_HOME_ACCOUNTS.has(account) || /^<[^>]*>$/.test(account);
}

test("no page carries a personal /Users path", () => {
  for (const page of PAGES) {
    const found = hitsOn(page, readPage(page), HOME_PATH).filter((hit) => !isServiceHome(hit));
    assert.deepEqual(asLines(found), [], `${page} names an account that is not the service home:`);
  }
});

// A private suffix plus a label on both sides: `~/.local/bin` and `/usr/local/libexec` are paths,
// and a bare `report.local` is a filename, so a host must be dotted on both sides of the suffix to
// read as one. Adding a suffix is a deliberate edit, which is why `test` and `lab` stay out.
const HOST_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
const PRIVATE_SUFFIX = "int|corp|intra|internal|lan|local";
const INTERNAL_HOST = new RegExp(
  `\\b${HOST_LABEL}(?:\\.${HOST_LABEL})*\\.(?:${PRIVATE_SUFFIX})(?:\\.[A-Za-z][A-Za-z0-9-]*)+\\b`,
  "g",
);

test("no page carries an internal hostname", () => {
  for (const page of PAGES) {
    const hits = hitsOn(page, readPage(page), INTERNAL_HOST);
    assert.deepEqual(asLines(hits), [], `${page} names a machine on an internal network:`);
  }
});

// The body length is what keeps a prose word from looking like a credential.
const TOKEN_SHAPES = [
  ["sk-", /\bsk-[A-Za-z0-9_-]{8,}\b/g],
  ["ghp_", /\bghp_[A-Za-z0-9]{8,}\b/g],
  ["github_pat_", /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g],
  ["AKIA", /\bAKIA[0-9A-Z]{12,}\b/g],
  ["eyJ", /\beyJ[A-Za-z0-9_+/=-]{8,}\b/g],
];

test("no page carries a token-shaped string", () => {
  for (const page of PAGES) {
    const text = readPage(page);
    for (const [shape, pattern] of TOKEN_SHAPES) {
      const hits = hitsOn(page, text, pattern);
      assert.deepEqual(asLines(hits), [], `${page} carries a '${shape}' shaped string:`);
    }
  }
});

// A page that documents a command the CLI does not dispatch is a doc bug no test could see. Only
// real citations count: the extraction reads fenced blocks and single-line code spans and skips
//   - prose, where "the mcr stack" and "# mcr operations reference" are sentences, not commands;
//   - a citation that wraps inside backticks, so the closing tick sits on the next line;
//   - angle-bracket and other placeholder forms, which name no command;
//   - flags, because `mcr --version` is the artifact's own flag and not a subcommand;
//   - launcher, package and label names (`mcr-mcp`, `mcr.tgz`, `dev.mcr.bridge`), which the
//     lookbehind excludes by requiring `mcr` to stand alone before the token.
const CITATION = /(?<![A-Za-z0-9_./-])mcr[ \t]+([a-z][a-z0-9-]*)/g;
const KNOWN_COMMANDS = new Set(mcr.__test.commandNames);
// A command a page may cite that the artifact's own table does not carry. Empty today: every
// citation resolves. An entry here must name the owner that is not the table, as the hidden service
// modes would (`serve`, `admin`, `router`, `mcp-stdio`, `user-router`) if a page ever cites one
// with the `mcr` prefix; they are selected by symlinks and are not user commands.
const CITED_COMMAND_WHITELIST = new Set();
// Floors against a matcher that silently stops matching: the four pages quote 235 citations today,
// of all 17 commands the artifact dispatches, so a broken extraction fails here rather than passing
// on nothing.
const MIN_CITATIONS = 100;
const MIN_DISTINCT_COMMANDS = 12;

function commandCitations(page, text) {
  const cited = [];
  let inFence = false;
  text.split("\n").forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    const chunks = inFence
      ? [line]
      : [...line.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
    for (const chunk of chunks) {
      for (const match of chunk.matchAll(CITATION)) {
        cited.push({ where: `${page}:${index + 1}`, command: match[1] });
      }
    }
  });
  return cited;
}

test("every mcr subcommand the pages quote is a command the CLI dispatches", () => {
  const cited = PAGES.flatMap((page) => commandCitations(page, readPage(page)));
  assert.ok(
    cited.length >= MIN_CITATIONS,
    `the pages quote ${cited.length} subcommands, below the floor of ${MIN_CITATIONS}:`,
  );
  const distinct = new Set(cited.map((entry) => entry.command));
  assert.ok(
    distinct.size >= MIN_DISTINCT_COMMANDS,
    `the pages quote ${distinct.size} distinct subcommands, below the floor of ` +
      `${MIN_DISTINCT_COMMANDS}:`,
  );
  const unknown = cited
    .filter((entry) => !KNOWN_COMMANDS.has(entry.command))
    .filter((entry) => !CITED_COMMAND_WHITELIST.has(entry.command))
    .map((entry) => `${entry.where}: mcr ${entry.command}`);
  assert.deepEqual(unknown, [], "citations of a command the artifact does not dispatch:");
});
