/** The registration side of `mcr install-server`: the command-chain verdict, the `--copy`
 * staging and the router registration. The root-only entry points assert root themselves; the
 * doctor reads the chain verdict, so this module is not root-only. */

"use strict";

import * as fs from "node:fs";
import * as path from "node:path";

import {
  RUID,
  RUSER,
  die,
  info,
  say,
  warn,
  type StdioSpec,
} from "./core";
import {
  SERVERS_DIR,
  serviceRouterPath,
  chainProblem,
  describeChainProblem,
  statOrNull,
  type ChainProblem,
  type StatSource,
} from "./paths";
import { accessProblem, requireRoot, runAsRouteruser } from "./process";
import { bridgeSucceeded, bridgeTry, secureServers } from "./bridge-client";
import { readServiceIds, serviceIdsForAccount } from "./dscl";
import { sealServiceDir, stageAsService } from "./files";

// The `_priv` boundary, checked by every root-only entry point.
function assertRoot(): void {
  requireRoot("install-server");
}

// The options the chain checks share. `requireOwner` false skips the owner check and `serviceUid`
// is the uid that may own the command beside root; `statOf` is the stat source, so a caller that
// must read through sudo runs this same rule.
type ChainCheckOptions = {
  requireOwner?: boolean;
  serviceUid?: number;
  statOf?: StatSource;
};

// A stdio command runs as the service user, so no human process may replace it: the file and every
// directory above must not be group/other-writable, and the file must be owned by the service uid
// or root. The chain walk in paths.ts owns those rules, and the command file is checked without the
// sticky exemption. Returns the problem phrase, or null.
export function commandChain(
  command: string,
  {
    requireOwner = true,
    serviceUid = RUID,
    statOf = statOrNull,
  }: ChainCheckOptions = {},
): ChainProblem | null {
  return chainProblem(command, statOf, {
    owners: requireOwner ? [0, serviceUid] : null,
  });
}

// `executable` requires the service user to run the command.
export function commandProblem(
  command: string,
  {
    executable = false,
    requireOwner = true,
    serviceUid = RUID,
    statOf = statOrNull,
  }: ChainCheckOptions & { executable?: boolean } = {},
): string | null {
  const notExecutable = `command is not executable from the service user: ${command}`;
  const access = executable ? accessProblem("-x", command, notExecutable) : null;
  if (access !== null) return access;
  const problem = commandChain(command, { requireOwner, serviceUid, statOf });
  if (problem === null) return null;
  return describeChainProblem(problem, {
    missing: (target) => `${target.path} is not readable`,
    writable: (target) => `${target.path} is group/other-writable`,
    owner: (target) =>
      `command must be owned by ${RUSER} or root (got uid ${target.uid})`,
  });
}

// A stdio command must pass the executable, owner and chain checks in one walk; a failure stops
// the install before anything else runs.
function requireUsableCommand(command: string, serviceUid: number = RUID): void {
  const problem = commandProblem(command, { executable: true, serviceUid });
  if (problem !== null) {
    die(`${problem} — copy the command with --copy first`);
  }
}

// Where a --copy entry lands: the copy plan and the staged-command check must agree, so one
// function names the path.
function serverStagedPath(name: string, src: string): string {
  return path.join(SERVERS_DIR, name, path.basename(src));
}

// Stage the --copy entries under the server directory; every source is checked before the first
// copy, and the directory is sealed once.
function copyServerFiles(name: string, copies: string[]): void {
  const plan: Array<{ src: string; dest: string }> = [];
  for (const src of copies) {
    if (!fs.existsSync(src)) die(`nothing to copy at: ${src}`);
    const base = path.basename(src);
    if (base === "" || base === "." || base === "..") {
      die(`cannot copy ${src}: invalid name`);
    }
    const dest = serverStagedPath(name, src);
    if (plan.some((entry) => entry.dest === dest))
      die(`two --copy entries land on the same file: ${dest}`);
    plan.push({ src, dest });
  }
  for (const { src, dest } of plan) {
    stageAsService(src, dest);
    info(`copied ${src} -> ${dest}`);
  }
  if (plan.length > 0) sealServiceDir(path.join(SERVERS_DIR, name));
}

// Validate, copy, register; a --copy entry can be the command itself, so only the staged copy is
// service-owned and checked after the copy; every other command is checked before anything is
// copied.
export function installCustom(
  spec: StdioSpec,
  copies: string[],
): Promise<void> {
  assertRoot();
  const { name, command } = spec;
  if (!command.startsWith("/")) {
    die(`--command must be an absolute path: ${command}`);
  }
  const serviceUid = serviceIdsForAccount(readServiceIds()).uid;
  const staged = copies.some((src) => {
    const dest = serverStagedPath(name, src);
    return command === dest || command.startsWith(`${dest}${path.sep}`);
  });
  if (!staged) requireUsableCommand(command, serviceUid);
  copyServerFiles(name, copies);
  if (staged) requireUsableCommand(command, serviceUid);
  return registerStdio(spec);
}

export function stdioAddArgs(spec: StdioSpec): string[] {
  const { name, description, command, args, envs } = spec;
  const addArgs = ["add", "--description", description];
  for (const env of envs) {
    addArgs.push("-e", env);
  }
  addArgs.push(name);
  if (args.some((arg) => arg.startsWith("-"))) {
    addArgs.push("--");
  }
  addArgs.push(command, ...args);
  return addArgs;
}

export async function registerStdio(spec: StdioSpec): Promise<void> {
  assertRoot();
  const { name } = spec;
  // The router's `add` refuses to overwrite: remove the old entry first.
  const existing = await secureServers();
  if (existing.ok && Object.hasOwn(existing.servers, name)) {
    info(`replacing the existing "${name}" entry`);
    runAsRouteruser([serviceRouterPath(), "remove", name]);
  }

  const addArgs = stdioAddArgs(spec);
  say(`registering "${name}" with the router`);
  runAsRouteruser([serviceRouterPath(), ...addArgs]);
  const toolsReply = await bridgeTry(["tools", name]);
  if (bridgeSucceeded(toolsReply)) {
    process.stdout.write(
      `OK: ${name} installed and reachable through the bridge\n`,
    );
  } else {
    warn(
      `${name} was added but 'mcr tools ${name}' failed — check command, args and env`,
    );
    const failureText = toolsReply.text.trim();
    if (failureText) process.stdout.write(`${failureText}\n`);
  }
}
