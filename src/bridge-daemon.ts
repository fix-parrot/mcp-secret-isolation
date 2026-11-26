/** The bridge daemon: the privileged socket server, child plumbing and the
 * mcp-stdio front end; the client and admin sides live in bridge-client.ts and bridge-admin.ts. */

"use strict";

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import type { Readable, Writable } from "node:stream";

import {
  BRIDGE_ENV,
  EXIT_FAILURE,
  EXIT_UNAVAILABLE,
  latch,
  messageOf,
  parseUint,
} from "./core";
import {
  CHAIN_FIX_HINT,
  RUN_DIR_MODE,
  RUN_DIR_OWNER,
  SERVICE_HOME_ENV,
  SERVICE_ROUTER_MODE,
  adminSock,
  isGroupOrOtherWritable,
  mcpSock,
  runDir,
  serviceMcrPath,
  serviceNodePath,
} from "./paths";
import { formatExitTrailer } from "./bridge-protocol";

const BRIDGE_MAX_REQUEST = 1024 * 1024;
const INVALID_REQUEST = "mcr: invalid request\n";
const FAILED_START = "mcr: failed to start command\n";

// Every daemon diagnostic, mcp-stdio included, lands on stderr with one prefix, so bridge and client logs share a marker.
function bridgeWarn(message: string): void {
  process.stderr.write(`bridge: ${message}\n`);
}

type BridgeIds = {
  clientUid: number;
  clientGid: number;
  serviceUid: number;
  serviceGid: number;
};

// One id from the root-owned plist; a negative id would reach chown and setgid as "do not change", so only non-negative integers pass.
function readBridgeId(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    bridgeWarn(`invalid or missing id: ${name} is not set`);
    return null;
  }
  const id = parseUint(raw);
  if (id === null) {
    bridgeWarn(`invalid or missing id: ${name} must be a non-negative integer`);
    return null;
  }
  return id;
}

export function bridgeIds(): BridgeIds | null {
  const clientUid = readBridgeId(BRIDGE_ENV.clientUid);
  const clientGid = readBridgeId(BRIDGE_ENV.clientGid);
  const serviceUid = readBridgeId(BRIDGE_ENV.serviceUid);
  const serviceGid = readBridgeId(BRIDGE_ENV.serviceGid);
  if (
    clientUid === null ||
    clientGid === null ||
    serviceUid === null ||
    serviceGid === null
  ) {
    return null;
  }
  return { clientUid, clientGid, serviceUid, serviceGid };
}

// A stream whose peer goes away reports EPIPE or ECONNRESET; every stream here treats that as a
// normal close. One arming per stream: the same socket passes through several helpers.
const ARMED_STREAMS = new WeakSet<NodeJS.EventEmitter>();

function ignoreStreamErrors(
  ...streams: Array<NodeJS.EventEmitter | null | undefined>
): void {
  for (const stream of new Set(streams)) {
    if (!stream || ARMED_STREAMS.has(stream)) continue;
    ARMED_STREAMS.add(stream);
    stream.on("error", () => {});
  }
}

// One child pipeline: spawn the child and report a failure once through the caller's latch; a null `onStderr` sends the
// child's stderr to the daemon log, and `onChildClose` runs only for a child that started.
function spawnChild(
  args: string[],
  onStderr: ((data: Buffer | string) => void) | null,
  failed: ReturnType<typeof latch>,
  onChildClose: (child: ChildProcess, code: number | null) => void,
): { child: ChildProcess; input: Writable; output: Readable } | null {
  let child: ChildProcess;
  try {
    child = spawn(serviceNodePath(), [serviceMcrPath(), ...args], {
      cwd: runDir(),
      stdio: ["pipe", "pipe", onStderr ? "pipe" : "inherit"],
    });
  } catch {
    failed.fire();
    return null;
  }
  child.on("error", () => failed.fire());
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout || (onStderr !== null && !stderr)) {
    child.kill();
    failed.fire();
    return null;
  }
  ignoreStreamErrors(stdin, stdout, stderr);
  if (onStderr !== null && stderr) stderr.on("data", onStderr);
  child.on("close", (code) => onChildClose(child, code));
  return { child, input: stdin, output: stdout };
}

// Two ends wired across each other: the client's bytes reach the service and
// back; a stream error is a normal close, and neither end is ended by the other.
function crossPipe(
  clientIn: Readable,
  clientOut: Writable,
  serviceIn: Writable,
  serviceOut: Readable,
): void {
  ignoreStreamErrors(clientIn, clientOut, serviceIn, serviceOut);
  clientIn.pipe(serviceIn);
  serviceOut.pipe(clientOut, { end: false });
}

// Escalate a child that ignores its closed input: SIGTERM, then SIGKILL; the liveness test keeps a signal away from an exited process.
function scheduleStop(child: ChildProcess): () => void {
  const kill = (delayMs: number, signal: NodeJS.Signals): NodeJS.Timeout =>
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    }, delayMs);
  const timers = [kill(1000, "SIGTERM"), kill(3000, "SIGKILL")];
  return () => {
    for (const timer of timers) clearTimeout(timer);
  };
}

