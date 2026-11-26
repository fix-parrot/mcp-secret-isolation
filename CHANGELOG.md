# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

## 0.1.0 - 2026-12-10

### Added

- `mcr install` places the pinned Node build, the `routeruser` service
  account, the unix-socket bridge, the two router launchers and an empty
  `secrets.env`.
- `mcp-secure` runs as `routeruser`, so MCP secrets stay out of the agent's
  account. `mcp-user` runs in the human domain for servers that need no
  secrets.
- The optional provider broker keeps the real provider key out of the agent
  domain: the client holds a placeholder and the broker injects the key.
- `mcr` commands: `add`, `login`, `logout`, `secret`, `list`, `config`,
  `tools`, `get`, `remove`, `enable`, `disable`, `doctor` and `upgrade`.
- `mcr doctor` checks the install, both routers, the bridge and the broker,
  with a fix hint per failed row, and names another local account that can
  use the broker. `mcr doctor --deep` probes each server.

