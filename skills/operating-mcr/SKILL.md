---
name: operating-mcr
description: Use when working with an installed mcr stack — running or troubleshooting `mcr`, the `mcp-secure`/`mcp-user` routers, the localhost provider broker, the `routeruser` service account, MCP secrets or OAuth, key rotation, router version updates, or rollback; also load before running `mcr install`, `mcr upgrade`, `mcr broker install`, or deleting secrets or backup material.
license: MIT
compatibility: macOS on Apple Silicon, zsh, sudo, Node 24+, and a stack installed from the `mcr.tgz` release asset.
metadata:
  version: "0.1.0"
  repository: "fix-parrot/mcp-secret-isolation"
---

# Operating the mcr stack

## Overview

The stack splits MCP traffic into two routers and keeps provider keys out of
the agent's account. `mcp-secure` runs as `routeruser` behind a unix-socket
bridge. `mcp-user` runs in the human account and holds no secrets. An
optional launchd broker injects the provider key into model requests. `mcr`
is the only management interface.

## Prerequisites

Check the stack first:

```bash
mcr status
mcr doctor
```

Use `~/.local/bin/mcr` when `PATH` has no `~/.local/bin`.

- If `mcr` is missing or `mcr status` fails, STOP. Tell the user to run the
  install command in [README *Quick start*](../../README.md#quick-start) as the
  human user, without `sudo`. Then read the project `README.md` before you
  act.
- If the bridge or the broker is DOWN, use the [troubleshooting
  section](references/operations.md#troubleshooting). Do not build a parallel
  setup.
- `mcr doctor` prints `SKIP` for each check that needs sudo. Run
  `sudo -v && mcr doctor` to close them. A `SKIP` is not a failure.

## Safety rules

- Never print, echo, or commit a secret. Never pass a secret in argv.
  `mcr secret <NAME>` prompts hidden; the only other write path is the hidden
  prompt inside `mcr add`.
- Run `mcr install` as the human user. Never prefix it with `sudo`.
- The service account `routeruser` gets uid/gid 499. On a machine where 499 is
  taken, a fresh install takes `--service-uid N` and `--service-gid N` from
  the [fixed values](references/operations.md#fixed-values). The account keeps
  its ids: drop the account first to change them.
- Do not edit `secrets.env`, `credentials.json`, or a router config by hand
  when `mcr` has a command: `mcr secret`, `mcr add`, `mcr remove`,
  `mcr broker install`, `mcr broker uninstall`.
- Keep the router version pinned. Never use `latest` at runtime. `mcr install`
  writes the built-in default to `~/.config/mcr/router-version` (0600) on a
  fresh machine and keeps a value that is already there. Only `mcr upgrade`
  writes another version. `mcr upgrade --check` prints the live comparison.
- Never delete a backup or an old key before the new key works.
- Do not stop the broker while the client still points at it. Use
  `mcr broker uninstall`, then remove the printed `baseURL` block.
- Read the logs with `sudo`. Do not change socket permissions or ownership.

Command privileges:

| Command | Privilege |
| --- | --- |
| `install`, `upgrade`, `install-server`, `broker install`, `broker restart`, `broker uninstall` | call `sudo`; refuse to run as root |
| `add` with a stdio server that has a secret reference | calls `sudo` |
| `doctor` | runs `sudo -n` probes; prints `SKIP` without a sudo timestamp |
| all other commands, and `upgrade --check` | no `sudo` |

## Architecture

| Component | Where | Notes |
| --- | --- | --- |
| `mcp-secure` | bridge, `routeruser` | config `/Users/routeruser/Library/Application Support/mcp-compress-router/mcp.json`; secrets `/Users/routeruser/.config/mcp-router/secrets.env` |
| `mcp-user` | human account | config `~/.config/mcr/user-router/mcp.json`; launcher `~/.local/bin/mcr-user-router` |
| provider broker | launchd `dev.mcr.broker`, `routeruser` | the [fixed values](references/operations.md#fixed-values) hold the bind address and the baseURL; the client holds a placeholder (`local-broker` in the printed steps); reads the key per request |
| bridge | launchd `dev.mcr.bridge`, root → `routeruser` | sockets `/var/run/mcr/{mcp,admin}.sock`, 0600, owner human |
| client entries | the client's own config | added by the human with the commands `mcr install` prints: `mcp-compress-router` → `~/.local/bin/mcr-mcp` and `mcp-user` → `~/.local/bin/mcr-user-router`; `mcr` does not write them |
| version pin | `~/.config/mcr/router-version` | 0600; `mcr upgrade` is the only mover |
| root helper | `/usr/local/libexec/mcr/mcr` | serves `mcr install-server` |

## Quick reference

```bash
mcr                          # status + interactive menu
mcr status                   # routers, secrets, broker
mcr doctor [--deep]          # diagnostics with fix hints
mcr list                     # servers in both routers
mcr config [--user]          # secure / user router config
mcr tools <name>             # tool list
mcr get <name>               # server entry
mcr remove <name>            # also: enable, disable
mcr logout <name>            # drop the OAuth tokens
mcr add                      # asks; secret refs go secure
mcr add <name> --description TEXT <target>
                             # the same without prompts
mcr add <name> --description TEXT <url> --header "Name: value"
                             # static header token; value is a ${VAR} ref
mcr login [name]             # OAuth; opens the browser
mcr secret <NAME>            # hidden prompt; writes secrets.env
mcr upgrade [--check] [--router-only]  # upgrade the CLI and the router
mcr broker install --upstream URL --secret-name NAME --provider ID  # secret first
mcr broker status|restart|uninstall
```

The [command privileges table](#safety-rules) lists which commands call
`sudo`, which refuse to run as root, and which need no `sudo`.

## Applying changes to a running client

A running router keeps its config and its environment in memory. After
`mcr add`, `mcr remove`, `mcr enable`, `mcr disable` or `mcr secret`, the
change reaches a client only when the client starts new routers: restart the
MCP client. `mcr status` prints a `pending:` line and `mcr doctor` fails while
an old router still runs. The marker clears itself, so a warning that stays
means the client still holds the old routers.

`mcr login` and `mcr logout` need no restart: the router re-reads the
credential store on every call. The provider broker reads its key per request,
so a broker key needs no broker restart. `mcr secret` still records a pending
client restart for every secret, including the broker key.

## Rotation

The [rotation runbook](references/operations.md#rotation-runbook) holds the
steps: record a baseline, find every consumer of the old key, back up the
service secrets root-only under `/var/backups/mcr`, create the new key, and
write it with `mcr secret`. Verify both the model path and a real tool call
after a client restart, then revoke the old key. Revoke it only when the
backup exists, `mcr doctor` is clean, no other consumer remains, and the
rollback command is ready. The same runbook holds the restore command.

## Rollback

The [rollback runbooks](references/operations.md#rollback-runbooks) hold both
procedures. The broker returns through `mcr broker uninstall`. The routers
need both client entries removed and the bridge stopped, including its plist.
There is no full-stack uninstall command and no restore script. Do not invent
one. Report the manual steps and wait for the user.

## Troubleshooting

Start with `mcr doctor` and `mcr status`. The [troubleshooting
section](references/operations.md#troubleshooting) holds the symptom table
with the log paths and the launchctl commands.

## Verification

Run the [verification
checklist](references/operations.md#verification-checklist).
Both routers and the broker must be up, `mcr doctor` must report no problems,
both routers must answer `mcr tools`, the broker counter must grow after a
model call, and the client's provider store must show only the placeholder
(`opencode auth list` in OpenCode).

## Common mistakes

| Mistake | Fix |
| --- | --- |
| running the install with `sudo` | run the release tarball as the human user, without a `sudo` prefix |
| passing `-c` to the user router | it uses `MCP_COMPRESS_ROUTER_HOME`; see [operations.md *User router fails*](references/operations.md#user-router-fails) |
| deleting a backup before verification | rotate, verify, revoke, then delete |
| hand-editing a provider key or router config | use `mcr secret` and the `mcr broker` commands |
| using `latest` at runtime | `mcr upgrade` moves the pin |
| printing a secret to debug | use `mcr secret` and `mcr config` |
| stopping the broker while the config points at it | use `mcr broker uninstall` |
| treating a doctor SKIP as a failure | it needs a sudo timestamp |
| running `mcr install` on the development machine | test on a clean macOS VM |

Read [references/operations.md](references/operations.md) when you need the
full command catalog with flags, exact paths and launchd labels, or the
step-by-step rotation, rollback, troubleshooting and verification runbooks.
