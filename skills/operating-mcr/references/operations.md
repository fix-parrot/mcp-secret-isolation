# mcr operations reference

Full command catalog, exact paths, launchd labels, and step-by-step runbooks
for an installed mcr stack. The project `docs/guides/operating.md` holds the
operator tasks and the facts they need, and the project `README.md` holds the
install steps. This file adds the full command catalog and the runbooks.

## Command catalog

| Command | Sudo? | Purpose |
| --- | --- | --- |
| `mcr` | no | status, then an interactive menu on a TTY |
| `mcr status` | no | router version, bridge, both routers, secrets, broker |
| `mcr doctor [--deep]` | partly; `sudo -n` probes print `SKIP` without a sudo timestamp | diagnostics with fix hints; `--deep` also probes each server with `tools` |
| `mcr list` | no | servers in both routers |
| `mcr config` | no | live secure `mcp.json`, verbatim |
| `mcr config --user` | no | user router `mcp.json` |
| `mcr tools <name>` | no | tool list; finds the server in either router |
| `mcr get <name>` | no | server entry; finds the server in either router |
| `mcr add [<name> --description TEXT <target>]` | partly | asks without arguments; with a name it never prompts and never logs in; URL or secret reference goes secure, literal-only stdio goes user; `--header` adds an HTTP header whose value is a secret reference |
| `mcr login [name]` | no | OAuth login; opens the browser |
| `mcr logout <name>` | no | drop the OAuth tokens of a secure server |
| `mcr secret [name]` | no | hidden prompt; writes `secrets.env` over the bridge |
| `mcr remove <name>` | no | remove a server and its credentials |
| `mcr enable <name>` | no | enable a server |
| `mcr disable <name>` | no | disable a server |
| `mcr install-server --name NAME --description TEXT (--npm SPEC \| --local PATH \| --command PATH)` | yes | install a stdio server into the secure router through the root helper |
| `mcr install` | yes internally | bootstrap; run as the human user, never with a sudo prefix; takes `--service-uid N` and `--service-gid N` from [Fixed values](#fixed-values) on a fresh machine |
| `mcr upgrade [--check] [--router-only]` | yes; `--check` no | install a newer CLI release, then move the pinned router version and reinstall it; `--router-only` moves the pin and reinstalls the router alone |
| `mcr broker install --upstream URL --secret-name NAME --provider ID` | yes internally | install and start the broker, then print the client baseURL block and the auth commands |
| `mcr broker status` | no | broker health, upstream, request counter |
| `mcr broker restart` | yes internally | kickstart the broker; run as the human user, it refuses to run as root |
| `mcr broker uninstall` | yes | stop the broker and print the return steps |
| `mcr --version`, `mcr --help` | no | version and command list |

Most everyday commands go through the bridge; `mcr config --user` reads the
user config file directly, and a literal-only stdio `mcr add` writes it
directly, both under `~/.config/mcr/user-router/`. Neither path needs sudo.

`mcr install-server` also takes `--entry FILE`, `--arg ARG`, `--copy PATH` and
`--env NAME[=VALUE]`. Run `mcr install-server --help` for the full list. A
bare `--env NAME` is a secret reference.

`mcr add` without arguments asks the name, the description and the target.
With a name it takes them as arguments and never prompts:
`mcr add <name> --description TEXT <url | package | path> [--env NAME[=VALUE]]`.
A bare `--env NAME` must already be stored (`mcr secret <NAME>`), and a value
that looks like a secret is refused in argv. The argument form does not log
in: run `mcr login <name>` after it. Run `mcr add --help` for the text.

An HTTP server with a static header token takes `--header "Name: value"`,
repeatable. The router writes the value verbatim and expands `${VAR}` from its
environment at start, so a token stays a reference: `mcr secret <NAME>`, then
`--header "Authorization: Bearer ${NAME}"`. `mcr add` checks that every
referenced name without a default is stored, refuses a literal secret in argv,
and skips the login hint when a header is present.

`mcr install` takes `--service-uid N` and `--service-gid N` from
[Fixed values](#fixed-values) on a fresh machine, for the case where 499 is
already taken. The account keeps its ids after the install. Run
`mcr install --help` for the text.

The broker process needs three values from its environment and has no default
for any of them: `MCR_BROKER_UPSTREAM`, `MCR_BROKER_SECRET` and `MCR_SECRETS`.
It exits 78 (`EX_CONFIG`) when one is missing. `mcr broker install` fills them
from `--upstream`, `--secret-name` and `--provider`, and refuses a missing flag
with exit 1. The port is the one default: `MCR_BROKER_PORT` sets it, and the
plist always sets it. `--upstream` is the origin: it must not hold userinfo or
a path.

## Paths

| Path | What |
| --- | --- |
| `~/.local/bin/mcr` | installed CLI |
| `~/.local/bin/mcr-mcp` | stdio launcher for the secure router (any client) |
| `~/.local/bin/mcr-user-router` | user router launcher |
| `~/.config/mcr/` | human config directory (0700) |
| `~/.config/mcr/router-version` | pinned router version (0600) |
| `~/.config/mcr/node-path` | human Node used by the launchers |
| `~/.config/mcr/pending-restart.json` | pending client restart marker: written by a config or secret change, read and cleared by `mcr status` and `mcr doctor` |
| `~/.config/mcr/user-router/mcp.json` | user router config (0600, no secrets) |
| `~/.config/opencode/opencode.json(c)` | client config (client-owned): MCP entries and the broker baseURL |
| `~/.local/share/opencode/opencode.db` | client credential store (client-owned, V2); `auth.json` next to it is legacy and unused |
| `/Users/routeruser/Library/Application Support/mcp-compress-router/mcp.json` | secure router config (0600, service-owned) |
| `/Users/routeruser/Library/Application Support/mcp-compress-router/credentials.json` | secure OAuth credentials (0600) |
| `/Users/routeruser/.config/mcp-router/secrets.env` | real secret values (0600, service-owned) |
| `/Users/routeruser/bin/mcr` | service copy of the CLI, with `mcr-admin` and `router-wrapper` symlinks |
| `/Users/routeruser/bin/broker.mjs` | installed broker (service-owned) |
| `/var/run/mcr/` | run directory (root:wheel, 0755) |
| `/var/run/mcr/mcp.sock`, `/var/run/mcr/admin.sock` | bridge sockets (0600, owner human) |
| `/Library/LaunchDaemons/dev.mcr.bridge.plist` | bridge daemon |
| `/Library/LaunchDaemons/dev.mcr.broker.plist` | broker daemon |
| `/Users/routeruser/Library/Logs/mcr-bridge.log` | bridge log (read with sudo) |
| `/Users/routeruser/Library/Logs/mcr-broker.log` | broker log (read with sudo) |
| `/usr/local/libexec/mcr/mcr` | root-owned helper for `install-server` |

## Fixed values

| Value | Setting |
| --- | --- |
| Service account uid/gid | 450-499, default 499 |
| Broker endpoint | `127.0.0.1:8787` (`MCR_BROKER_PORT`); client baseURL `http://127.0.0.1:8787/api/v1` |
| Router startup timeout | `MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS=25000` |
| Broker request body limit | 32 MB |
| Broker upstream timeout | 120 s |

## Launchd

```bash
# bridge
sudo launchctl print system/dev.mcr.bridge
sudo launchctl kickstart -k system/dev.mcr.bridge

# broker
launchctl print system/dev.mcr.broker
mcr broker restart
```

The bridge starts as root, binds the sockets, hands them to the human user and
drops to `routeruser`. The broker runs as `routeruser` through `UserName` in
its plist, with `RunAtLoad`, `KeepAlive` and `ThrottleInterval 5`.

## Version pin and upgrade

`mcr install` writes its built-in default to
`~/.config/mcr/router-version` (0600) on a fresh machine, and a later install
keeps the value already there. The secure install reads the pin, and the user
launcher reads it at runtime. `mcr upgrade` is the only command that writes
another version.

```bash
mcr upgrade --check        # print the CLI release and the router comparison
mcr upgrade                # install a newer CLI, then move the pin
mcr upgrade --router-only  # move the pin and reinstall the router alone
```

`mcr upgrade` is one command for a live machine. It installs a newer release of
`mcr` first and lets that copy run the install, then resolves npm `latest` for
the router, prints the compare link, installs the new version under
`routeruser`, verifies `--version`, writes the pin, and refreshes the installed
CLI, the helper, the service copy and the launchers. `--router-only` asks npm
instead of the release and runs just the router half. The pin is written either
way: without the service stack there is nothing to reinstall, but the user
launcher still reads the recorded version at its next start. The launcher reads
the pin at runtime, so it needs no rewrite. The reinstall step runs only when
the stack is installed. The runtime never uses `latest`.

Run `mcr install` only to bootstrap a machine or to repair what `mcr doctor`
reports. Restart the MCP client after an upgrade (OpenChamber, Claude Code, or
whichever client starts the routers). A missing release is not an
error: before the first tag, `mcr upgrade` reports `release not reachable` and
still asks npm for the router version; the pin moves only when npm reports a
newer one.

## Provider broker

- File `broker/broker.mjs`, installed to `/Users/routeruser/bin/broker.mjs`.
- Plist `/Library/LaunchDaemons/dev.mcr.broker.plist` with `UserName=routeruser`
  and the environment `MCR_BROKER_PORT`, `MCR_BROKER_UPSTREAM`,
  `MCR_BROKER_SECRET`, `MCR_BROKER_PROVIDER`, `MCR_SECRETS` and `HOME`. The
  install flags fill the upstream, the secret name and the provider id;
  `MCR_SECRETS` is derived from the service config directory.
  `MCR_BROKER_PROVIDER` is metadata the broker ignores: only `mcr broker
  uninstall` reads it, for the account name in the steps it prints (a plist
  without it prints `<provider>`), and a plist without it still answers which
  secret and which origin, so `mcr secret <NAME>` keeps its restart note.
- The printed steps give the rule for any client, then the OpenCode V2 block:
  `providers.<id>.settings.baseURL` must equal the client baseURL in
  [Fixed values](#fixed-values), and the provider credential is the placeholder
  (`local-broker`). Another client sets the base URL and a placeholder key in
  its own configuration.
- Isolation holds only while the client holds the placeholder, not the real
  key; see
  [the security model](../../../docs/explanation/security-model.md).
- The broker replaces `Authorization` and `x-api-key` with the real key,
  forwards paths under `/api/v1/`, streams SSE, and strips hop-by-hop and
  encoding headers. It logs one startup line, and a failure line with method,
  path and status for a `413`; an upstream error or timeout logs the error name
  instead of the status, and a successful request logs nothing. `/healthz`
  reports key availability and a request counter.
- The key is read per request. `mcr secret <NAME>` takes effect without a broker
  restart. The routers still keep the old value in memory. See [A change does
  not reach the client](#a-change-does-not-reach-the-client).
- `mcr broker install` waits for health. When the broker does not answer, it
  stops the broker, prints the client steps and exits non-zero. One model call
  after the fix proves the broker path.
- `mcr broker uninstall` stops the broker and prints the return steps. The
  broker file stays under `routeruser`.
- Limits: a request body above the [Fixed values](#fixed-values) limit gets
  `413`, and an upstream that does not answer in time gets `504`.
- The broker binds `127.0.0.1` only. Any local process can use it, and so can
  every other human account on the machine; `mcr doctor` names them. See
  [the security model](../../../docs/explanation/security-model.md) for the
  accepted capability abuse.

## Rotation runbook

1. Record a baseline. This is what "works" means before the change:

   ```bash
   mcr broker status          # request counter
   mcr tools <secure-server>  # discovery
   ```

   Also make one real tool call through the broker.

2. Find every consumer of the old key before you revoke it:

   ```bash
   env | grep -q '^<NAME>=' && echo present || echo absent
   opencode auth list
   grep -rIl '<NAME>' ~/Projects ~/.config 2>/dev/null
   ```

   Expected: `env` reports absent, the client's provider store shows only the
   placeholder for the provider (`opencode auth list` in OpenCode), and the
   file list holds only docs and the
   stack. A provider
   entry whose `key` is a real key is the leak to look for. If another project,
   a local `.env`, or CI uses the same key, revoking it breaks them. Decide
   first.

3. Back up the service secrets root-only:

   ```bash
   sudo mkdir -p /var/backups/mcr
   sudo install -m 600 -o root -g wheel \
     /Users/routeruser/.config/mcp-router/secrets.env \
     "/var/backups/mcr/secrets.env.$(date +%Y%m%d-%H%M%S)"
   sudo ls -l /var/backups/mcr
   ```

4. Create the new key in the provider UI. Do not revoke the old key yet.

5. Write the new value with hidden prompts:

   ```bash
   mcr secret <NAME>
   ```

6. Verify both paths. `mcr tools` proves discovery only, so make a real call:

   ```bash
   mcr tools <secure-server>
   mcr broker status      # the counter grows after a model call
   sudo tail -100 /Users/routeruser/Library/Logs/mcr-broker.log
   sudo tail -100 /Users/routeruser/Library/Logs/mcr-bridge.log
   ```

   No 401 or 403 from the upstream. Restart the MCP client (OpenChamber,
   Claude Code, or whichever client starts the routers) so the router
   processes re-read `secrets.env`. See [A change does not reach the
   client](#a-change-does-not-reach-the-client). Repeat the model call and the
   real tool call. The broker needs no restart.

7. Revoke the old key only when all of these hold:

   - the root-only backup exists with mode `600 root:wheel`;
   - `mcr status` and `mcr doctor` are clean;
   - after a full MCP client restart (OpenChamber, Claude Code, or whichever
     client starts the routers) a model call works and the broker counter
     grows;
   - a real tool call works and the logs have no 401 or 403;
   - no other consumer of the old key remains;
   - the rollback command is ready.

8. Revoke the old key in the provider UI, then delete the backup and the old
   caches:

   ```bash
   sudo rm -f /var/backups/mcr/secrets.env.<timestamp>
   ```

9. Run `sudo -v && mcr doctor` one more time.

If a new key fails, restore the backup. The old key must still be valid.
Restart the MCP client (OpenChamber, Claude Code, or whichever client starts
the routers) after the restore. See [A change does not reach the
client](#a-change-does-not-reach-the-client).

```bash
sudo install -m 600 -o routeruser -g routeruser \
  /var/backups/mcr/secrets.env.<timestamp> \
  /Users/routeruser/.config/mcp-router/secrets.env
```

## Rollback runbooks

### Provider broker

```bash
mcr broker uninstall
```

It stops and removes the broker plist, then prints the return steps: remove
the `baseURL` block and sign in with the real key
(`opencode auth login <provider> --method key`). The broker file stays under
`routeruser` and can be installed again.

### Routers

1. Remove both client entries with the client's own command. `mcr` wrote
   nothing there, so there is no backup to restore.
2. Stop the bridge:

   ```bash
   sudo launchctl bootout system/dev.mcr.bridge
   sudo rm -f /Library/LaunchDaemons/dev.mcr.bridge.plist
   ```

3. The secure config and the human config stay in place. Remove them by hand
   only if the user asks.

There is no full-stack uninstall command and no restore script. Do not
improvise one. Report the manual steps and wait for the user.

## Troubleshooting

### Bridge unreachable

```bash
mcr doctor
sudo launchctl print system/dev.mcr.bridge
sudo launchctl kickstart -k system/dev.mcr.bridge
sudo tail -100 /Users/routeruser/Library/Logs/mcr-bridge.log
```

Check that `/var/run/mcr` exists, that both sockets are 0600 and owned by the
human user, and that the plist is installed. The bridge recreates the run
directory at start when it is absent, with the install owner and mode. Read the
log for a `bridge: ...` line when the bridge stays down. Do not recreate the
bridge by hand.

### The MCP entry fails with "Connection closed"

The router refuses to start while its config holds no servers, and the log says
`Configuration contains no downstream MCP servers`. On a fresh install both
`mcr` entries fail until `mcr add` puts the first server in place. This is not a
bridge fault:

```bash
mcr list
mcr add
```

### A change does not reach the client

A router reads its config once at start, and its environment is fixed when the
process starts. After `mcr add`, `mcr remove`, `mcr enable`, `mcr disable` or
`mcr secret`, restart the MCP client. `mcr status` prints a `pending:` line and
`mcr doctor` fails while an old router still runs; the marker clears
itself, so a warning that stays means the old routers are still running.
`mcr login` and `mcr logout` need no restart.

### An MCP entry shows `failed`

The client gives up on the tool list after 30 s by default, and the router
bounds every downstream server's own startup at the [router startup
timeout](#fixed-values), which `mcr` sets. A downstream server that hangs,
typically an HTTP server behind a CDN, is therefore cut off below that budget,
and the router answers with the server's cached tools. A `failed` entry means
the router itself could not answer:

```bash
mcr doctor
mcr list
mcr tools <name>
sudo tail -100 /Users/routeruser/Library/Logs/mcr-bridge.log
```

- `Failed to connect to server "<name>" (no cache)` in the log: the server has
  never connected, so there is no cached tool list to fall back on. The router
  exits and the entry fails. Fix that one server (`mcr login <name>`, the URL,
  the token in `secrets.env`); the rest of the config is healthy.
- `Server "<name>" failed (unavailable) — using N cached tools`: the fallback
  worked and only that server's tools are stale.
- `Request timed out` with no router line: the client's own budget expired.
  `mcr` writes no timeout block. If the client supports timeouts, add
  `"timeout": { "startup": 60000, "catalog": 120000 }` to the entry and keep
  `"catalog"` above the router's startup cap.

Each OpenCode directory opens its own router process, and every process starts
all downstream servers. Many open directories therefore multiply the startup
work; `mcr list` after a restart shows whether the stack itself is healthy.

### The client config is not touched

`mcr` neither reads nor writes `opencode.json(c)`. OpenCode V1 is unsupported.
Add both entries with the client's own command or with the JSON block in
[README *Client setup*](../../../README.md#client-setup). `mcr install` prints
the commands for the clients it finds on `PATH`.

### Broker unreachable

```bash
mcr broker status
mcr broker restart
sudo tail -100 /Users/routeruser/Library/Logs/mcr-broker.log
```

If the broker cannot become healthy (missing key, port taken), the provider
path is broken. Roll back with `mcr broker uninstall`. Do not leave the
baseURL pointing at a dead port.

### Model calls fail after the broker install

```bash
mcr doctor
mcr broker status
```

`mcr doctor` checks that the plist exists and that the health endpoint
answers. The client block and the credential are outside the doctor. If the
broker is down or the key is unavailable, run `mcr broker uninstall`, follow
its steps, and use the direct provider until the broker works.

### OAuth server 401

```bash
mcr login <name>
mcr tools <name>
```

Credentials live in the secure router `credentials.json`. Do not edit or
delete them by hand. A provider can revoke a token server-side, and then the
server needs a fresh `mcr login`.

### User router fails

```bash
mcr list
mcr tools <name>
~/.local/bin/mcr-user-router list
```

The config is `~/.config/mcr/user-router/mcp.json` (0600, no secrets). The
launcher selects it with `MCP_COMPRESS_ROUTER_HOME`. Do not switch to `-c`:
3.2.1 and 4.0.x shadow the subcommand option. Restart the MCP client after a
config change. See [A change does not reach the
client](#a-change-does-not-reach-the-client).

### Version mismatch

```bash
mcr upgrade --check
sudo -v && mcr doctor
mcr upgrade
```

`mcr doctor` compares the secure installed router version with the pin and
prints the fix hint.

### Install or service refusals

- `mcr install` stops with "run as the human user": the command runs as root.
  Run it from the human account without a `sudo` prefix.
- `mcr secret <NAME>` rejects the name: the name would change the service
  environment. Choose another name.
- `mcr add` rejects a URL: userinfo (`user:pass@`) is not allowed.

## Verification checklist

```bash
mcr status
mcr doctor
mcr broker status
mcr tools <secure-server>
mcr tools <user-server>
```

- Both routers and the broker are running.
- `mcr doctor` reports no problems. Without sudo it prints SKIPs.
- The client's provider store shows only the placeholder for the provider
  (`opencode auth list` in OpenCode), and `env` has no provider key.
- The `mcr broker status` request counter grows after a model call.
- `ps -u routeruser` shows the bridge and the broker, and a cross-user
  `ps eww` does not expose their environment.

Re-check `mcr status` and `mcr doctor` before you trust an older snapshot.
