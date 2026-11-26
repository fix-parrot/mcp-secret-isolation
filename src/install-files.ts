/** The installed-file and plist layer: service program and launchers, root-owned
 * helper, human CLI, secrets and router config, launchd daemons; copy helpers own the owner and mode of every installed file, re-exported by install.ts. */

"use strict";

import * as fs from "node:fs";
import * as path from "node:path";

import {
  BRIDGE_ENV,
  BRIDGE_LABEL,
  DEFAULT_SERVICE_IDS,
  RGROUP,
  RUSER,
  die,
  info,
  jsonText,
  say,
} from "./core";
import {
  BRIDGE_LOG,
  BROKER_SRC,
  RUN_DIR_MODE,
  RUN_DIR_OWNER,
  SERVICE_HOME_ENV,
  bridgePlistPath,
  helperPath,
  installedCli,
  launcherMcp,
  localBin,
  routerConfigPath,
  runDir,
  secretsEnv,
  serviceAdminPath,
  serviceHome,
  serviceBrokerPath,
  serviceMcrPath,
  serviceNodePath,
  serviceRouterPath,
} from "./paths";
import { reloadLaunchDaemon, run, sudo, sudoFileExists } from "./process";
import {
  resolvePath,
  sudoInstallFile,
  sudoInstallText,
  writeAtomic,
  type FileMode,
} from "./files";
import { launchDaemonPlist, launcherScript, plistXml, type LaunchDaemonDict } from "./plist";
import type { ServiceAccountIds } from "./core";
import type { RouterConfig } from "./config";

// The two owners an installed file can have.
type Owner = { owner: string; group: string };

const SERVICE_OWNER: Owner = { owner: RUSER, group: RGROUP };
const ROOT_OWNER: Owner = { owner: "root", group: "wheel" };

// One privileged install: a file to copy or text to write, one mode, one owner pair.
function installOwnedFile(
  dest: string,
  mode: FileMode,
  owner: Owner,
  source: { src: string } | { text: string },
): void {
  if ("src" in source) {
    sudoInstallFile(source.src, dest, { mode, ...owner });
    return;
  }
  sudoInstallText(source.text, dest, { mode, ...owner });
}

function installServiceFile(src: string, dest: string, mode: FileMode): void {
  installOwnedFile(dest, mode, SERVICE_OWNER, { src });
}

function installServiceText(text: string, dest: string, mode: FileMode): void {
  installOwnedFile(dest, mode, SERVICE_OWNER, { text });
}

function installRootFile(src: string, dest: string, mode: FileMode): void {
  installOwnedFile(dest, mode, ROOT_OWNER, { src });
}

function installRootText(text: string, dest: string, mode: FileMode): void {
  installOwnedFile(dest, mode, ROOT_OWNER, { text });
}

// The "keep what is there" step: an existing file is reported once, in one wording, and a missing
// one is installed by the caller's step; the answer says whether anything was written.
function installIfMissing(dest: string, install: () => void): boolean {
  if (sudoFileExists(dest)) {
    info(`${dest} exists — kept`);
    return false;
  }
  install();
  return true;
}

// The text variant's answer decides whether a "created" line prints; the copy variant's only
// caller (the credentials move) does not act on it.
function installServiceTextIfMissing(
  text: string,
  dest: string,
  mode: FileMode,
): boolean {
  return installIfMissing(dest, () => installServiceText(text, dest, mode));
}

export function installServiceFileIfMissing(
  src: string,
  dest: string,
  mode: FileMode,
): void {
  installIfMissing(dest, () => installServiceFile(src, dest, mode));
}

// Where the broker program comes from: the release source next to this program, or the copy an earlier install placed in the service tree.
export type BrokerSource = { path: string; fromRelease: boolean };

export function brokerSource(): BrokerSource {
  try {
    fs.accessSync(BROKER_SRC, fs.constants.R_OK);
    return { path: BROKER_SRC, fromRelease: true };
  } catch {
    return { path: serviceBrokerPath(), fromRelease: false };
  }
}

// The given broker source, or a die when neither the local nor installed copy is available; the caller owns the recovery hint.
export function requireBrokerSource(
  source: BrokerSource,
  hint: string,
): BrokerSource {
  if (!source.fromRelease && !sudoFileExists(source.path)) die(hint);
  return source;
}

