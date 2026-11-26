# Operating the stack

Tasks for an installed stack: route a command, add a server, apply a change,
upgrade, and run the optional broker. The [README](../../README.md) holds the
install steps and the client entries. The [security
model](../explanation/security-model.md) holds the boundary and the known
limits.

## Check the stack

Run `mcr status`, then `mcr doctor [--deep]`. A check that needs `sudo`
prints `SKIP` until `sudo -v`. A `SKIP` does not count as a problem.

Everyday commands go through the bridge, so they fail while the bridge is
down. `mcr config --user` and a stdio `mcr add` with no secret read and write
the user router directly.

## Privileges

These commands call sudo: `mcr install`, `mcr upgrade`, `mcr install-server`,
`mcr broker install`, `mcr broker restart` and `mcr broker uninstall`. Each of
them refuses to run as root first and prints
`run <command> as the human user (it uses sudo internally)`, so the sudo they
need comes from the operator's own timestamp. A `mcr
add` for a stdio server with a secret reference calls it too. Every other
command needs no sudo, and `mcr upgrade --check` changes nothing.

A stdio entry in the secure router is executed as `routeruser`, so adding one
is equivalent to granting code execution in the service domain. Keep that
operation human-driven: use `mcr install-server`, not a hand-edited config.

## Install states

`mcr install` detects the state of the machine:

- **Fresh machine.** It creates an empty secure config and an empty user
  router.
- **Existing `mcp-compress-router` user.** It copies the human `mcp.json` into
  the service domain, moves `credentials.json` and every no-secret stdio
  server to the user router, and removes the human copies.
- **Already installed.** It keeps the live secure config and the user router
  and reinstalls the files and plists.

A later run never overwrites the live secure config, so servers added with
`mcr add` are not lost. Each router refuses to start while its config holds
no servers, so a fresh client entry fails until `mcr add` puts the first
server in place.

## Add a server

`mcr add` routes by secrets:

- An HTTP server goes to the secure router, because a URL entry cannot
  execute code.
- A stdio server with a secret reference (a bare `NAME` or a `${VAR}` value)
  goes to the secure router.
- A stdio server whose env holds only literal values goes to the user router,
  where UI servers such as a browser driver can use the visible window.

The code holds no server names: the split follows the config.

`mcr add` asks for the name, the description and the target, or takes them
as arguments:

```bash
mcr add <name> --description TEXT <url | package | path> \
  [--env NAME[=VALUE]] [--header "Name: value"]
```

The argument form never prompts and never logs in. Run `mcr login <name>`
afterwards. A value that looks like a secret is refused in argv. The URL must
start with `http://` or `https://`, ports are allowed, and userinfo
(`user:pass@`) is not.

An HTTP server that authenticates with a static header takes
`--header "Authorization: Bearer ${NAME}"` after `mcr secret <NAME>`. The
router writes the reference into the secure config and expands it at start,
so the value comes from `secrets.env` and the server needs no `mcr login`.

A stdio server with a secret reference goes through `mcr install-server`
(sudo, root-owned helper). Use a bare `--env NAME` for the reference. Run
`mcr install-server --help` for the flags.

## Manage servers

`mcr list` shows both routers. `mcr config --user` prints the user config.
`remove`, `enable`, `disable`, `tools` and `get` find the server in either
router.

`mcr login <name>` opens the authorization URL in your browser. OAuth servers
live in the secure router. `mcr logout <name>` drops their tokens.

The user router selects its config with `MCP_COMPRESS_ROUTER_HOME` rather
than `-c`. Router versions 3.2.1 and 4.0.x shadow the subcommand option.

## Apply a change

A running router keeps its config and its environment in memory. After
`mcr add`, `remove`, `enable`, `disable` or a secret change, restart the MCP
client so it starts new routers. `mcr status` prints a `pending:` line and
`mcr doctor` fails while an old router still runs. The marker then clears
itself, so a warning that stays means the client still holds the old routers.

`mcr login` and `mcr logout` need no restart: the router re-reads the
credential store on every call.

## Secrets

`mcr secret <NAME>` prompts hidden and sends the value over the socket. The
next router start picks it up. The broker reads its key per request, so the
broker needs no restart. Reserved names that would change the service
environment are rejected.

## Startup timeout

