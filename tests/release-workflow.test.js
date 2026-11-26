"use strict";

// The release page teaches an install command, and README *Quick start* teaches another: the page
// installs the tagged asset, the README the stable one. The two commands are one fact with one
// spelling, so they must keep one shape. They also share the stable asset name with `mcr upgrade`.
// Nothing read the workflow before, so a README rewrite broke the release body only on the tag,
// after the pages had shipped. These cases read the workflow the way docs-consistency reads a page.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { mcr } = require("./helpers");
const { changelogSection } = require("../scripts/release-notes");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "release.yml");

const README_COMMAND = /```bash\n([^\n]+)/;
const WORKFLOW_COMMAND = /echo "command=([^"]+)"/;
// `cp "<pack output>" <stable name>`: the copy that gives `mcr upgrade` its URL.
const STABLE_COPY = /cp "\$\{\{ steps\.pack\.outputs\.tarball \}\}" (\S+)/;

// The two commands differ in one token by design: the README names the stable URL, the release body
// the tagged one. Everything else is the same command, so one shape.
function commandShape(command) {
  return command.replace(/https?:\/\/\S+|\$\{\S+\}/g, "<url>");
}

function read(file) {
  return fs.readFileSync(file, "utf8");
}

test("the release body prints the README install command shape", () => {
  const [, quickStart = ""] = read(path.join(ROOT, "README.md")).split(
    "## Quick start",
  );
  const [, readmeCommand = ""] = README_COMMAND.exec(quickStart) ?? [];
  assert.ok(
    readmeCommand.includes(mcr.__test.MCR_TARBALL_URL),
    `README Quick start does not install ${mcr.__test.MCR_TARBALL_URL}:`,
  );

  const [, workflowCommand = ""] = WORKFLOW_COMMAND.exec(read(WORKFLOW)) ?? [];
  assert.ok(workflowCommand.length > 0, `${WORKFLOW} builds no install command:`);
  assert.equal(
    commandShape(workflowCommand),
    commandShape(readmeCommand),
    "the release body command against README Quick start:",
  );
});

test("the release is a draft until the unpacked tarball runs", () => {
  const workflow = read(WORKFLOW);
  assert.match(workflow, /draft: true/, "the release must start as a draft:");

  const [, stable = ""] = STABLE_COPY.exec(workflow) ?? [];
  assert.equal(
    stable,
    mcr.__test.MCR_ASSET,
    "the stable asset name against the upgrade pin:",
  );

  const check = workflow.indexOf("Check the unpacked tarball");
  const publish = workflow.indexOf("--draft=false");
  assert.ok(check > 0, "the workflow has no tarball check:");
  assert.ok(publish > check, "the release must publish after the tarball check:");
});

test("the release body carries the tagged changelog section", () => {
  const workflow = read(WORKFLOW);
  assert.match(workflow, /release-notes\.js/, "the body has no changelog section:");
  assert.match(
    workflow,
    /body_path: \$\{\{ runner\.temp \}\}\/release-body\.md/,
    "the draft release must read the built body:",
  );

  const body = workflow.indexOf("Build the release body");
  const draft = workflow.indexOf("Create the draft release");
  assert.ok(body > 0, "the workflow builds no release body:");
  assert.ok(draft > body, "the body must be built before the draft:");
});

// The section shape `node scripts/release-notes.js` reads from CHANGELOG.md.
const CHANGELOG = [
  "# Changelog",
  "",
  "## Unreleased",
  "",
  "## 1.2.3 - 2024-05-01",
  "",
  "### Added",
  "",
  "- A thing.",
  "",
  "## 1.2.2 - 2024-04-01",
  "",
  "- An older thing.",
  "",
].join("\n");

test("the body takes the section of the tagged version alone", () => {
  assert.equal(
    changelogSection(CHANGELOG, "1.2.3"),
    "## 1.2.3 - 2024-05-01\n\n### Added\n\n- A thing.",
  );
  assert.equal(
    changelogSection("## [1.2.3]\n\n- A thing.\n", "1.2.3"),
    "## [1.2.3]\n\n- A thing.",
  );
});

test("a changelog with no section for the tag stops the release", () => {
  assert.throws(
    () => changelogSection(CHANGELOG, "9.9.9"),
    /has no section for 9\.9\.9/,
  );
  assert.throws(
    () => changelogSection(CHANGELOG, "1.2"),
    /has no section for 1\.2/,
  );
  assert.throws(
    () => changelogSection("## 1.2.3\n\n## 1.2.2\n\n- An older thing.\n", "1.2.3"),
    /section 1\.2\.3 is empty/,
  );
});