// The broker program: installed from the release source when there is one, and otherwise the copy
// an earlier install placed stays. The mode lives here, so the install and `mcr broker install`
// cannot disagree.
const BROKER_SOURCE_MODE: FileMode = 0o700;

export function installBrokerServiceFile(source: BrokerSource): void {
  if (!source.fromRelease) return;
  installServiceFile(source.path, serviceBrokerPath(), BROKER_SOURCE_MODE);
}

export function installServiceFiles(broker: BrokerSource): void {
  say("service program and launchers");
  requireBrokerSource(
    broker,
    "missing broker source; install mcr from the release tarball",
  );
  installServiceCopy(resolvePath(__filename));
  installBrokerServiceFile(broker);
}

function installHumanCli(source: string): void {
  fs.mkdirSync(localBin(), { recursive: true });
  if (source !== resolvePath(installedCli())) {
    run(["install", "-m", "755", source, installedCli()]);
  }
  writeAtomic(launcherMcp(), launcherScript("mcr-mcp"), 0o755);
}

function installServiceCopy(source: string): void {
  installServiceFile(source, serviceMcrPath(), 0o755);
  for (const link of [serviceAdminPath(), serviceRouterPath()]) {
    sudo(["ln", "-sfn", "mcr", link]);
  }
}

export function ensureSecretsFile(): void {
  say("secrets file");
  if (!installServiceTextIfMissing("", secretsEnv(), 0o600)) return;
  info(`created an empty ${secretsEnv()}; add keys with: mcr secret <NAME>`);
}

export function bridgePlistDict(
  ids: ServiceAccountIds = DEFAULT_SERVICE_IDS,
): LaunchDaemonDict {
  return launchDaemonPlist({
    label: BRIDGE_LABEL,
    programArguments: [serviceNodePath(), serviceMcrPath(), "serve"],
    environment: {
      [BRIDGE_ENV.clientUid]: String(process.getuid!()),
      [BRIDGE_ENV.clientGid]: String(process.getgid!()),
      [BRIDGE_ENV.serviceUid]: String(ids.uid),
      [BRIDGE_ENV.serviceGid]: String(ids.gid),
      [SERVICE_HOME_ENV]: serviceHome(),
    },
    log: BRIDGE_LOG,
    umask: 0o077,
  });
}

export function installPlist(
  dict: Record<string, any>,
  dest: string,
): void {
  installRootText(plistXml(dict), dest, 0o644);
  reloadLaunchDaemon({ label: String(dict.Label), plistPath: dest });
}

export function writeBridgePlist(ids: ServiceAccountIds = DEFAULT_SERVICE_IDS): void {
  say("launchd daemon (bridge)");
  installPlist(bridgePlistDict(ids), bridgePlistPath());
}

function installHelper(source: string): void {
  sudo(["mkdir", "-p", path.dirname(helperPath())]);
  installRootFile(source, helperPath(), 0o755);
}

// Write the installed copies of this program; the helper and service copy follow the caller's
// policy, so install and refresh share one path. The running program is resolved once.
function syncCliCopies(mode: "install" | "refresh"): void {
  const source = resolvePath(__filename);
  installHumanCli(source);
  if (mode === "install" || fs.existsSync(helperPath())) {
    installHelper(source);
  }
  if (mode === "refresh" && fs.existsSync(bridgePlistPath())) {
    installServiceCopy(source);
  }
}

export function installClientFiles(): void {
  say("root-owned helper");
  syncCliCopies("install");
  info(`privileged helper installed at ${helperPath()}`);
}

export function refreshCliFiles(): void {
  syncCliCopies("refresh");
}

// The run directory: root:wheel and 0755, the contract the bridge recreates after a boot and the
// doctor checks. install creates it here, so owner and mode have one source.
export function installRunDir(): void {
  sudo(["mkdir", "-p", runDir()]);
  sudo(["chown", RUN_DIR_OWNER.name, runDir()]);
  sudo(["chmod", RUN_DIR_MODE.toString(8), runDir()]);
}

export function installSecureConfig(config: RouterConfig): void {
  installServiceText(jsonText(config), routerConfigPath(), 0o600);
}
