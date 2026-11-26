/** The bridge client: one request per call over the admin socket; imports core, paths, config
 * and bridge-protocol. The privileged daemon side is a separate process and module. */

"use strict";

import * as fs from "node:fs";
import * as net from "node:net";
import { StringDecoder } from "node:string_decoder";

import {
  EXIT_FAILURE,
  latch,
  McrExit,
  die,
  warn,
  type AdminCommandName,
  type McpEntry,
} from "./core";
import { parseConfig, serversOf } from "./config";
import { isTrailerLine, parseExitTrailer } from "./bridge-protocol";
import { adminSock } from "./paths";

type BridgeRequestOptions = {
  extraStdin?: string | undefined;
  timeout?: number | null | undefined;
  onLine?: ((line: string) => void) | undefined;
  // A readiness poll repeats the request, so its failures stay silent; the caller reports the final outcome.
  quiet?: boolean | undefined;
  // The next step on a transport failure. The doctor is that step, so it passes null and is not
  // told to run itself; the client commands keep the default.
  hint?: string | null | undefined;
};

const BRIDGE_DOCTOR_HINT = "run: mcr doctor";
const BRIDGE_UNREACHABLE = "the bridge is not reachable";

function hintSuffix(hint: string | null | undefined): string {
  if (hint === null) return "";
  return `; ${hint ?? BRIDGE_DOCTOR_HINT}`;
}

type BridgeExchange = {
  text: string;
  code: number;
  trailer: boolean;
  pending: string;
};

const BRIDGE_CLOSED = "mcr: the bridge closed the connection unexpectedly\n";

// The command comes first in an admin request, so the client's own calls are checked against the command table in core.
type AdminRequest = [AdminCommandName, ...string[]];

function adminRequest(
  command: AdminCommandName,
  ...rest: string[]
): AdminRequest {
  return [command, ...rest];
}

// The pinned router's stdout wording: these predicates live with the transport that spawns the
// router, so a banner change reaches the layer that reads its output.
const AUTH_URL_NOTICE = "Open this URL to authorize:";
const CONFIG_BANNER_PREFIX = "Configuration was loaded from ";

export function isAuthUrlNotice(line: string): boolean {
  return line === AUTH_URL_NOTICE;
}

export function stripRouterBanner(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.startsWith(CONFIG_BANNER_PREFIX));
}

// The reply framing of one exchange: the decoded text, every complete line to the caller with the
// partial line kept (the trailer never reaches them), and the exit trailer at the end. It resolves
// only while it still owns the exchange, so a late end after an error or a timeout adds nothing.
function readAdminReply(
  sock: net.Socket,
  onLine: ((line: string) => void) | undefined,
  settle: () => boolean,
  resolve: (reply: BridgeExchange) => void,
): void {
  const decoder = new StringDecoder("utf8");
  const chunks: string[] = [];
  let pending = "";
  const feed = (text: string): void => {
    chunks.push(text);
    pending += text;
    let index = pending.indexOf("\n");
    while (index !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (!isTrailerLine(line)) onLine?.(line);
      index = pending.indexOf("\n");
    }
  };

  sock.on("data", (chunk) => feed(decoder.write(chunk)));
  sock.on("end", () => {
    if (!settle()) return;
    feed(decoder.end());
    resolve({ ...parseExitTrailer(chunks.join("")), pending });
  });
}

// One exchange with the bridge admin socket; `onLine` sees every line but the trailer, and a transport failure rejects with McrExit for the caller to report.
async function bridgeRequest(
  args: string[],
  { extraStdin, timeout = 120, onLine, hint }: BridgeRequestOptions = {},
): Promise<BridgeExchange> {
  return new Promise<BridgeExchange>((resolve, reject) => {
    const sock = net.createConnection(adminSock());
    // The first outcome wins: a late error or end after a reply is ignored.
    const settled = latch(() => sock.destroy());
    const settle = (): boolean => settled.fire();
    readAdminReply(sock, onLine, settle, resolve);

    const rejectWith = (message: string): void => {
      if (settle()) reject(new McrExit(EXIT_FAILURE, message));
    };

    sock.on("error", (err) =>
      rejectWith(`${BRIDGE_UNREACHABLE} (${err.message})${hintSuffix(hint)}`),
    );
    if (timeout !== null && timeout !== undefined) {
      sock.setTimeout(timeout * 1000, () => {
        rejectWith(
          `the bridge did not answer in ${Math.round(timeout)}s${hintSuffix(hint)}`,
        );
      });
    }
    sock.on("connect", () => {
      sock.write(`${JSON.stringify(args)}\n`);
      if (extraStdin) sock.write(extraStdin);
    });
  });
}

// One exchange whose transport failure is reported before it throws, unless the caller runs a silent probe; bridgeTry still catches.
async function exchange(
  args: string[],
  options: BridgeRequestOptions,
  onLine: ((line: string) => void) | undefined,
): Promise<BridgeExchange> {
  try {
    return await bridgeRequest(args, { ...options, onLine });
  } catch (err) {
    if (err instanceof McrExit && !options.quiet) warn(err.message);
    throw err;
  }
}

type BridgeReply = {
  text: string;
  code: number;
};

// A reply that also says whether the bridge answered at all; success additionally needs code 0.
type BridgeResult = BridgeReply & {
  ok: boolean;
};

