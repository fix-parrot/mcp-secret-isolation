/** Install, the human-side install-server wrapper and the install sequence; runs as the human user
 * with sudo. Account/id: install-account.ts and dscl.ts, packages: install-package.ts,
 * registration: install-register.ts, the `_priv` entry: install-server.ts, files:
 * install-files.ts, migration: install-migrate.ts; re-exported for the path and the test seam. */

"use strict";

import * as fs from "node:fs";
import * as path from "node:path";

import {
  BRIDGE_LABEL,
  RGID,
  RGROUP,
  RUID,
  RUSER,
  SERVICE_ID_MAX,
  SERVICE_ID_MIN,
  die,
  envFlagOf,
  info,
  messageOf,
  say,
  waitUntil,
  type EnvValue,
} from "./core";
import {
  NODE_SHA,
  NODE_TARBALL,
  NODE_URL,
  NODE_VERSION,
} from "./pins";
import {
  BRIDGE_LOG,
  CHAIN_FIX_HINT,
  RHOME,
  ROUTER_DIR,
  chainProblem,
  describeChainProblem,
  helperPath,
  localBin,
  mainMcpJson,
  nodePathFile,
  routerVersionArgs,
  serviceDirs,
  serviceHome,
  serviceNodeDir,
  serviceNodePath,
  serviceTmpDir,
  statOrNull,
  type StatSource,
} from "./paths";
import {
  ensureSudo,
  npmInstallAsRouteruser,
  requireHumanFor,
  run,
  runAsRouteruser,
  sudo,
} from "./process";
import {
  chownService,
  downloadToTemp,
  fileSha256,
  readJsonFile,
  routerPackage,
  routerVersion,
  sealServiceDir,
  stageAsService,
  writeAtomic,
  writeRouterVersion,
} from "./files";
import { confirm } from "./prompt";
import type { RouterConfig } from "./config";
import { bridgeSucceeded, bridgeTry } from "./bridge-client";
import { ensureUserRouter } from "./user-router";
import { RESET_SERVICE_ACCOUNT_HINT, type ServiceIds } from "./dscl";
import { ensureUserAndGroup } from "./install-account";

import {
  brokerSource,
  ensureSecretsFile,
  installClientFiles,
  installRunDir,
  installServiceFiles,
  writeBridgePlist,
} from "./install-files";
import {
  adoptRouterConfig,
  moveCredentials,
  removeHumanCopies,
} from "./install-migrate";
import { installServerArgv } from "./install-server";

// The install façade: it re-exports the install submodules for the test seam. entry, commands,
// doctor and the broker import the submodule they need directly.
export {
  INSTALL_SERVER_USAGE,
  installServerArgv,
  privInstallServer,
} from "./install-server";
export { RESET_SERVICE_ACCOUNT_HINT, type ServiceIds } from "./dscl";
export { localSpecStageName } from "./install-package";
export { chownService, sealServiceDir, stageAsService } from "./files";
export { commandProblem, installCustom, stdioAddArgs } from "./install-register";
export {
  ensureUserAndGroup,
  parseServiceIds,
  resolveServiceIds,
} from "./install-account";
export {
  type BrokerSource,
  bridgePlistDict,
  brokerSource,
  ensureSecretsFile,
  installBrokerServiceFile,
  installClientFiles,
  installPlist,
  installRunDir,
  installServiceFiles,
  refreshCliFiles,
  requireBrokerSource,
  writeBridgePlist,
} from "./install-files";
export {
  adoptRouterConfig,
  moveCredentials,
  removeHumanCopies,
} from "./install-migrate";

// One structured request for the hidden install-server: the CLI passes values, and the argv that
// parser owns is built there, beside the flags and the source table that read it back.
type StdioServerRequest = {
  source: "npm" | "local";
  target: string;
  name: string;
  description: string;
  envs: EnvValue[];
};

export function installStdioServer(request: StdioServerRequest): void {
  const { source, target, name, description, envs } = request;
  installServer(
    installServerArgv({
      [source]: target,
      name,
      description,
      env: envs.map(envFlagOf),
    }),
  );
}

