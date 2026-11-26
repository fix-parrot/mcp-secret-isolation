# Development

Working on `mcr` itself: setup, checks, the source tree and the install-path
checklist. For an installed stack, start with the [README](README.md).

## Setup

Install the dev dependencies once:

```bash
npm install
```

`.nvmrc` names the Node version CI uses; `package.json` `engines` states the
same contract for an install.

## Checks

Run the checks before every commit:

```bash
npm run check
```

It runs `npm run typecheck` and `npm test`. `npm test` builds `./mcr` and then
runs the tests; a bare `node --test` runs against the existing `./mcr`. The
typecheck also rejects unused locals and parameters.

## The artifact

`./mcr` is generated and ignored by Git. Do not edit it by hand: edit `src/`
and run `npm run build`. The `prepack` hook builds it before `npm pack`, so the
release tarball always carries a fresh artifact.

## Source tree

Each source file's header states its role. The layering rule is in
[AGENTS.md](AGENTS.md#layout).

```
src/                TypeScript sources, layered bottom-up
  core.ts
  pins.ts           release pins: Node, router, artifact URL
  broker-protocol.ts  the broker's address, routes and plist env ids
  bridge-protocol.ts  the bridge's exit trailer, read by the daemon and the client
  doctor-report.ts  the report rows and the summary
  args.ts           the strict CLI parse
  paths.ts
  prompt.ts
  plist.ts          plist and launcher generation
  process.ts
  clients.ts
  dscl.ts
  files.ts          files, digests, JSON, the router pin, the service tree
  install-account.ts  the service user and group
  restart.ts
  secrets.ts        secrets.env: names, parser, reader, locked writer
  versions.ts       version and local package-spec helpers
  config.ts
  bridge-admin.ts   the admin handlers, parser and router wrapper
  bridge-client.ts
  install-files.ts
  probes.ts
  user-router.ts
  bridge-daemon.ts
  install-migrate.ts
  install-register.ts
  install-package.ts
  install-server.ts
  install.ts
  broker.ts
  upgrade.ts
  add.ts
  commands.ts
  doctor.ts
  entry.ts
mcr                 built artifact: one CommonJS file (generated)
package.json        npm metadata; bin: mcr; dev dependencies only
broker/
  broker.mjs        localhost credential broker (launchd, routeruser)
tests/
  helpers.js        shared test helpers; loads the artifact
  support.js        helpers that do not load the artifact
  *.test.js         node:test cases by area, plus the broker process
scripts/
  build.js          esbuild bundle -> ./mcr
  release-notes.js  the CHANGELOG section for the release body
.github/
  actions/setup/    composite action: setup-node from .nvmrc, then npm ci
  workflows/        check.yml runs the checks; release.yml publishes
.nvmrc              the Node version CI installs
```

## Testing the install path

`npm run check` never runs `mcr install`. That path uses sudo, creates the
service user and loads launchd daemons, so test it on a fresh macOS VM with
Node 24 or later and no mcr files.

Run the [Quick start](README.md#quick-start) install in the VM, then check:

1. `sudo -v && mcr doctor` reports `no problems found`. The permission
   checks for the service home, `secrets.env`, the secure router config and
   the stdio commands print `SKIP` until a sudo timestamp exists.
2. The printed client commands add both entries, and the client shows both
   servers.
3. `mcr status` shows the bridge up.
4. `mcr list` answers through the bridge.
5. `mcr secret TEST_KEY` succeeds, and `cat` of
   `~routeruser/.config/mcp-router/secrets.env` as the human user fails.
6. A second install keeps the live secure config and the user router.
7. On a second VM, `mcr install --service-uid 470 --service-gid 471` creates
   the account with those ids, `mcr doctor` reports `routeruser has uid/gid
   470/471`, and a later `mcr install` without flags keeps them.

`mcr install` asks for confirmation and calls `sudo -v`, which needs a
terminal. Over SSH, drive it with `expect`: answer `Proceed?` with `yes` and
the sudo password prompt with the account password. A pipe fails with
`sudo: a terminal is required to read the password`.

To test an unreleased build, install the tarball from `npm pack` instead of
the release tarball.

## Releasing

See [docs/guides/releasing.md](docs/guides/releasing.md).
