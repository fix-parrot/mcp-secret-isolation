#!/usr/bin/env node
/**
 * Build the single-file artifact into ./mcr.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { buildSync } = require("esbuild");

const root = path.resolve(__dirname, "..");
const source = path.join(root, "src");
const entry = path.join(source, "entry.ts");
const artifact = path.join(root, "mcr");
const pkg = require("../package.json");

function firstLine(file) {
  return fs.readFileSync(file, "utf8").split("\n", 1)[0];
}

// The artifact reports the package version: define replaces the identifier in
// src/core.ts, so a release bump needs no source edit.
function bundle() {
  return buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: artifact,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    legalComments: "none",
    metafile: true,
    define: { __MCR_VERSION__: JSON.stringify(pkg.version) },
  });
}

// The artifact uses `node:` built-ins only. The metafile names every module
// that went in, so an accidental package import fails the build here.
function assertSrcOnly(result) {
  for (const input of Object.keys(result.metafile.inputs)) {
    const file = path.resolve(root, input);
    if (!file.startsWith(`${source}${path.sep}`)) {
      throw new Error(`${input}: the artifact must not bundle this module`);
    }
  }
}

// src/entry.ts holds the one shebang definition. The artifact repeats its
// first line, and the guard fails when the entry loses the shebang.
function assertShebang() {
  const expected = firstLine(entry);
  if (!expected.startsWith("#!")) {
    throw new Error(`${entry}: the first line is not a shebang`);
  }
  const actual = firstLine(artifact);
  if (actual !== expected) {
    throw new Error(
      `${artifact}: the first line is not ${JSON.stringify(expected)}`,
    );
  }
}

function main() {
  const result = bundle();
  assertSrcOnly(result);
  assertShebang();
  fs.chmodSync(artifact, 0o755);
}

main();