export const INSTALL_USAGE = `usage: mcr install [--service-uid N] [--service-gid N]

Creates the ${RUSER} service account and installs everything (uses sudo).
  --service-uid N   uid for ${RUSER} on a fresh install
                    (${SERVICE_ID_MIN}-${SERVICE_ID_MAX}, default ${RUID})
  --service-gid N   gid for ${RGROUP} on a fresh install
                    (${SERVICE_ID_MIN}-${SERVICE_ID_MAX}, default ${RGID})

An existing account keeps the ids it already has. Changing them is not
supported: ${RESET_SERVICE_ACCOUNT_HINT} first.`;

// A privileged run is safe only when root owns the file and its directory, neither
// is group/other-writable and every directory above is closed to group/others;
// ownership is by uid, never name (an alias must not pass), and a human-owned
// directory lets the human replace the file.
export function rootOwnershipProblem(file: string, statOf: StatSource = statOrNull): string | null {
  const problem = chainProblem(file, statOf, {
    owners: [0],
    parentOwners: true,
  });
  if (problem === null) return null;
  const rootOwned = (target: { path: string }): string =>
    `${target.path} is not root-owned and read-only for the group and others`;
  return describeChainProblem(
    problem,
    {
      missing: (target) => `${target.path} is missing`,
      writable: rootOwned,
      owner: rootOwned,
    },
    CHAIN_FIX_HINT,
  );
}

// The human wrapper runs the root-owned helper through sudo; sudo resets PATH and
// the helper's shebang is `#!/usr/bin/env node`, so the human Node is an explicit argument.
export function installServer(argv: string[]): void {
  requireHumanFor("install-server");
  const helper = helperPath();
  const problem = rootOwnershipProblem(helper);
  if (problem !== null) die(problem);
  sudo([process.execPath, helper, "_priv", "install-server", ...argv]);
}

// The human config is read before any change, so a bad file stops the run.
export function readHumanConfig(): RouterConfig | null {
  return readJsonFile(mainMcpJson()) as RouterConfig | null;
}

// The install-time tree, built from the resolved service home so a relocated tree (and a test's
// MCR_SERVICE_HOME) installs and checks the same directories.
export function createDirs(): void {
  say("directories");
  const home = serviceHome();
  const dirs = serviceDirs(home);
  sudo(["mkdir", "-p", ...dirs]);
  chownService(...dirs);
  // The home screens a human from the tree; the temporary directory is the service user's own as
  // well, because npm stages every install under it.
  sudo(["chmod", "700", home, serviceTmpDir(home)]);
  // The run directory's owner and mode come from the one helper the bridge and doctor share.
  installRunDir();
}

// The pinned Node tree: staged from the extracted tarball, then sealed like every other tree the
// service user executes, so the single-owner rule covers it too.
export function stageServiceNode(extracted: string): void {
  const tree = serviceNodeDir(serviceHome());
  stageAsService(extracted, tree);
  sealServiceDir(tree);
}