// One router process per MCP connection; its startup errors go to the daemon's stderr (mcr-bridge.log), not the client's protocol stream.
function handleMcpConnection(socket: net.Socket): void {
  const failed = latch(() => socket.destroy());
  const pipes = spawnChild([SERVICE_ROUTER_MODE], null, failed, () => {
    socket.removeListener("end", stopChild);
    socket.removeListener("close", stopChild);
    cancelStop?.();
    socket.destroy();
  });
  if (!pipes) return;
  const { child, input: childIn, output: childOut } = pipes;
  crossPipe(socket, socket, childIn, childOut);

  // Stop a child that outlives its socket: close its input, then SIGTERM and SIGKILL; its own exit cancels the timers.
  let cancelStop: (() => void) | null = null;
  const stopChild = (): void => {
    if (failed.hit || cancelStop !== null) return;
    childIn.end();
    cancelStop = scheduleStop(child);
  };
  socket.once("end", stopChild);
  socket.once("close", stopChild);
}

function adminRefuse(socket: net.Socket, text: string): void {
  if (socket.destroyed) return;
  socket.end(text);
}

function startAdminChild(socket: net.Socket, args: string[], rest: Buffer): void {
  const failed = latch(() =>
    adminRefuse(socket, `${FAILED_START}${formatExitTrailer(EXIT_FAILURE)}`),
  );
  // The child's stderr and the exit trailer share one guarded writer; a closed socket drops both.
  const emit = (data: Buffer | string): void => {
    if (socket.destroyed || socket.writableEnded) return;
    socket.write(data);
  };
  // A child that never started answered with the failure line, so its close adds no trailer.
  const pipes = spawnChild(["admin", ...args], emit, failed, (child, code) => {
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      if (stream && !stream.destroyed) stream.destroy();
    }
    if (failed.hit) return;
    emit(formatExitTrailer(code === null ? EXIT_FAILURE : code));
    if (!socket.destroyed) socket.end();
  });
  if (!pipes) return;

  if (rest.length > 0) {
    try {
      pipes.input.write(rest);
    } catch {
      // The child may have exited already; its output still gets pumped.
    }
  }
  crossPipe(socket, socket, pipes.input, pipes.output);
  if (socket.readableEnded) pipes.input.end();
}

// One admin request from the buffer: the JSON line and the stdin after it.
// Undefined until the newline; null when over the cap or not a non-empty string array.
function parseAdminRequest(
  buffer: Buffer,
): { args: string[]; rest: Buffer } | null | undefined {
  const newline = buffer.indexOf(0x0a);
  if (newline === -1) {
    return buffer.length > BRIDGE_MAX_REQUEST ? null : undefined;
  }
  if (newline > BRIDGE_MAX_REQUEST) return null;
  const rest = buffer.subarray(newline + 1);
  let args: unknown;
  try {
    args = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
  } catch {
    return null;
  }
  if (
    !Array.isArray(args) ||
    args.length === 0 ||
    !args.every((item) => typeof item === "string")
  ) {
    return null;
  }
  return { args, rest };
}

// One validated admin command per connection; the request is one JSON line,
// and everything after the newline is the command's stdin.
function handleAdminConnection(socket: net.Socket): void {
  let buffer: Buffer = Buffer.alloc(0);
  const done = latch();

  // A peer that goes away before the first newline gets no reply; a valid request has fired the latch, so its reply is untouched.
  socket.on("end", () => {
    if (done.fire()) socket.end();
  });

  const onData = (chunk: Buffer): void => {
    if (done.hit) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    const request = parseAdminRequest(buffer);
    if (request === undefined) return;
    done.fire();
    if (request === null) {
      adminRefuse(socket, INVALID_REQUEST);
      return;
    }
    socket.removeListener("data", onData);
    startAdminChild(socket, request.args, request.rest);
  };
  socket.on("data", onData);
}

// A connection may arrive between listen() and the privilege drop; keep it paused until the daemon serves as the service user.
export function serveWhenReady(
  socket: net.Socket,
  ready: Promise<void>,
  handler: (socket: net.Socket) => void,
): void {
  ignoreStreamErrors(socket);
  ready.then(() => {
    if (socket.destroyed) return;
    handler(socket);
    socket.resume();
  });
}

// A path failure on the bridge's own startup: one line, the caller picks its own result.
function bridgeWarnPath(target: string, detail: string): void {
  bridgeWarn(`${target}: ${detail}`);
}

// The run directory contract: a directory, root-owned when the bridge runs as root, and not
// group- or other-writable (0755: the human user must traverse it to reach the sockets).
function runDirProblem(stat: fs.Stats): string | null {
  if (!stat.isDirectory()) return "not a directory";
  const rootOwned = process.geteuid!() !== 0 || stat.uid === RUN_DIR_OWNER.uid;
  if (!rootOwned || isGroupOrOtherWritable(stat)) {
    return `must be root-owned and not group/other-writable; ${CHAIN_FIX_HINT}`;
  }
  return null;
}

