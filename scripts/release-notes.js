#!/usr/bin/env node
/**
 * Print the `CHANGELOG.md` section of one version, for the release body.
 *
 * The release workflow calls this with the tag's version. The section is the
 * heading and the entries under it, up to the next `## ` heading. A tag whose
 * version has no section stops the release: the page must say what changed.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CHANGELOG = path.join(__dirname, "..", "CHANGELOG.md");
const SECTION = /^##[ \t]/;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Keep a Changelog writes `## [1.2.3] - 2024-05-01`. This file may drop the
// brackets and the date (`## 1.2.3`). Both spellings name the tagged version.
function headingOf(version) {
  return new RegExp(
    `^##[ \\t]+\\[?${escapeRegExp(version)}\\]?(?:[ \\t]+-[ \\t]+\\d{4}-\\d{2}-\\d{2})?[ \\t]*$`,
  );
}

function changelogSection(text, version) {
  const heading = headingOf(version);
  const lines = text.split("\n");
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) {
    throw new Error(`CHANGELOG.md has no section for ${version}`);
  }
  const next = lines.findIndex(
    (line, index) => index > start && SECTION.test(line),
  );
  const section = lines.slice(start, next === -1 ? lines.length : next);
  if (section.slice(1).join("\n").trim() === "") {
    throw new Error(`CHANGELOG.md section ${version} is empty`);
  }
  return section.join("\n").trim();
}

function main() {
  const version = process.argv[2] ?? "";
  if (version === "") {
    console.error("usage: node scripts/release-notes.js <version>");
    process.exitCode = 2;
    return;
  }
  try {
    const text = fs.readFileSync(CHANGELOG, "utf8");
    process.stdout.write(`${changelogSection(text, version)}\n`);
  } catch (err) {
    console.error(`release-notes: ${err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { changelogSection };