async function ensureNode(): Promise<void> {
  say(`pinned Node ${NODE_VERSION}`);
  const node = serviceNodePath();
  const probe = runAsRouteruser([node, "--version"], {
    check: false,
    capture: true,
  });
  if (probe.status === 0 && probe.stdout.trim() === NODE_VERSION) {
    info("already installed");
  } else {
    info(`downloading ${NODE_URL}`);
    const download = await downloadToTemp(NODE_URL, NODE_TARBALL).catch(
      (err: unknown) => die(`cannot download ${NODE_URL}: ${messageOf(err)}`),
    );
    const { dir: tmp, file: tarball } = download;
    try {
      const digest = fileSha256(tarball);
      if (digest.kind !== "ok" || digest.digest !== NODE_SHA) {
        die("node tarball checksum mismatch");
      }
      run(["tar", "-xzf", tarball, "-C", tmp]);
      stageServiceNode(path.join(tmp, path.basename(NODE_TARBALL, ".tar.gz")));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  runAsRouteruser([node, "--version"]);
}

// One router install: npm into the service home, the version check, the pin. The install step and
// `mcr upgrade` call it, so the same failure reports the same way.
export function installRouterAtVersion(
  version: string,
  { announce }: { announce: string },
): void {
  say(announce);
  npmInstallAsRouteruser(ROUTER_DIR, `mcp-compress-router@${version}`);
  const installed = verifyInstalledRouter();
  if (installed !== version) {
    die(`installed router ${installed}, expected ${version}; the pin was not changed`);
  }
  writeRouterVersion(version);
}

// The version the installed router reports.
function verifyInstalledRouter(): string {
  return runAsRouteruser(routerVersionArgs(), { capture: true }).stdout.trim();
}

function installRouterPackageStep(): void {
  installRouterAtVersion(routerVersion(), {
    announce: `router package ${routerPackage()}`,
  });
}

async function waitForBridge(): Promise<void> {
  say("waiting for the bridge");
  const { done } = await waitUntil(
    async () => {
      const reply = await bridgeTry(["list"], { timeout: 1, quiet: true });
      return bridgeSucceeded(reply);
    },
    (ok) => ok,
    { deadlineMs: 60_000, intervalMs: 500 },
  );
  if (!done) {
    die(`the bridge did not come up — inspect ${BRIDGE_LOG}`);
  }
}

// The user router launcher and config are created here, once: the install's
// router-config step migrates the human config into them and expects this to have run first.
function installUserFiles(): void {
  ensureUserRouter();
  writeAtomic(nodePathFile(), `${process.execPath}\n`);
}

// What a step may leave for a later step: the migration records whether it adopted the human
// config, and the credentials step removes the human copies only when it did.
type InstallContext = {
  adopting: boolean;
};

type InstallStep = {
  label: string;
  run: (context: InstallContext) => void | Promise<void>;
};

// The install sequence: the plan above the confirmation and the execution below
// read one array, so every printed line owns its work and plan order is execution order.
export async function runInstall(
  ids: ServiceIds,
  mainConfig: RouterConfig | null,
): Promise<void> {
  const broker = brokerSource();
  const context: InstallContext = { adopting: false };
  const steps: InstallStep[] = [
    {
      label: `create group/user ${RUSER} (uid/gid ${ids.uid}/${ids.gid}, hidden, no shell)`,
      run: () => {
        ensureUserAndGroup(ids);
        createDirs();
      },
    },
    {
      label: `install pinned Node ${NODE_VERSION} and ${routerPackage()} under ${RHOME}/opt`,
      run: async () => {
        await ensureNode();
        installRouterPackageStep();
      },
    },
    {
      label: `install the service program and its symlinks under ${RHOME}/bin`,
      run: () => installServiceFiles(broker),
    },
    {
      label: `install mcr and the Node launchers into ${localBin()}`,
      run: () => installUserFiles(),
    },
    {
      label: "create an empty secrets.env in the service home (fill it later with: mcr secret <NAME>)",
      run: () => ensureSecretsFile(),
    },
    {
      label: mainConfig
        ? "migrate the human router config on the first install and keep the live one afterwards"
        : "create an empty secure config on the first install and keep the live one afterwards",
      // installUserFiles must have created the user router first: the migration writes into that config.
      run: (state) => {
        state.adopting = adoptRouterConfig(mainConfig);
      },
    },
    {
      label: "remove the human copy of credentials.json after the service copy is installed",
      run: (state) => {
        moveCredentials();
        if (state.adopting) removeHumanCopies();
      },
    },
    {
      label: `install the launchd daemon ${BRIDGE_LABEL}`,
      run: async () => {
        writeBridgePlist(ids);
        say("Time Machine exclusion");
        sudo(["tmutil", "addexclusion", RHOME], { check: false, capture: true });
        await waitForBridge();
      },
    },
    {
      label: "install a root-owned helper",
      run: () => installClientFiles(),
    },
  ];

  say("This will:");
  for (const step of steps) info(step.label);
  // Informational: the broker has its own command.
  info("the provider broker is optional: install it later with mcr broker install");
  confirm("Proceed?");
  ensureSudo();
  for (const step of steps) await step.run(context);
}
