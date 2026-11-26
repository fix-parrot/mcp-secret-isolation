# mcp-secret-isolation

Keeps MCP credentials out of the coding agent's account on macOS. Two routers
plus an optional broker:

- **mcp-secure** runs as a dedicated macOS service user (`routeruser`), so
  MCP secrets (API keys and OAuth tokens) live in a domain the agent's user
  cannot read — no `ps eww`, no files in the human home.
- **mcp-user** runs in the human domain and holds only servers that need no
  secrets. `playwright` is the standard example: its headed browser must be
  visible, so captchas can be solved.
- **provider broker** (optional) keeps the real provider key out of the agent
  domain: the client holds a placeholder and a localhost broker injects the
  real key.

The two routers are instances of
[`mcp-compress-router`](https://github.com/ameshkov/mcp-compress-router).
`mcr` adds the service account, the unix-socket bridge and the optional
broker.

One command: **`mcr`**. Each release carries the install tarball
`mcr.tgz`.

The namespace is `mcr`: the human config lives in `~/.config/mcr`, and the
launchd labels are `dev.mcr.bridge` and `dev.mcr.broker`. The router config
namespace `mcp-compress-router` belongs to the upstream package and stays.

## Requirements

- macOS on Apple Silicon (the pinned Node build is `darwin-arm64`).
- Node 24 or newer on the human account.
- A human account with sudo rights.
- Any client that starts a stdio MCP server: OpenCode V2 or OpenChamber,
  Claude Code, Codex, VS Code, Cursor, and others.

`mcr` does not edit client configuration. `mcr install` prints the commands
for the clients it finds; add both entries with them. Section
[Client setup](#client-setup) lists the commands.

No existing `mcp-compress-router` config is required. `mcr install` accepts
a fresh machine and a machine that already uses `mcp-compress-router`.

## Quick start

```bash
npx -y https://github.com/fix-parrot/mcp-secret-isolation/releases/latest/download/mcr.tgz install
export PATH="$HOME/.local/bin:$PATH"   # if ~/.local/bin is not in PATH
mcr secret PROVIDER_API_KEY
```

`mcr install` prints the client commands. Add both entries before you use the
routers; the client starts the launchers with no arguments.

`npx` runs the release tarball from its cache, and `mcr install` copies the
CLI to `~/.local/bin`. The broker travels in the same tarball. The `export`
line adds that directory to `PATH` for the current shell. The `mcr` CLI is
not published to npm; `mcr install` does fetch the `mcp-compress-router`
package from the npm registry.

To install a pinned version, use the versioned asset in place of `mcr.tgz`:
`.../releases/download/vX.Y.Z/fix-parrot-mcr-X.Y.Z.tgz`.

Then use:

```bash
mcr                    # status + interactive menu
mcr add                # add a server (URL / npm / local; asks without flags)
mcr login [name]       # OAuth login (the browser opens)
mcr logout <name>      # drop a server's OAuth tokens
mcr secret [name]      # set or update a secret (hidden prompt)
mcr doctor             # diagnostics with fix hints
mcr list               # list servers in both routers
mcr config [--user]    # print a router config
mcr tools <name>       # list a server's tools
mcr get <name>         # print a server entry
mcr remove <name>      # also: mcr enable <name>, mcr disable <name>
mcr upgrade [--check] [--router-only]  # upgrade the CLI and the router
mcr --version          # print the installed version
```

`mcr install` creates an empty `secrets.env`; fill it with `mcr secret <NAME>`
before you use a router that needs the secret. [Operating the
stack](docs/guides/operating.md) covers the first server, the routing rules
and the restart marker.

## Client setup

`mcr` writes nothing into the client. Add both entries with the client's own
command, or with the JSON block for a client without one.

| Client | Command for each entry |
| --- | --- |
| OpenCode / OpenChamber | `opencode mcp add mcp-compress-router --global -- ~/.local/bin/mcr-mcp` |
| Claude Code | `claude mcp add mcp-compress-router --scope user -- ~/.local/bin/mcr-mcp` |
| Codex | `codex mcp add mcp-compress-router -- ~/.local/bin/mcr-mcp` |
| VS Code, Cursor, others | JSON block below |

Run the same command with `mcp-user` and `~/.local/bin/mcr-user-router` for the
second entry.

```json
{
  "mcpServers": {
    "mcp-compress-router": { "command": "/Users/<you>/.local/bin/mcr-mcp", "args": [] },
    "mcp-user": { "command": "/Users/<you>/.local/bin/mcr-user-router", "args": [] }
  }
}
```

VS Code uses its own shape:

```json
{
  "servers": {
    "mcp-compress-router": { "type": "stdio", "command": "/Users/<you>/.local/bin/mcr-mcp", "args": [] },
    "mcp-user": { "type": "stdio", "command": "/Users/<you>/.local/bin/mcr-user-router", "args": [] }
  }
}
```

`code --add-mcp` exists in some VS Code builds but not in every CLI, so edit the
config file. Use the full launcher paths: a GUI-launched client has no shell
`PATH`.

The entry names `mcp-compress-router` and `mcp-user` and the launcher paths are
a contract. `mcr upgrade` does not change them. Start a new session after you
add the entries. If `opencode mcp list` shows the old state, run
`opencode service restart`.

## Security model

`routeruser` is a hidden, non-admin, shell-less user. The agent's user cannot
read the service home, `secrets.env` or the OAuth credentials. The bridge
serves every connection as `routeruser`, never as root. `mcp-user` runs in
the human domain and holds no secret.

The optional broker keeps the provider key out of the agent domain: the
agent can send requests through the broker, but it cannot read the key.
Another local account can use the broker too. This is accepted capability
abuse, and it is the residual risk. The broker works with any client that
can point the provider base URL at the local broker and send a placeholder
key. Isolation holds only while the client holds the placeholder, not the
real key. The printed steps use `local-broker`. In OpenCode,
`opencode auth list` must show only `local-broker`. In another client, check
that client's own provider entry. A key that ever sat in the client store is
exposed: rotate it.

Root or sudo on the machine defeats any of this. The model assumes `sudo`
asks for a password the agent does not know.

[Security model](docs/explanation/security-model.md) holds the full boundary,
the known limits and the checks `mcr doctor` runs.

## Agent skill

The repository carries the agent skill `operating-mcr` for an installed stack:
the `mcr` commands, both routers, the broker, rotation and rollback.

```bash
npx -y skills add fix-parrot/mcp-secret-isolation \
  --skill operating-mcr -g --agent universal -y
```

It installs into `~/.agents/skills`, which OpenCode, Codex and Copilot read;
check with `npx -y skills list -g`. The install follows the default branch, so
add `#v<version>` to pin the release that carries the same `metadata.version`
as `package.json`.

## Documentation

- [Operating the stack](docs/guides/operating.md): command routing, install
  states, restart rules, the broker, paths and fixed values.
- [Security model](docs/explanation/security-model.md): the boundary, the
  known limits and what `mcr doctor` checks.
- [DEVELOPMENT.md](DEVELOPMENT.md): setup, the checks, the source tree and
  the clean-VM checklist.
- [docs/guides/releasing.md](docs/guides/releasing.md): cut a release.

## License

MIT. See `LICENSE`.
