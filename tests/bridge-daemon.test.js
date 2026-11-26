"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const path = require("node:path");

const { CLI, adminExchange, runChild, tempDir, withBridge, writeShellStub } = require("./helpers");
const { closeServer, definedEnv, loggedCalls, mcrEnv } = require("./support");

// The MCP transport, which no other file starts: the daemon's router child here is a stub that
// echoes its stdin, so a reply can only come from the pipe the bridge wires across.

// The child runs `mcr mcp-stdio` and every wait is bounded on its own: a bridge that never answers
// keeps the socket open, and a child that outlives the bound is killed, so its status is null and
// the row is red rather than the suite hung. It is spawned, not run synchronously, because the
// hang-up row's socket is answered by this process and a spawnSync would starve it.
const CHILD_BOUND_MS = 5000;

function runMcpStdio(t, env, input = "ping\n") {
  return runChild(t, [CLI, "mcp-stdio"], {
    env: definedEnv(env),
    input,
    ignoreStdinError: true,
    killAfterMs: CHILD_BOUND_MS,
  });
}

// The bridge with a router child that echoes: what comes back on the MCP socket travelled the
// daemon's pipe in both directions, and the stub's log is the argv the daemon handed it.
function withEchoRouter(t, fn) {
  const { dir, log } = writeShellStub(t, "echo-router", ["exec cat"]);
  return withBridge(t, (bridge) => fn({ ...bridge, routerLog: log }), {
    serviceNode: path.join(dir, "echo-router"),
  });
}

test("the bridge pipes an MCP connection through the router child", async (t) => {
  await withEchoRouter(t, async ({ mcpPath, routerLog }) => {
    assert.equal(await adminExchange(mcpPath, "ping\n", CHILD_BOUND_MS), "ping\n");
    // bindSockets' wiring, read from the argv of every child the daemon started for an MCP
    // connection: the service copy in the router mode, never the admin handler. The fixture's
    // readiness check opens one connection of its own, so this pins the set and not a count.
    assert.deepEqual([...new Set(loggedCalls(routerLog))], [`${CLI} router`]);
  });
});

test("mcp-stdio pipes the client's stdin to the bridge and the reply to stdout", async (t) => {
  await withEchoRouter(t, async ({ env, mcpPath }) => {
    const result = await runMcpStdio(t, { ...env, MCR_RUN_DIR: path.dirname(mcpPath) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "ping\n");
  });
});

// The two ways the pipe ends without a reply, which the rows above cannot reach: no socket to
// connect to, and a peer that hangs up while the client is still writing. Both must be a failure
// exit, so an MCP client never reads a clean close from a bridge that is not there.
test("mcp-stdio reports the failure when no bridge listens on the MCP socket", async (t) => {
  const result = await runMcpStdio(t, mcrEnv({ MCR_RUN_DIR: tempDir(t) }));
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^bridge: connect ENOENT .*mcp\.sock$/m);
});

// A request no bridge takes: 1 MB the client cannot finish writing before the peer goes away, so
// the only thing it can see is the reset, never the clean end a short request gets.
const UNANSWERABLE_REQUEST = "ping\n".repeat(200_000);

test("mcp-stdio reports the failure when the bridge hangs up mid-request", async (t) => {
  const dir = tempDir(t);
  const server = net.createServer((sock) => {
    // The peer never reads and hangs up on a timer, so the client has its listeners armed before
    // the hang-up and bytes it wrote still sit unread: a reset, not a half-closed stream.
    setTimeout(() => sock.destroy(), 500);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.join(dir, "mcp.sock"), resolve);
  });
  t.after(() => closeServer(server));

  const result = await runMcpStdio(t, mcrEnv({ MCR_RUN_DIR: dir }), UNANSWERABLE_REQUEST);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
});
