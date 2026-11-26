/** Updates: the self-upgrade of this program and the pinned router; imports core, pins, paths,
 * process, files, prompt, versions, install and user-router. */

"use strict";

import * as fs from "node:fs";
import * as path from "node:path";

import {
  MCR_VERSION,
  VERSION_RE,
  die,
  info,
  messageOf,
  say,
  warn,
} from "./core";
import { MCR_ASSET, MCR_TARBALL_URL, ROUTER_REPO } from "./pins";
import { adminSock, isFile, serviceInstalled, versionFile } from "./paths";
import {
  commandDetail,
  ensureSudo,
  npmInstallArgs,
  requireHumanFor,
  requireNpm,
  run,
} from "./process";
import {
  downloadToTemp,
  readJsonFileOrNull,
  routerVersion,
  routerVersionRecorded,
  writeRouterVersion,
} from "./files";
import { confirm } from "./prompt";
import { assertVersion, isVersionNewer } from "./versions";
import { installRouterAtVersion, refreshCliFiles } from "./install";
import { ensureUserRouter } from "./user-router";

export const UPGRADE_USAGE = `usage: mcr upgrade [--check] [--router-only]

Installs a newer mcr and, after it, the router it pins. --check reports what
would change without installing; --router-only upgrades mcp-compress-router
alone.`;

function latestRouterVersion(): string {
  const npm = requireNpm();
  const result = run([npm, "view", "mcp-compress-router", "version"], {
    check: false,
    capture: true,
    timeout: 60,
  });
  if (result.status !== 0) {
    die(`cannot query npm: ${commandDetail(result)}`);
  }
  return assertVersion((result.stdout || "").trim(), "npm version");
}

// The compare URL of a router release move, one spelling for both report paths.
const releaseNotesLine = (current: string, latest: string): string =>
  `release notes: ${ROUTER_REPO}/compare/v${current}...v${latest}\n`;

// Whether the service stack is there to reinstall into: the bridge plist install writes, or a live
// admin socket. The plan's sentence and the apply step ask the same question through this predicate.
function serviceStackPresent(): boolean {
  return serviceInstalled() || fs.existsSync(adminSock());
}

// The router side of `mcr upgrade`: report the release, then apply it; a null plan means nothing
// to do.
function planRouterUpgrade(): string | null {
  const pinned = routerVersionRecorded();
  // The no-pin states take the fallback files.ts owns: the default a fresh install would write.
  const current = pinned ?? routerVersion();
  const latest = latestRouterVersion();
  // One reading of npm against the pin; the string check stays outside: 4.00.2 vs 4.0.2 is a move.
  const sameSpelling = latest === current;
  const npmIsAhead = !sameSpelling && !isVersionNewer(current, latest);
  if (pinned === null) {
    // Without a pin file two states are possible, and they ask for different sentences: nothing is
    // installed (no service stack either), or the stack is there and only the pin is missing, in
    // which case the default is in use. Neither state names a pin that does not exist.
    const sentence = serviceStackPresent()
      ? `no pin recorded, default ${current} (latest ${latest})`
      : `not installed (latest ${latest})`;
    process.stdout.write(`mcp-compress-router: ${sentence}\n`);
    // Nothing npm can hand over: an equal string, or an npm behind the default. The reading stays
    // below the line above, so the state that was read is always reported before it is judged.
    if (!npmIsAhead) return null;
    process.stdout.write(releaseNotesLine(current, latest));
    return latest;
  }
  if (sameSpelling) {
    process.stdout.write(`mcp-compress-router: ${current} (up to date)\n`);
    return null;
  }
  // The equal string is gone and npm is not ahead, so the recorded pin is ahead of npm.
  if (!npmIsAhead) {
    process.stdout.write(
      `mcp-compress-router: ${current} is newer than npm latest ${latest}; nothing to do\n`,
    );
    return null;
  }
  process.stdout.write(`mcp-compress-router: ${current} -> ${latest}\n`);
  process.stdout.write(releaseNotesLine(current, latest));
  return latest;
}

function applyRouterUpgrade(latest: string): void {
  const servicePresent = serviceStackPresent();
  if (servicePresent) {
    ensureSudo();
    installRouterAtVersion(latest, {
      announce: `installing mcp-compress-router@${latest} into the service home`,
    });
  } else {
    // Without the service stack there is no router to install, but the user router still reads
    // the pin: it records the version the next `mcr install` will use.
    writeRouterVersion(latest);
  }
  info(`pinned version recorded in ${versionFile()}`);
  ensureUserRouter();
  info("user router reads the pin at runtime");
  if (servicePresent) {
    refreshCliFiles();
    info("installed CLI, helper and service copy refreshed from this program");
  }
}