export function bridgeSucceeded(reply: { ok: boolean; code: number }): boolean {
  return reply.ok && reply.code === 0;
}

// Capture the reply text and the exit code; a thrown McrExit is the only failure.
export async function bridgeCapture(
  args: string[],
  options: BridgeRequestOptions = {},
): Promise<BridgeReply> {
  const onLine = options.onLine;
  const reply = await exchange(
    args,
    options,
    onLine ? (line) => onLine(line.trim()) : undefined,
  );
  const text = reply.trailer ? reply.text : `${reply.text}${BRIDGE_CLOSED}`;
  return { text, code: reply.code };
}

export async function bridgeStream(
  args: string[],
  options: BridgeRequestOptions = {},
): Promise<number> {
  const { onLine } = options;
  let heldBlank = false;
  const reply = await exchange(args, options, (line) => {
    onLine?.(line.trim());
    if (line === "") {
      if (heldBlank) process.stdout.write("\n");
      heldBlank = true;
      return;
    }
    if (heldBlank) {
      process.stdout.write("\n");
      heldBlank = false;
    }
    process.stdout.write(`${line}\n`);
  });
  if (!reply.trailer && heldBlank) {
    process.stdout.write("\n");
  }
  if (reply.pending && !isTrailerLine(reply.pending)) {
    process.stdout.write(reply.pending);
  }
  if (!reply.trailer) {
    process.stderr.write(BRIDGE_CLOSED);
  }
  return reply.code;
}

// The one unreachable-bridge sentence; a caller that cannot name the cause uses it verbatim.
export const BRIDGE_UNREACHABLE_HINT =
  `${BRIDGE_UNREACHABLE}${hintSuffix(undefined)}`;

// The stored secret names the bridge reports that a caller is missing; null when the bridge cannot
// answer. The admin `secrets` command is the authority: it reads the service secrets.env.
export async function missingSecrets(
  wanted: Iterable<string>,
  options: BridgeRequestOptions = {},
): Promise<string[] | null> {
  const names = await secretNames(options);
  if (names === null) return null;
  return [...wanted].filter((name) => !names.includes(name));
}

export function secretHint(name: string): string {
  return `run: mcr secret ${name}`;
}

// The one stop for a secret the store lacks: the first missing name names the command to run; `location` is where the caller keeps its secrets.
export async function requireStoredSecrets(wanted: Iterable<string>, location: string): Promise<void> {
  const missing = await missingSecrets(wanted);
  if (missing === null) die(BRIDGE_UNREACHABLE_HINT);
  const [first] = missing;
  if (first !== undefined) die(`secret ${first} is not ${location}; ${secretHint(first)}`);
}

// The live secure config as the bridge reports it: `answered` is the socket, `ok` the command,
// `valid` the parsed text, and `servers` the map. Status, doctor and install-server read it here.
export type SecureConfig = {
  answered: boolean;
  ok: boolean;
  valid: boolean;
  text: string;
  servers: Record<string, McpEntry>;
};

export async function secureServers(
  options: BridgeRequestOptions = {},
): Promise<SecureConfig> {
  const reply = await bridgeConfig(options);
  const secured = bridgeSucceeded(reply);
  const config = secured ? parseConfig(reply.text) : null;
  return {
    answered: reply.ok,
    ok: secured,
    valid: config !== null,
    text: reply.text,
    servers: serversOf(config),
  };
}

export async function bridgeOrDie(
  args: string[],
  failure: string,
): Promise<void> {
  const reply = await bridgeCapture(args);
  process.stdout.write(reply.text);
  if (reply.code !== 0) die(failure);
}

// One exchange that reports an unreachable bridge instead of throwing; the caller keeps its fallback text.
export async function bridgeTry(
  args: string[],
  options: BridgeRequestOptions = {},
): Promise<BridgeResult> {
  try {
    const reply = await bridgeCapture(args, options);
    return { ok: true, ...reply };
  } catch (err) {
    if (err instanceof McrExit) return { ok: false, text: "", code: EXIT_FAILURE };
    throw err;
  }
}

export async function bridgeConfig(
  options: BridgeRequestOptions = {},
): Promise<BridgeResult> {
  const sock = adminSock();
  // A missing socket (bridge not installed) is probed quietly, then reported instead of the generic "did not answer".
  const missing = !fs.existsSync(sock);
  const reply = await bridgeTry(adminRequest("config"), {
    ...options,
    quiet: missing,
  });
  if (reply.ok) return reply;
  return {
    ok: false,
    text: missing ? `${sock} is missing` : "the bridge did not answer",
    code: reply.code,
  };
}

// The value travels on the admin socket only, never in argv.
export async function setSecretViaBridge(name: string, value: string): Promise<void> {
  const reply = await bridgeCapture(adminRequest("secret", name), {
    extraStdin: `${value}\n`,
  });
  if (reply.code !== 0) {
    die(`could not store secret ${name}: ${reply.text.trim()}`);
  }
}

export async function secretNames(
  options: BridgeRequestOptions = {},
): Promise<string[] | null> {
  const reply = await bridgeTry(adminRequest("secrets"), options);
  if (!bridgeSucceeded(reply)) return null;
  return reply.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line);
}
