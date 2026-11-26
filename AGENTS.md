# AGENTS.md

Rules for agents working in this repository.

## What this is

`mcp-secret-isolation` keeps MCP credentials out of the coding agent's
account on macOS. It is a TypeScript program in `src/`, bundled by esbuild
into a single CommonJS file, `mcr`, at the package root, and delivered as the
release tarball `mcr.tgz` attached to every GitHub release. The build copies
the `package.json` version into the artifact. There is no npm publication.
The installed runtime uses the namespace `mcr`: `~/.config/mcr`,
`dev.mcr.bridge`, `dev.mcr.broker`. The router config namespace
`mcp-compress-router` belongs to the upstream package and stays. The program
carries no compatibility code for earlier namespaces.

## Hard rules

- Never print, echo, or commit a secret. Set a secret only with
  `mcr secret NAME` or through an `mcr` prompt. Never pass a secret in argv.
- Run the install from the release tarball, with the command in
  [README *Quick start*](README.md#quick-start), or run `./mcr install` from a
  local build. Run either as the human user. Never prefix it with `sudo`.
- Do not edit `secrets.env` or a router config by hand when `mcr` has a command
  for it. The client config and its credential store are client-owned: `mcr`
  prints the steps for them.
- Do not edit `mcr` by hand. It is a build artifact: edit `src/` and run
  `npm run build`.
- Do not add internal hostnames, personal paths, or tokens to the tree.
  The repository is intended for public release.
- An agent runs only the read-only `mcr` commands: `doctor`, `list`, `config`,
  `status`, `tools`, `get`, and `broker status`. Every command that writes —
  `install`, `install-server`, `upgrade`, `secret`, `add`, `remove`, `enable`,
  `disable`, `login`, `logout`, `broker install`, `broker restart`,
  `broker uninstall` — is the human's, unless she asked for that one. The
  read-only ones write nothing but the stale pending-restart marker: `doctor`
  and `status` remove `~/.config/mcr/pending-restart.json` once no router older
  than it runs, and that is all they change.
- Never run `mcr install` or `mcr upgrade` on the development machine. Both
  write `/Library/LaunchDaemons`, create the `routeruser` account, run `tmutil`
  and fetch packages from the npm registry; a machine that already has the
  stack installed also has the state the checks read, so a clean result there
  proves nothing. Verify them on a clean macOS guest.
- Prove a guard can fail in a throwaway copy, never in the working tree:
  `git archive <pin>` into `.temp/`, symlink `node_modules`, mutate there, and
  never rebuild `mcr` from mutated sources. A mutation left in the working tree
  can make a real `/usr/bin/sudo` run. A copy still inherits the real `HOME`, so
  pin it as well - `mkdir -p .temp/home && HOME=$PWD/.temp/home node --test
  tests/` - or the launcher and CLI-copy writers land in the human home.
- Any test that could reach `sudo` stubs it (`useRefusingSudo` in
  `tests/helpers.js`), so the suite never calls `/usr/bin/sudo`. On a
  developer's Mac a `sudo` that asks is a hung test.
- A findings row closes only when a named reviewer has read the commit in
  `git log` and the test by name. A reported fix is not a fixed one.
- Run `npm run check` before every commit.

## Layout

- `src/` — the TypeScript sources, layered bottom-up: `core`, `pins`,
  `broker-protocol`, `doctor-report`, `bridge-protocol`, `args`, `paths`,
  `prompt`, `plist`, `process`, `clients`, `dscl`, `files`, `install-account`,
  `restart`, `secrets`, `versions`, `config`, `bridge-admin`, `bridge-client`,
  `install-files`, `probes`, `user-router`, `bridge-daemon`, `install-migrate`,
  `install-register`, `install-package`, `install-server`, `install`, `broker`,
  `upgrade`, `add`, `commands`, `doctor`, `entry`. `core`, `pins`,
  `broker-protocol` and `doctor-report` import nothing, and `bridge-protocol`
  imports core alone; `args`, `paths`, `prompt`, `plist`, `process` and
  `clients` import only the layers below them.
- `mcr` — the built artifact: one extensionless CommonJS file with a
  `#!/usr/bin/env node` shebang, installed by copy. It uses only `node:`
  built-ins and has no runtime dependencies. It is generated and ignored by
  Git; `npm run build` writes it.
- `scripts/build.js` — esbuild bundle of `src/entry.ts` into `./mcr`. It
  injects the `package.json` version and fails on an import outside `src/`.
- `scripts/release-notes.js` — prints the `CHANGELOG.md` section of one
  version for the release body. The release job calls it, and a version with
  no section stops the run.
- `package.json` — npm metadata. Keep the `mcr` bin, `mcr` and
  `broker/broker.mjs` in `files`, Node 24+, and no runtime dependencies;
  `prepack` builds the artifact, and the absent `type` field keeps `mcr`
  CommonJS.
- `broker/` — optional localhost credential broker (`broker.mjs`, JavaScript).
- `skills/operating-mcr/` — the agent skill for operating an installed stack:
  `SKILL.md` and `references/operations.md`. The directory name must equal the
  `name` field, and `metadata.version` must equal the `package.json` version.
  The files carry no internal hostnames and no personal paths.
  [README *Agent skill*](README.md#agent-skill) has the install command.
- `tests/helpers.js` — shared `node:test` helpers that load the artifact.
- `tests/support.js` — helpers for the broker process tests that do not load
  the artifact.
- `tests/*-fixture.js` — non-test modules an area's cases share
  (`doctor-fixture.js`, `install-server-fixture.js`); `node --test` collects
  only `*.test.js`, so these load the artifact without being cases, and
  `tests/reachability.test.js` still reads them.
- `tests/*.test.js` — `node:test` cases by area, plus the broker process.
- `.nvmrc` — the Node version CI installs; `package.json` `engines` states the
  same contract.
- `.github/actions/setup/` — the composite action both jobs run: setup-node
  from `.nvmrc`, then `npm ci`.
- `.github/workflows/` — `check.yml` runs the checks on a push to `main` and
  on every pull request. `release.yml` publishes a release; see
  [docs/guides/releasing.md](docs/guides/releasing.md).
- `docs/guides/operating.md` — operate an installed stack: command routing,
  install states, restart rules, the broker, paths and fixed values. The
  source of truth for those facts.
- `docs/explanation/security-model.md` — the security boundary, the known
  limits and what `mcr doctor` checks.
- `docs/guides/releasing.md` — how to publish a release.
- `DEVELOPMENT.md` — contributor setup, checks and the clean-VM checklist.
- `CHANGELOG.md` — Keep a Changelog; new entries stay under `Unreleased`.
- `.sdd/` — design, plan and findings artifacts. Ignored by Git; never commit
  it.

## Testing

Run `npm run check` before every commit. [DEVELOPMENT.md](DEVELOPMENT.md)
holds the setup, the checks and the clean-VM checklist.

The artifact exports `MCR_VERSION`, `McrExit` and a `__test` object; the
tests reach internals through `__test`. `tests/reachability.test.js` fails when
a module exports a symbol that neither another module nor a test names, and when
a module is missing from the `__test` spread.

`mcr doctor` is the live check. Run it after any change to `mcr` or the
broker. `mcr doctor --deep` runs a probe per server with a 60-second budget
(`DEEP_PROBE_TIMEOUT_SECONDS` in `src/doctor.ts`); a probe that throws is a
failed row, never an aborted run.

## Documentation

Keep one source of truth per fact. `README.md` is the landing page: the
install steps, the client entries, the `mcr` command list and the short
security summary. `docs/guides/operating.md` owns the command routing, the
install states, the restart rules, the paths and the fixed values.
`docs/explanation/security-model.md` owns the boundary, the known limits and
the doctor checks. Update the page that owns the fact, then fix the links
from the others. Update `DEVELOPMENT.md` when the setup, the checks, the
source tree or the clean-VM checklist changes. Update `skills/operating-mcr/`
in the same commit: it repeats the commands and the paths. The skill is
optional, so a fact a human needs must also live in `README.md` or `docs/`.
Update this file when the layout, the test commands, or a hard rule changes.