async function upgradeRouter(checkOnly = false): Promise<void> {
  const latest = planRouterUpgrade();
  if (latest === null || checkOnly) return;
  confirm(`Upgrade the router to ${latest}?`);
  applyRouterUpgrade(latest);
  process.stdout.write(
    "\nDone. Restart OpenChamber (or reconnect MCP) to pick up the new router.\n",
  );
}

// The release carries the tarball under a stable name, so an upgrade needs no registry; it
// installs into a temporary prefix whose version and program drive the later steps. Null means
// "cannot tell", and the router step still runs.
type Release = { version: string; cli: string; dir: string };

// Download the release tarball and install it into the download's prefix. The failure is thrown,
// not printed: the caller reports it once as "cannot check the release".
async function stageReleaseTarball(npm: string): Promise<{
  dir: string;
  file: string;
}> {
  info(`downloading ${MCR_TARBALL_URL}`);
  const download = await downloadToTemp(MCR_TARBALL_URL, MCR_ASSET);
  const result = run([npm, ...npmInstallArgs(download.dir, download.file)], {
    check: false,
    capture: true,
    timeout: 600,
  });
  if (result.status !== 0) {
    throw new Error(
      `npm install failed: ${commandDetail(result)}`,
    );
  }
  return download;
}

// The installed program and its version inside a staged prefix. Every failure here is thrown: this
// function runs inside the release probe, which prints one line, so a die would print two.
export function readReleasePackage(dir: string): {
  version: string;
  cli: string;
} {
  const pkgDir = path.join(dir, "node_modules", "@fix-parrot", "mcr");
  const cli = path.join(pkgDir, "mcr");
  if (!isFile(cli)) {
    throw new Error(`the tarball has no mcr at ${cli}`);
  }
  const pkg = readJsonFileOrNull(path.join(pkgDir, "package.json"));
  if (pkg === null) {
    throw new Error(`the tarball has no readable package.json at ${pkgDir}`);
  }
  const version = typeof pkg.version === "string" ? pkg.version : "";
  if (!VERSION_RE.test(version)) {
    throw new Error(`unexpected tarball version: '${version}'`);
  }
  return { version, cli };
}

async function fetchRelease(): Promise<Release | null> {
  const npm = requireNpm();
  let download: { dir: string; file: string } | null = null;
  try {
    download = await stageReleaseTarball(npm);
    return { ...readReleasePackage(download.dir), dir: download.dir };
  } catch (err) {
    warn(`cannot check the release: ${messageOf(err)}`);
    if (download !== null) {
      fs.rmSync(download.dir, { recursive: true, force: true });
    }
    return null;
  }
}

// The mcr line of `mcr upgrade --check`.
function reportUpgrade(release: Release | null): void {
  if (release === null) {
    process.stdout.write(`mcr: ${MCR_VERSION} (release not reachable)\n`);
  } else if (isVersionNewer(release.version, MCR_VERSION)) {
    process.stdout.write(`mcr: ${MCR_VERSION} -> ${release.version}\n`);
  } else {
    process.stdout.write(`mcr: ${MCR_VERSION} (up to date)\n`);
  }
}

function runSelfInstall(cli: string, args: string[]): number {
  return run([process.execPath, cli, ...args], { check: false }).status ?? 1;
}

// A newer release installs itself, then its own copy moves the pin; the status is the exit code.
function upgradeCliAndReexec(release: Release): number {
  say(`upgrading mcr ${MCR_VERSION} -> ${release.version}`);
  const status = runSelfInstall(release.cli, ["install"]);
  if (status !== 0) return status;
  return runSelfInstall(release.cli, ["upgrade", "--router-only"]);
}

// One verb for the whole stack: a newer CLI first, then the router; the new program finishes the
// job with its own copy.
export async function cmdUpgrade(
  checkOnly = false,
  routerOnly = false,
): Promise<void> {
  requireHumanFor("upgrade");
  if (routerOnly) {
    await upgradeRouter(checkOnly);
    return;
  }
  const release = await fetchRelease();
  try {
    if (checkOnly) {
      reportUpgrade(release);
      await upgradeRouter(true);
      return;
    }
    if (release === null) {
      info(`keeping mcr ${MCR_VERSION}`);
    } else if (!isVersionNewer(release.version, MCR_VERSION)) {
      info(`mcr ${MCR_VERSION} (up to date)`);
    } else {
      process.exitCode = upgradeCliAndReexec(release);
      return;
    }
    await upgradeRouter(false);
  } finally {
    if (release !== null) {
      fs.rmSync(release.dir, { recursive: true, force: true });
    }
  }
}