// macOS clears /var/run at boot, so the root-started bridge recreates the run dir with the install
// owner and mode; an existing dir keeps both.
export function ensureRunDir(): boolean {
  const dir = runDir();
  let stat: fs.Stats;
  try {
    // A recursive mkdir is idempotent and reports whether it created anything.
    if (fs.mkdirSync(dir, { recursive: true }) !== undefined) {
      if (process.geteuid!() === 0) {
        fs.chownSync(dir, RUN_DIR_OWNER.uid, RUN_DIR_OWNER.gid);
      }
      fs.chmodSync(dir, RUN_DIR_MODE);
    }
    stat = fs.statSync(dir);
  } catch (err) {
    bridgeWarnPath(dir, messageOf(err));
    return false;
  }
  const problem = runDirProblem(stat);
  if (problem !== null) {
    bridgeWarnPath(dir, problem);
    return false;
  }
  return true;
}

// The ids and the readiness gate travel together: a connection may arrive between listen() and the privilege drop.
type BridgeBindContext = {
  ids: BridgeIds;
  ready: Promise<void>;
};

async function bindOneSocket(
  socketPath: string,
  handler: (socket: net.Socket) => void,
  ctx: BridgeBindContext,
): Promise<net.Server | null> {
  try {
    fs.rmSync(socketPath, { force: true });
  } catch (err) {
    bridgeWarnPath(socketPath, messageOf(err));
    return null;
  }
  const server = net.createServer(
    { allowHalfOpen: true, pauseOnConnect: true },
    (socket) => serveWhenReady(socket, ctx.ready, handler),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    fs.chownSync(socketPath, ctx.ids.clientUid, ctx.ids.clientGid);
    fs.chmodSync(socketPath, 0o600);
  } catch (err) {
    server.close();
    bridgeWarnPath(socketPath, messageOf(err));
    return null;
  }
  bridgeWarn(`listening on ${socketPath} (owner uid ${ctx.ids.clientUid})`);
  return server;
}

// Bind the two sockets and hand them to the client user; a failure closes the open servers and returns null.
async function bindSockets(
  ctx: BridgeBindContext,
): Promise<net.Server[] | null> {
  const servers: net.Server[] = [];
  const handlers: Array<[string, (socket: net.Socket) => void]> = [
    [mcpSock(), handleMcpConnection],
    [adminSock(), handleAdminConnection],
  ];
  for (const [socketPath, handler] of handlers) {
    const server = await bindOneSocket(socketPath, handler, ctx);
    if (server === null) {
      for (const open of servers) open.close();
      return null;
    }
    servers.push(server);
  }
  return servers;
}

export function dropPrivileges(
  ctx: BridgeBindContext,
  servers: net.Server[],
): boolean {
  if (process.geteuid!() !== 0) return true;
  try {
    process.setgroups!([ctx.ids.serviceGid]);
    process.setgid!(ctx.ids.serviceGid);
    process.setuid!(ctx.ids.serviceUid);
  } catch (err) {
    for (const server of servers) server.close();
    bridgeWarn(`failed to drop privileges: ${messageOf(err)}`);
    return false;
  }
  bridgeWarn(`dropped privileges to uid ${ctx.ids.serviceUid}`);
  return true;
}

// Bind the two sockets, hand them to the client user, drop privileges; the servers keep the event loop alive after this resolves.
export async function runBridge(): Promise<number> {
  process.umask(0o077);
  if (!process.env[SERVICE_HOME_ENV]) {
    bridgeWarn(`${SERVICE_HOME_ENV} must be set`);
    return EXIT_UNAVAILABLE;
  }
  const ids = bridgeIds();
  if (ids === null) return EXIT_UNAVAILABLE;
  if (!ensureRunDir()) return EXIT_FAILURE;

  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ctx: BridgeBindContext = { ids, ready };
  const servers = await bindSockets(ctx);
  if (servers === null) return EXIT_FAILURE;
  if (!dropPrivileges(ctx, servers)) return EXIT_FAILURE;
  release();

  for (const server of servers) {
    server.on("error", (err) => {
      bridgeWarn(`serve failed: ${err.message}`);
      process.exit(EXIT_FAILURE);
    });
  }
  return 0;
}

// Pipe stdin/stdout to the bridge MCP socket.
export async function runMcpStdio(): Promise<number> {
  const sock = net.createConnection(mcpSock());
  try {
    await once(sock, "connect");
  } catch (err) {
    bridgeWarn(messageOf(err));
    sock.destroy();
    return EXIT_FAILURE;
  }
  crossPipe(process.stdin, process.stdout, sock, sock);
  const clean = await new Promise<boolean>((resolve) => {
    sock.once("end", () => resolve(true));
    sock.once("error", () => resolve(false));
    sock.once("close", () => resolve(false));
  });
  process.stdin.destroy();
  return clean ? 0 : EXIT_FAILURE;
}
