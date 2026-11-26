"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { codeOnly, withoutComments } = require("./helpers");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");
const TESTS = path.join(ROOT, "tests");

// The whole test seam is the __test spread in src/entry.ts, so an export is surface: every one
// must be reached by another module or by a test that names it. A symbol exported for nobody is
// dead weight that makes a rename look breaking.
const ENTRY_MODULE = "entry.ts";
// Published on purpose: the artifact's public surface and the seam's own key.
const ARTIFACT_EXPORTS = new Set(["MCR_VERSION", "McrExit", "__test"]);

function moduleTexts() {
  const texts = new Map();
  for (const file of fs.readdirSync(SRC)) {
    if (file.endsWith(".ts")) {
      texts.set(file, fs.readFileSync(path.join(SRC, file), "utf8"));
    }
  }
  return texts;
}

function testTexts() {
  return fs
    .readdirSync(TESTS)
    .filter((file) => file.endsWith(".js"))
    .map((file) =>
      withoutComments(fs.readFileSync(path.join(TESTS, file), "utf8")),
    );
}

function exportedNames(text) {
  const names = new Map();
  const patterns = [
    /^export (?:async )?function (\w+)/gm,
    /^export const (\w+)/gm,
    /^export class (\w+)/gm,
    /^export type (\w+)/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) names.set(match[1], "value");
  }
  for (const match of text.matchAll(/^export \{([^}]*)\}(?: from "[^"]+")?;/gm)) {
    for (const item of match[1].split(",")) {
      const name = item
        .trim()
        .replace(/^type /, "")
        .split(/\s+as\s+/)
        .pop();
      if (name) names.set(name, "re-export");
    }
  }
  return [...names.keys()];
}

// The modules a file re-exports from: `export { a, type B } from "./x"`. A plain import is not a
// re-export, so it does not put the imported module's symbols on this module's surface.
const RE_EXPORT = /export\s*\{[^}]*\}\s*from\s*"\.\/([\w-]+)"/g;

function reExportsOf(text) {
  return [...text.matchAll(RE_EXPORT)].map((match) => match[1]);
}

function mentions(texts, name) {
  const pattern = new RegExp(`\\b${name}\\b`);
  return texts.some((text) => pattern.test(text));
}

