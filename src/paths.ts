/** Paths and path predicates. Imports core for the launchd labels; paths resolve at call time,
 * so a relocated HOME and the MCR_* overrides work. */

"use strict";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { BRIDGE_LABEL, BROKER_LABEL, RUSER } from "./core";

export const RHOME = path.join("/Users", RUSER);
const RUN_DIR = "/var/run/mcr";

// The run directory contract: `mcr install` creates it, the bridge recreates it after a boot
// and the doctor checks it, so owner and mode have one definition. root:wheel is uid 0, gid 0.
export const RUN_DIR_OWNER = { name: "root:wheel", uid: 0, gid: 0 } as const;
export const RUN_DIR_MODE = 0o755;

// The service home the plists and the bridge read; one spelling for the launcher and the daemon.
export const SERVICE_HOME_ENV = "MCR_SERVICE_HOME";

function serviceBinDir(home = RHOME): string {
  return path.join(home, "bin");
}

export function serviceNodeDir(home = RHOME): string {
  return path.join(home, "opt", "node");
}

export function serviceNodeBinDir(home = RHOME): string {
  return path.join(serviceNodeDir(home), "bin");
}

function logDirUnder(home: string): string {
  return path.join(home, "Library", "Logs");
}

// The hidden-mode contract: one table for the mode name entry.ts dispatches, the argv[0] basename
// a service-bin symlink gives it and the human launcher that spells it. entry.ts dispatches it,
// install-files links the basenames and plist.ts renders the launchers, so a rename lands here.
export const HIDDEN_MODES = {
  serve: { basename: null, launcher: null },
  admin: { basename: "mcr-admin", launcher: null },
  router: { basename: "router-wrapper", launcher: null },
  "mcp-stdio": { basename: null, launcher: "mcr-mcp" },
  "user-router": { basename: null, launcher: "mcr-user-router" },
} as const;

export type HiddenModeName = keyof typeof HIDDEN_MODES;

// The hidden mode a live service router runs in: the bridge daemon starts the service copy in it
// for every MCP connection.
export const SERVICE_ROUTER_MODE: HiddenModeName = "router";

// The hidden mode the human CLI runs in when the generated launcher starts it.
const USER_ROUTER_MODE: HiddenModeName = "user-router";

// The command lines a live router shows in `ps`; the daemon and the launcher spell the modes above,
// so the restart probe reads the same table instead of matching a hand-written string.
export function routerCommandMatchers(): string[] {
  return [
    `${serviceMcrPath()} ${SERVICE_ROUTER_MODE}`,
    `${installedCli()} ${USER_ROUTER_MODE}`,
  ];
}

export type LauncherName = Exclude<
  (typeof HIDDEN_MODES)[HiddenModeName]["launcher"],
  null
>;

// The service program names: every service path below is derived from these, so an override cannot
// move one half of the tree.
const SERVICE_MCR_NAME = "mcr";
const SERVICE_BROKER_NAME = "broker.mjs";
const SERVICE_NODE_NAME = "node";
const SERVICE_NPM_NAME = "npm";

export const SERVICE_LOG_DIR = logDirUnder(RHOME);

// The temporary directory a command running as the service user gets: the human's TMPDIR is a 0700
// directory routeruser cannot enter, and npm stages every install under it.
export function serviceTmpDir(home = RHOME): string {
  return path.join(home, "tmp");
}
export const ROUTER_DIR = `${RHOME}/opt/mcp-compress-router`;

export const SERVERS_DIR = `${RHOME}/opt/mcp-servers`;
export const ROUTER_ENTRY = `${ROUTER_DIR}/node_modules/mcp-compress-router/build/index.js`;
export function routerEntry(): string {
  return overridePath("MCR_ROUTER_ENTRY", ROUTER_ENTRY);
}

export const BRIDGE_LOG = `${SERVICE_LOG_DIR}/mcr-bridge.log`;
export const BROKER_LOG = `${SERVICE_LOG_DIR}/mcr-broker.log`;
// Provider broker: OpenCode points at localhost with a placeholder; the broker injects the real key from the service secrets.env.
export const BROKER_SRC = path.join(path.dirname(__filename), "broker", "broker.mjs");

