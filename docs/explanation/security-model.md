# Security model

What the boundary protects, what it does not, and what `mcr doctor` checks.
[Operating the stack](../guides/operating.md) holds the commands.

- `routeruser` is a hidden, non-admin, shell-less user with uid/gid 499.
  Human accounts start at 501, so 499 is the top of the macOS system range.
  The installer sets no password and never passes one to `dscl`.
  A fresh install on a machine where 499 is taken takes `--service-uid N`
  and `--service-gid N` from the [fixed
  values](../guides/operating.md#fixed-values).
  An installed account keeps the ids it already has.
- `mcp-user` runs as the human user and never receives a secret. The first
  `mcr install` moves every stdio server with no secret — no `${VAR}`
  reference and no literal value — out of the migrated config. `mcr add`
  sends any server with a secret reference to the secure router.
- The optional broker keeps the provider key out of the agent domain: the
  client holds a placeholder (`local-broker` in the printed steps), and a
  launchd broker under `routeruser` injects the real key from `secrets.env`
  into requests to the configured upstream. The broker binds `127.0.0.1`
  only. Any local process can use it, and so can every other human account
  on the machine. The agent can send requests through it and can use the
  router and its tools, but cannot read the key. This is capability abuse,
  and it is accepted. It is the residual risk. The broker
  works with any client that can point the provider base URL at the local
  broker and send a placeholder key. Isolation holds only while the client
  holds the placeholder, not the real key. In OpenCode, a
  skipped `opencode auth logout` or a later `opencode auth login` with a real
  key leaves no isolation, and `opencode auth list` shows the real key. In
  another client, check that client's own provider entry. A key that ever sat
  there is exposed. Rotate it.
- The service home is 0700. Secrets live in
  `~routeruser/.config/mcp-router/secrets.env` (0600) and in the router's own
  config dir (0600).
- The client talks to the router through a unix-socket bridge. Sockets are
  0600 and owned by the human user. Only that user can connect. `/var/run/mcr`
  itself is root-owned, so the service user cannot replace the sockets. Node
  on macOS has no peer-credential API, so the socket mode is the admission
  check.
- The bridge daemon is started by launchd as root, binds both sockets,
  chowns them to the human user and **drops privileges to `routeruser`
  before serving any connection**. A connection that arrives during
  startup stays paused until the drop completes. It never serves as root.
- Admin commands are validated server-side by the admin mode of the same
  program. The only server-add path through the bridge is an HTTP entry
  (adding a URL cannot execute code). The bridge can also remove, enable and
  disable a server and write a secret. Stdio entries are executed as the
  service user, so they are installed only through the privileged path below.
- After the first `mcr install`, privileged code runs from a root-owned copy
  in `/usr/local/libexec/mcr`, so the agent's user cannot tamper with it.
  `mcr install-server` starts it with the human Node explicitly, so sudo does
  not need Node on its PATH.
- No sshd and no sudoers rules. Without sudo, the only channel into the
  service user is the bridge with its fixed entry points. The privileged
  install and upgrade steps reach it through `sudo -u routeruser`.
- `mcr secret` prompts hidden and sends the value over the 0600 socket, so
  the value stays out of argv and shell history.
  `mcr install-server --env NAME=VALUE` takes a literal value in argv and
  rejects only values that match the secret patterns. Use a bare
  `--env NAME` for anything sensitive. Names that would change how the
  service router starts (`PATH`, `NODE_OPTIONS`, `MCP_COMPRESS_ROUTER_HOME`
  and similar) are rejected.
- `mcr install` copies `credentials.json` into the service home and then
  removes the human copy. `mcr doctor` checks that the human copy is absent
  and that the human `mcp.json` holds no literal secrets. That check is a
  pattern list. [Known limits](#known-limits) states what it can miss.

## Known limits

- The macOS Keychain is not used for the service user, because a headless
  unlock is a circular problem. 0600 files inside the boundary are the
  storage.
- Root or sudo on the machine defeats any of this. The admin password is the
  real master secret. The model assumes `sudo` asks for a password the
  agent does not know. `sudo -u` needs no password, so a `NOPASSWD` rule
  for the human account gives the agent the admin path.
- The agent can still *use* the router and its tools. The agent cannot read
  the secrets.
- The admin socket belongs to the human user, so every process in the
  human domain, the agent included, can call the admin commands: remove a
  server, add an HTTP entry, and write a secret. The service side
  validates names and values. The agent can overwrite a secret, not read
  one.
- The broker port is reachable from every uid on the machine. A second
  account can spend the provider key through it, but cannot read it, and
  `mcr doctor` names such an account. The port stays open because macOS gives
  a TCP listener no supported way to learn the caller's uid, and closing it
  would take a root rule or a root process, which the model does not keep.
  Use one account per Mac, or a key with a spend limit.
- The literal-secret check is the pattern list in `SECRET_VALUE_RE`
  (`sk-`, `eyJ`, `ghp_`, long hex, and similar). A token outside the
  patterns passes `mcr doctor`. Keep any value that could be secret
  behind a bare `--env NAME` reference.
- The release channel is a trust boundary. `mcr upgrade` installs the
  GitHub release tarball and `mcp-compress-router` from npm over HTTPS,
  without a checksum or a signature. The pinned Node tarball carries a
  pinned SHA256.
- The user router config is human-owned and therefore agent-writable. It
  must never hold secrets. `mcr doctor` checks for `${VAR}` references.
- The bridge executes the pinned Node and the router package
  from `/Users/routeruser`, which `routeruser` can write. A malicious router
  package would run as `routeruser` and could read the service secrets. This
  is the current state and is not fixed.