test("every export is reached by another module or a test", () => {
  const modules = moduleTexts();
  const tests = testTexts();
  const orphans = [];
  for (const [file, text] of modules) {
    const others = [...modules]
      .filter(([name]) => name !== file)
      .map(([, other]) => codeOnly(other));
    for (const name of exportedNames(text)) {
      if (ARTIFACT_EXPORTS.has(name)) continue;
      if (mentions(others, name) || mentions(tests, name)) continue;
      orphans.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(orphans, [], "exports reached by nothing:");
});

// Every module header that states its imports must state exactly them, so a header cannot claim a
// module it does not import (or forget one it does). Only the sentence that starts at "imports" is
// read: other prose in a header names modules it is talking about, not modules it loads. The
// module's own name is skipped. A header without an "imports" sentence is exempt: AGENTS.md owns
// the layer list for those, and entry.ts has no header at all.
test("a module header that states its imports names exactly them", () => {
  const modules = moduleTexts();
  const problems = [];
  for (const [file, text] of modules) {
    const header = (text.match(/^\/\*\*[\s\S]*?\*\//) || [""])[0];
    const clause = header.match(/\bimports\b[^.]*/i);
    if (clause === null) continue;
    const self = file.replace(/\.ts$/, "");
    const known = new Set(
      [...modules.keys()]
        .map((name) => name.replace(/\.ts$/, ""))
        .filter((name) => name !== self),
    );
    const actual = new Set(
      [...text.matchAll(/from\s+"\.\/([\w-]+)"/g)].map((match) => match[1]),
    );
    const mentioned = new Set(
      [...clause[0].matchAll(/[A-Za-z][\w-]*/g)]
        .map((word) => word[0])
        .filter((word) => known.has(word)),
    );
    for (const name of actual) {
      if (!mentioned.has(name)) problems.push(`${file}: the header omits ${name}`);
    }
    for (const name of mentioned) {
      if (!actual.has(name)) {
        problems.push(`${file}: the header names ${name}, which it does not import`);
      }
    }
  }
  assert.deepEqual(problems, [], "headers that disagree with their imports:");
});

// install.ts is the install façade: it imports the submodules' symbols and re-exports them for the
// seam. A name in the import list but not in the export list leaves the seam without a type error
// whenever the file also uses it internally, so the two lists are compared module by module.
const FACADE_MODULES = [
  "install-server",
  "install-package",
  "install-register",
  "install-account",
  "install-files",
  "install-migrate",
  "dscl",
];

function namesOf(block) {
  return block
    .split(",")
    .map((item) => item.trim().replace(/^type\s+/, ""))
    .filter(Boolean);
}

test("the install façade re-exports every symbol it imports from its submodules", () => {
  const text = moduleTexts().get("install.ts");
  const byModule = (pattern) => {
    const map = new Map();
    for (const match of text.matchAll(pattern)) {
      const module = match[match.length - 1];
      if (!FACADE_MODULES.includes(module)) continue;
      if (!map.has(module)) map.set(module, new Set());
      for (const name of namesOf(match[1])) map.get(module).add(name);
    }
    return map;
  };
  const imported = byModule(/import\s*\{([^}]*)\}\s*from\s*"\.\/([\w-]+)"/g);
  const reexported = byModule(
    /export\s*\{([^}]*)\}\s*from\s*"\.\/([\w-]+)"/g,
  );

  const problems = [];
  for (const [module, names] of imported) {
    const exported = reexported.get(module) ?? new Set();
    for (const name of names) {
      if (!exported.has(name)) problems.push(`${module}: ${name}`);
    }
  }
  assert.deepEqual(problems, [], "imported by the façade but not re-exported:");
});

// The seam's names, not only its modules: every name a test reaches through __test must resolve.
// A module reached through another module's re-export is on the seam at module level, but its own
// exports are not: deleting its spread line silently removes those names (files loses fileSha256,
// dscl loses serviceIdsForAccount), which the module-level closure cannot see.
const DROPPABLE_SPREADS = new Set(["installPackage", "installRegister"]);

test("every __test name the tests use is on the seam", () => {
  const modules = moduleTexts();
  const names = seamNames(modules, modules.get(ENTRY_MODULE));
  const used = new Set(
    testTexts().flatMap((text) =>
      [...text.matchAll(/__test\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]),
    ),
  );
  // Which modules export each name, so a name the seam lost can be excused only when every module
  // that owns it is on the ledger's droppable list.
  const owners = new Map();
  for (const [file, text] of modules) {
    const module = file.replace(/\.ts$/, "");
    for (const name of exportedNames(text)) {
      if (!owners.has(name)) owners.set(name, new Set());
      owners.get(name).add(module);
    }
  }
  // The droppable aliases' module names, so the excuse compares module with module.
  const droppableModules = new Set(
    namespaceImports(modules.get(ENTRY_MODULE))
      .filter(({ alias }) => DROPPABLE_SPREADS.has(alias))
      .map(({ module }) => module),
  );
  const missing = [...used]
    .sort()
    .filter((name) => !names.has(name))
    .filter((name) => {
      const who = owners.get(name);
      return (
        who === undefined ||
        [...who].some((module) => !droppableModules.has(module))
      );
    });
  assert.deepEqual(missing, [], "__test names the tests use but the seam lacks:");
});

// A module reaches the seam directly through its import namespace, or through a module that
// re-exports it and is itself spread; anything else is invisible to the tests.
//
// The alias is compared as a whole identifier, never as a substring: `...installPackage,` contains
// `...install`, and a substring check would keep the install module green after its own spread line
// was deleted. The spread is read as code, so a commented-out line does not count either.
function spreadAliases(entry) {
  const spread = withoutComments(
    entry.slice(entry.indexOf("export const __test")),
  );
  return new Set(
    [...spread.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map((match) => match[1]),
  );
}

// The modules on the seam: the aliases spread in entry.ts, then every module a reached module
// re-exports. `without` simulates a spread with one alias line deleted, which is what the
// load-bearing case below asks of every alias.
function seamModules(modules, entryText, { without } = {}) {
  const spread = spreadAliases(entryText);
  if (without !== undefined) spread.delete(without);
  const reached = new Set();
  for (const { alias, module } of namespaceImports(entryText)) {
    if (spread.has(alias)) reached.add(module);
  }
  // Follow re-exports outward from every module already on the seam; the direction matters, since
  // a module that merely imports a spread module does not become part of the seam itself.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [file, text] of modules) {
      const module = file.replace(/\.ts$/, "");
      if (!reached.has(module)) continue;
      for (const target of reExportsOf(text)) {
        if (reached.has(target)) continue;
        reached.add(target);
        grew = true;
      }
    }
  }
  return reached;
}

// The names the seam carries: a spread module contributes every export it has (its own and the
// ones it re-exports), and a plain spread entry (`commandNames,`) adds its binding by name.
function seamNames(modules, entryText) {
  const spread = spreadAliases(entryText);
  const names = new Set();
  for (const { alias, module } of namespaceImports(entryText)) {
    if (!spread.has(alias)) continue;
    const text = modules.get(`${module}.ts`) ?? "";
    for (const name of exportedNames(text)) names.add(name);
  }
  const body = withoutComments(entryText.slice(entryText.indexOf("export const __test")));
  for (const match of body.matchAll(/^\s*([A-Za-z_$][\w$]*),/gm)) {
    names.add(match[1]);
  }
  return names;
}

function namespaceImports(entryText) {
  return [...entryText.matchAll(/import \* as (\w+) from "\.\/([\w-]+)"/g)].map(
    (match) => ({ alias: match[1], module: match[2] }),
  );
}

test("the __test spread reaches every module", () => {
  const modules = moduleTexts();
  const reached = seamModules(modules, modules.get(ENTRY_MODULE));
  const missing = [...modules.keys()]
    .map((file) => file.replace(/\.ts$/, ""))
    .filter((module) => module !== "entry" && !reached.has(module));
  assert.deepEqual(missing, [], "modules absent from the __test seam:");
});

// The aliases whose module is also on the seam through another spread module's re-export, so
// deleting their own spread line still leaves the module reachable. The map is explicit, so a new
// transitive alias is a deliberate entry: install.ts re-exports a few symbols of each of these
// (installPackage: localSpecStageName; dscl: RESET_SERVICE_ACCOUNT_HINT and ServiceIds;
// installRegister: commandProblem, installCustom and stdioAddArgs; files: the service-tree
// primitives), and the seam rule counts a module as reached when any of its exports is re-exported.
const TRANSITIVE_ALIASES = {
  installPackage: "install",
  dscl: "install",
  installRegister: "install",
  files: "install",
};

// The self-check for the guard: an alias is load-bearing when deleting its own spread line takes
// its module off the seam. A matcher that compared aliases as substrings would answer for
// `install` from `...installPackage`, so this case is what keeps that bug from coming back.
test("every spread alias is load-bearing or explicitly transitive", () => {
  const modules = moduleTexts();
  const entry = modules.get(ENTRY_MODULE);
  const failures = [];
  for (const { alias, module } of namespaceImports(entry)) {
    const reached = seamModules(modules, entry, { without: alias });
    if (Object.hasOwn(TRANSITIVE_ALIASES, alias)) {
      const via = TRANSITIVE_ALIASES[alias];
      if (!reached.has(module)) {
        failures.push(
          `${alias} (${module}) is marked transitive via ${via}, but leaves the seam without it`,
        );
      }
      continue;
    }
    if (reached.has(module)) {
      failures.push(
        `${alias} (${module}) stays on the seam without its own spread line`,
      );
    }
  }
  assert.deepEqual(failures, [], "spread aliases the guard cannot see:");
});