// A stat that reports a missing or unreadable path as null; the predicates and doctor share it.
export function statOrNull(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

export type PathStat = { uid: number; mode: number };

export function isGroupOrOtherWritable(stat: PathStat): boolean {
  return (stat.mode & 0o022) !== 0;
}

// The permission bits alone: st_mode also carries the file type, so a mode check never compares
// the raw field.
export function hasMode(stat: PathStat, mode: number): boolean {
  return (stat.mode & 0o777) === mode;
}

// The stat a walk sees, or why it cannot tell: `null` is a missing path, "unknown" a stat the
// caller could not perform at all (sudo without a password), which is not the same as missing.
export type StatSource = (file: string) => PathStat | null | "unknown";

export type ChainProblem =
  | { kind: "missing"; path: string }
  | { kind: "writable"; path: string }
  | { kind: "owner"; path: string; uid: number }
  | { kind: "unverifiable"; path: string };

// A privileged or executed path is safe only when it and every directory above it are not
// group- or other-writable. A parent with the sticky bit is exempt: only an entry's owner can
// remove or replace an entry there. With `owners`, the file must be owned by one of them;
// `parentOwners` adds the same requirement for the directory that holds it.
export function chainProblem(
  file: string,
  statOf: StatSource,
  {
    owners = null,
    parentOwners = false,
  }: {
    owners?: readonly number[] | null;
    parentOwners?: boolean;
  } = {},
): ChainProblem | null {
  const parent = path.dirname(file);
  let target = file;
  for (;;) {
    const stat = statOf(target);
    if (stat === "unknown") return { kind: "unverifiable", path: target };
    if (stat === null) return { kind: "missing", path: target };
    const stickyParent = target !== file && (stat.mode & 0o1000) !== 0;
    if (isGroupOrOtherWritable(stat) && !stickyParent) {
      return { kind: "writable", path: target };
    }
    const ownerChecked = target === file || (parentOwners && target === parent);
    if (owners !== null && ownerChecked && !owners.includes(stat.uid)) {
      return { kind: "owner", path: target, uid: stat.uid };
    }
    const up = path.dirname(target);
    if (up === target) return null;
    target = up;
  }
}

// The fix for a broken privileged chain; every adapter ends its sentence with it.
export const CHAIN_FIX_HINT = "run: mcr install";

// One sentence for a chain problem: the caller says how each kind its stat source can produce
// reads; the walk, the union and the sudo verdict stay here, so no adapter words one failure twice.
type ChainWording = {
  missing: (problem: Extract<ChainProblem, { kind: "missing" }>) => string;
  writable: (problem: Extract<ChainProblem, { kind: "writable" }>) => string;
  owner: (problem: Extract<ChainProblem, { kind: "owner" }>) => string;
};

export function describeChainProblem(
  problem: ChainProblem,
  wording: ChainWording,
  hint: string | null = null,
): string {
  // The union's kind selects its own wording entry: a missing path has no uid, and an owner
  // problem names one.
  let text: string;
  switch (problem.kind) {
    case "missing":
      text = wording.missing(problem);
      break;
    case "writable":
      text = wording.writable(problem);
      break;
    case "owner":
      text = wording.owner(problem);
      break;
    case "unverifiable":
      text = `${problem.path} cannot be verified without sudo`;
      break;
  }
  return hint === null ? text : `${text}; ${hint}`;
}

export function isFile(file: string): boolean {
  return statOrNull(file)?.isFile() ?? false;
}

export function isDirectory(file: string): boolean {
  return statOrNull(file)?.isDirectory() ?? false;
}

export function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch {
    return false;
  }
  return isFile(file);
}

// Human paths resolve at call time, so a relocated HOME works. The `home` parameter names
// another tree, which the tests use; the parts below HOME feed both the resolved paths and
// the $HOME strings a generated launcher spells, so the layout has one source.
const LOCAL_BIN_PARTS = [".local", "bin"] as const;
const MCR_CONFIG_PARTS = [".config", "mcr"] as const;
const NODE_PATH_NAME = "node-path";

export function mcrConfigDir(home = os.homedir()): string {
  return path.join(home, ...MCR_CONFIG_PARTS);
}

export function versionFile(home = os.homedir()): string {
  return path.join(mcrConfigDir(home), "router-version");
}

export function userRouterDir(home = os.homedir()): string {
  return path.join(mcrConfigDir(home), "user-router");
}

