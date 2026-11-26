/** The user router: the human-domain launcher and its config; imports core, paths,
 * process, files, config and plist, never the service domain. */

"use strict";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  ENTRY_ARGS_KEY,
  ENTRY_COMMAND_KEY,
  ENTRY_DESCRIPTION_KEY,
  ENTRY_ENV_KEY,
  ENTRY_TYPE_KEY,
  MCP_SERVERS_KEY,
  NODE_MISSING_HINT,
  STDIO_TYPE,
  EXIT_UNAVAILABLE,
  McrExit,
  die,
  info,
  type EnvValue,
  type McpEntry,
  type SpawnResult,
} from "./core";
import {
  humanSearchPath,
  isFile,
  launcherUserRouter,
  userMcpJson,
  userRouterDir,
} from "./paths";
import { execRouterLaunch, spawnResult, which } from "./process";
import { ensurePrivateDir, routerPackage, writeAtomic } from "./files";
import {
  loadUserConfig,
  localSpecKind,
  normalizeStdioEntry,
  writeUserConfig,
} from "./config";
import { launcherScript } from "./plist";

// The launcher's own failure: one prefix, one exit code for every missing prerequisite.
function launcherFail(message: string): never {
  process.stderr.write(`mcr-user-router: ${message}\n`);
  throw new McrExit(EXIT_UNAVAILABLE);
}

// The npx the user router launches: the human search path's copy, or the launcher's own failure.
export function requireNpx(searchPath: string = humanSearchPath()): string {
  const npx = which("npx", searchPath);
  if (npx === null) {
    launcherFail(`npx not found; ${NODE_MISSING_HINT}`);
  }
  return npx;
}

// Exec the pinned router in the human domain, without secrets.
export function execUserRouter(args: string[]): never {
  const config = userMcpJson();
  if (!isFile(config)) {
    launcherFail(`${config} is missing`);
  }
  const searchPath = humanSearchPath();
  const npx = requireNpx(searchPath);
  const home = os.homedir();
  execRouterLaunch({
    program: npx,
    args: ["-y", routerPackage(), ...args],
    home,
    searchPath,
    extraEnv: { MCP_COMPRESS_ROUTER_HOME: userRouterDir() },
    cwd: home,
  });
}

export function userServerNames(): string[] {
  return Object.keys(loadUserConfig()[MCP_SERVERS_KEY]).sort();
}

// One user-router call; a check that must not stop the run asks for the captured result. A probe
// reports its outcome: a timeout or a spawn failure is the result, never an exit.
export function userRouter(
  args: string[],
  { capture = false, timeout }: { capture?: boolean; timeout?: number } = {},
): SpawnResult {
  return spawnResult([launcherUserRouter(), ...args], {
    capture,
    ...(timeout === undefined ? {} : { timeout }),
  });
}

export function ensureUserRouter(): void {
  ensurePrivateDir(userRouterDir());
  if (!fs.existsSync(userMcpJson())) {
    writeUserConfig({ [MCP_SERVERS_KEY]: {} });
  } else {
    fs.chmodSync(userMcpJson(), 0o600);
  }
  writeAtomic(launcherUserRouter(), launcherScript("mcr-user-router"), 0o755);
}

// One server entry for the user router: the name, the description the router shows to the model,
// the package or path target and the literal env values. A bare secret is not in the type: the user
// router runs without secrets.env, so such a server never becomes a user-router entry.
export type LiteralEnvValue = Extract<EnvValue, { kind: "literal" }>;

type UserServerSpec = {
  name: string;
  description: string;
  target: string;
  envs: LiteralEnvValue[];
};

// The entry a spec becomes: a single local file runs with node, a package, directory or tarball
// through npx.
export function userServerEntry(spec: UserServerSpec): McpEntry {
  const { name, description, target, envs } = spec;
  // The user router runs without secrets.env, so a bare secret cannot reach it. The type says so;
  // a caller outside TypeScript gets the sentence instead of a silently dropped env value, which
  // is why the wider type is read here.
  for (const env of envs as EnvValue[]) {
    if (env.kind === "secret") {
      die(
        `"${name}" needs the secret ${env.name}; the user router runs without secrets`,
      );
    }
  }
  // The user router runs with the human home as its cwd, so a path-like target is stored resolved.
  const inHome = target === "~" || target.startsWith("~/");
  const pathLike =
    inHome ||
    target.startsWith("/") ||
    target.startsWith("./") ||
    target.startsWith("../");
  const resolved = path.resolve(
    inHome ? path.join(os.homedir(), target.slice(1)) : target,
  );
  const kind = localSpecKind(resolved);
  if (kind === null && pathLike) {
    die(`local server file not found: ${target}`);
  }
  const env: Record<string, string> = {};
  for (const item of envs) env[item.name] = item.value;
  const entry: McpEntry = {
    [ENTRY_TYPE_KEY]: STDIO_TYPE,
    [ENTRY_COMMAND_KEY]: kind === "file" ? "node" : "npx",
    [ENTRY_ARGS_KEY]: [pathLike ? resolved : target],
    [ENTRY_DESCRIPTION_KEY]: description,
  };
  normalizeStdioEntry(entry, true);
  if (envs.length > 0) {
    entry[ENTRY_ENV_KEY] = env;
  }
  return entry;
}

// One write of a user-router entry. A caller that already built the entry it checked passes it, so
// the written entry cannot be a second construction that drifts from the one the rules approved.
export function addUserEntry(name: string, entry: McpEntry): void {
  ensureUserRouter();
  const config = loadUserConfig();
  config[MCP_SERVERS_KEY][name] = entry;
  writeUserConfig(config);
  info(`"${name}" registered in the user router (${userMcpJson()})`);
}