Both routers run with the [router startup timeout](#fixed-values): one
downstream server that hangs is cut off before the client's tool-list
budget, so the router answers with that server's cached tools instead of the
client marking the whole entry `failed`.

`mcr` writes no timeout block. If the client supports timeouts, add this
block to the entry and keep `catalog` above the router's startup cap:

```json
"timeout": { "startup": 60000, "catalog": 120000 }
```

## Upgrade

`mcr upgrade [--check] [--router-only]` is the one command for a live machine.
`--check` reports the CLI release and the router version and changes nothing;
`--router-only` upgrades `mcp-compress-router` alone. Otherwise `mcr` installs
a newer release of itself, lets that copy run the install, then moves the
pinned router version and refreshes the CLI, the helper, the service copy and
the launchers.

The pin lives in `~/.config/mcr/router-version`, and updates are never
automatic: the routers hold secrets. Restart the MCP client after an upgrade.

## Provider broker

The broker is optional. It serves one provider with one key. It needs an
API-key provider with a configurable `baseURL`. OAuth providers do not work.

Create the secret first with `mcr secret <NAME>`, then run:

```bash
mcr broker install --upstream URL --secret-name NAME --provider ID
```

`--upstream` is the origin, without a path. `MCR_BROKER_PROVIDER` is metadata
the broker ignores: only `mcr broker uninstall` reads it, to name the account in
the steps it prints, and a plist without it prints the account as `<provider>`.
The rest of the plist is unaffected: a plist without the provider still answers
which secret and which origin, so `mcr secret <NAME>` keeps its restart note. The
install starts the broker and prints the client steps. The OpenCode V2 block
is:

- the `providers.<id>.settings.baseURL` block in `opencode.json(c)`;
- `opencode auth logout`;
- `opencode auth login <provider> --method key` with `local-broker`;
- `opencode auth list`.

The broker works with any client that can set the provider base URL to the
[client baseURL](#fixed-values) and send a placeholder key. The broker replaces
`Authorization` and `x-api-key` with the real key on every request. In another
client, set both in that client's own configuration. The command prints the
neutral rule and the OpenCode V2 block.

`mcr` does not edit the client config or the credential store. The broker
serves one key, so several accounts of the same provider are not separated.

`mcr broker status` shows the health and the request counter. `mcr broker
restart` and `mcr broker uninstall` manage it. Uninstall stops the broker and
prints the return steps. Remove a `provider.options.baseURL` block if the
config still has one.

## Paths

The service modes of `mcr` are selected by the installed symlinks
`mcr-admin` and `router-wrapper`, or by the hidden subcommands `serve`,
`admin`, `router`, `mcp-stdio` and `user-router`. The generated `mcr-mcp` and
`mcr-user-router` launchers call the hidden subcommands.

The human launchers are generated POSIX `sh` scripts. They resolve Node from
`~/.config/mcr/node-path`, then the PATH, then the usual install locations,
because a GUI-launched agent has no shell PATH.

The user router is plain files in the human domain:

```
~/.config/mcr/user-router/mcp.json   0600, no secrets
~/.config/mcr/router-version         0600, pinned version
~/.config/mcr/node-path              0600, absolute path to the human Node
~/.config/mcr/pending-restart.json   0600, pending client restart marker
~/.local/bin/mcr-user-router         0755, Node-resolving launcher
```

## Logs and restarts

The bridge log is `~routeruser/Library/Logs/mcr-bridge.log`. The broker log
is `mcr-broker.log` in the same directory. Read them with `sudo`.

Restart the bridge with
`sudo launchctl kickstart -k system/dev.mcr.bridge`. Restart the broker with
`mcr broker restart`.

## Fixed values

| Value | Setting |
| --- | --- |
| Service account uid/gid | 450-499, default 499 |
| Broker endpoint | `127.0.0.1:8787` (`MCR_BROKER_PORT`); client baseURL `http://127.0.0.1:8787/api/v1` |
| Router startup timeout | `MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS=25000` |
| Broker request body limit | 32 MB |
| Broker upstream timeout | 120 s |

## Deep runbooks

The rotation, rollback, troubleshooting and verification runbooks live in the
repository at
[references/operations.md](../../skills/operating-mcr/references/operations.md).
The agent skill ships the same file, so the install adds no second copy.