export function userMcpJson(home = os.homedir()): string {
  return path.join(userRouterDir(home), "mcp.json");
}

export function nodePathFile(home = os.homedir()): string {
  return path.join(mcrConfigDir(home), NODE_PATH_NAME);
}

export function nodePathHomeFile(): string {
  return path.join("$HOME", ...MCR_CONFIG_PARTS, NODE_PATH_NAME);
}

// Every path override, so a test can clear the whole set and a new override cannot be forgotten.
export const PATH_OVERRIDES = [
  "MCR_PENDING_RESTART",
  "MCR_RUN_DIR",
  "MCR_SECRETS_ENV",
  "MCR_ROUTER_CONFIG",
  "MCR_ROUTER_ENTRY",
  "MCR_SERVICE_HOME",
  "MCR_SERVICE_MCR",
  "MCR_SERVICE_NODE",
  "MCR_BRIDGE_PLIST",
  "MCR_BROKER_PLIST",
  "MCR_HELPER_PATH",
] as const;

// A non-empty override wins over the fallback, so checks and tests stay off the live paths.
function overridePath(name: (typeof PATH_OVERRIDES)[number], fallback: string): string {
  return process.env[name] || fallback;
}

// A change to a file the running routers keep in memory stays pending until the client starts new routers.
export function restartMarkerFile(home = os.homedir()): string {
  return overridePath(
    "MCR_PENDING_RESTART",
    path.join(mcrConfigDir(home), "pending-restart.json"),
  );
}

export function localBin(home = os.homedir()): string {
  return path.join(home, ...LOCAL_BIN_PARTS);
}

function localBinHomePath(): string {
  return path.join("$HOME", ...LOCAL_BIN_PARTS);
}

// The CLI path as a generated launcher spells it: HOME-relative, so it works for any human home.
export function cliHomePath(): string {
  return path.join(localBinHomePath(), "mcr");
}

export function installedCli(home = os.homedir()): string {
  return path.join(localBin(home), SERVICE_MCR_NAME);
}

// The generated launchers and the hidden mode each one runs; the table above owns both names,
// so a launcher name carries its own mode.
const LAUNCHER_MODES: Readonly<Record<string, HiddenModeName>> =
  Object.fromEntries(
    Object.entries(HIDDEN_MODES)
      .filter(([, entry]) => entry.launcher !== null)
      .map(([mode, entry]) => [entry.launcher, mode]),
  );

export function launcherMode(name: string): HiddenModeName | undefined {
  return LAUNCHER_MODES[name];
}

function launcherPath(name: LauncherName, home = os.homedir()): string {
  return path.join(localBin(home), name);
}

export function launcherMcp(home = os.homedir()): string {
  return launcherPath(HIDDEN_MODES["mcp-stdio"].launcher, home);
}

export function launcherUserRouter(home = os.homedir()): string {
  return launcherPath(HIDDEN_MODES["user-router"].launcher, home);
}

// Whether the human launch path is installed; a user-router command fails early when it is not.
export function userRouterInstalled(): boolean {
  return fs.existsSync(launcherUserRouter());
}

// The directories a search path may carry beyond the caller's own bin: where Node may be on a
// GUI-less machine, the system pair every run gets, and the administrative pair a privileged one
// adds. The launcher fallback, the user router and both search-path builders read these three.
const HUMAN_NODE_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"] as const;
export const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin"] as const;
export const ADMIN_PATH_DIRS = ["/usr/sbin", "/sbin"] as const;

// `ask the pinned router its version`: one argv, so the doctor and install agree on the program
// that answers. `mcr upgrade` reads the pin file instead and compares versions.
export function routerVersionArgs(node = serviceNodePath()): string[] {
  return [node, routerEntry(), "--version"];
}

// The Node candidates a launcher tries after the recorded path and PATH.
export function launcherNodeCandidates(): string[] {
  return [
    ...HUMAN_NODE_DIRS.map((dir) => path.join(dir, "node")),
    path.join(localBinHomePath(), "node"),
  ];
}

// The OpenCode V2 provider configuration, as `mcr broker` steps spell it for the human: the docs and
// the skill print `~/…`, so a printed step does too.
export function opencodeConfigHomePath(): string {
  return "~/.config/opencode/opencode.json(c)";
}

// The search path a GUI-launched tool runs with: the human bin first, then Node locations and system dirs.
export function humanSearchPath(): string {
  return [
    localBin(),
    ...HUMAN_NODE_DIRS,
    ...SYSTEM_PATH_DIRS,
    ...ADMIN_PATH_DIRS,
  ].join(path.delimiter);
}

const MCP_CONFIG_NAME = "mcp.json";
const CREDENTIALS_NAME = "credentials.json";

function cfgDirUnder(home: string): string {
  return path.join(home, "Library", "Application Support", "mcp-compress-router");
}

export function mainCfgDir(home = os.homedir()): string {
  return cfgDirUnder(home);
}

export function mainMcpJson(home = os.homedir()): string {
  return path.join(mainCfgDir(home), MCP_CONFIG_NAME);
}

export function humanCredentials(home = os.homedir()): string {
  return path.join(mainCfgDir(home), CREDENTIALS_NAME);
}

// Service paths also resolve at call time; the overrides keep checks and tests off the live paths.
export function runDir(): string {
  return overridePath("MCR_RUN_DIR", RUN_DIR);
}

export function adminSock(): string {
  return path.join(runDir(), "admin.sock");
}

export function mcpSock(): string {
  return path.join(runDir(), "mcp.sock");
}

export function secretsEnv(): string {
  return overridePath(
    "MCR_SECRETS_ENV",
    path.join(RHOME, ".config", "mcp-router", "secrets.env"),
  );
}

export function routerConfigPath(): string {
  return overridePath(
    "MCR_ROUTER_CONFIG",
    path.join(cfgDirUnder(RHOME), MCP_CONFIG_NAME),
  );
}

export function serviceHome(): string {
  return overridePath(SERVICE_HOME_ENV, RHOME);
}

export function serviceCredentials(): string {
  return path.join(path.dirname(routerConfigPath()), CREDENTIALS_NAME);
}

// The directories install creates for the service user; `home` defaults to the fixed service
// home the install steps write to, and the secrets and router config paths follow their overrides.
export function serviceDirs(home = RHOME): string[] {
  return [
    home,
    path.join(home, "opt"),
    path.join(home, "bin"),
    serviceTmpDir(home),
    path.dirname(secretsEnv()),
    path.dirname(routerConfigPath()),
    logDirUnder(home),
  ];
}

// The fallback re-roots the static program name under the resolved service home, so installed and
// probe trees cannot name different files.
export function serviceMcrPath(): string {
  return overridePath(
    "MCR_SERVICE_MCR",
    path.join(serviceBinDir(serviceHome()), SERVICE_MCR_NAME),
  );
}

export function serviceNodePath(): string {
  return overridePath(
    "MCR_SERVICE_NODE",
    path.join(serviceNodeBinDir(serviceHome()), SERVICE_NODE_NAME),
  );
}

// The rest of the service program tree: every writer writes through these, so MCR_SERVICE_HOME
// moves the whole tree and not only the half a reader looks at.
export function serviceAdminPath(): string {
  return path.join(serviceBinDir(serviceHome()), HIDDEN_MODES.admin.basename!);
}

export function serviceRouterPath(): string {
  return path.join(serviceBinDir(serviceHome()), HIDDEN_MODES.router.basename!);
}

export function serviceBrokerPath(): string {
  return path.join(serviceBinDir(serviceHome()), SERVICE_BROKER_NAME);
}

export function serviceNpmPath(): string {
  return path.join(serviceNodeBinDir(serviceHome()), SERVICE_NPM_NAME);
}

function launchdPlist(
  name: (typeof PATH_OVERRIDES)[number],
  label: string,
): string {
  return overridePath(name, `/Library/LaunchDaemons/${label}.plist`);
}

export function bridgePlistPath(): string {
  return launchdPlist("MCR_BRIDGE_PLIST", BRIDGE_LABEL);
}

// The service stack is installed once the bridge plist exists: `mcr install` writes it, and no
// mcr command removes the stack, so its presence is the installed state.
export function serviceInstalled(): boolean {
  return fs.existsSync(bridgePlistPath());
}

export function brokerPlistPath(): string {
  return launchdPlist("MCR_BROKER_PLIST", BROKER_LABEL);
}

export function helperPath(): string {
  return overridePath("MCR_HELPER_PATH", "/usr/local/libexec/mcr/mcr");
}
