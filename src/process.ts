/** Process, sudo and launchd helpers. Imports core and paths only. */

"use strict";

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  RUSER,
  die,
  sleepSync,
  type RunOptions,
  type SpawnResult,
} from "./core";
import {
  ADMIN_PATH_DIRS,
  isExecutableFile,
  runDir,
  serviceHome,
  serviceNodeBinDir,
  serviceNpmPath,
  serviceTmpDir,
  SYSTEM_PATH_DIRS,
} from "./paths";

// A command line with the value after -e/--env masked, for an error message; the masking rule is
// pinned by a test, so a new secret flag must be added there.
export function describeCmd(parts: string[]): string {
  const shown: string[] = [];
  let hide = false;
  for (const part of parts) {
    if (hide) {
      const eq = part.indexOf("=");
      shown.push(eq === -1 ? "***" : `${part.slice(0, eq)}=***`);
      hide = false;
    } else {
      shown.push(part);
    }
    if (part === "-e" || part === "--env") hide = true;
  }
  return shown.join(" ");
}

export function which(name: string, searchPath = process.env.PATH): string | null {
  if (!searchPath) return null;
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

// The npm the update steps run: the copy on the human PATH, or a die.
export function requireNpm(): string {
  const npm = which("npm");
  if (!npm) {
    die("npm is not in PATH");
  }
  return npm;
}

type SpawnRawOptions = {
  stdio: "inherit" | ["inherit", "pipe", "pipe"];
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
};

// One spawnSync call: stdio, timeout and cwd rules live here, so run, sudo and runAsRouteruser cannot drift.
function spawnRaw(
  program: string,
  args: string[],
  options: SpawnRawOptions,
): SpawnResult {
  return spawnSync(program, args, {
    encoding: "utf8",
    stdio: options.stdio,
    env: options.env,
    cwd: options.cwd,
    timeout: options.timeoutMs,
  });
}

// The RunOptions translation both spawn forms use: `capture` opens the pipes and the timeout is
// in seconds.
function spawnOptions(opts: RunOptions): SpawnRawOptions {
  const { capture = false, timeout, cwd, env } = opts;
  return {
    stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit",
    cwd,
    env,
    timeoutMs: timeout === undefined ? undefined : timeout * 1000,
  };
}

// The one timeout rule: spawnSync reports a fired timeout as an ETIMEDOUT error.
function isTimedOut(result: SpawnResult): boolean {
  const error = result.error as NodeJS.ErrnoException | undefined;
  return error?.code === "ETIMEDOUT";
}

// What a command said, for its failure line: either stream, since plutil and npm disagree about which one.
export const commandDetail = (result: SpawnResult): string =>
  ((result.stderr || result.stdout) || "").trim();

// `cmd` is the command shown in an error, `argv` is what actually runs, `subject` names who runs
// it; none of them change what runs.
function spawnChecked(
  argv: string[],
  cmd: string[],
  opts: RunOptions = {},
  subject?: string,
): SpawnResult {
  const { check = true, timeout } = opts;
  const program = argv[0];
  if (!program) die("empty command");
  const result = spawnRaw(program, argv.slice(1), spawnOptions(opts));
  const suffix = subject === undefined ? "" : ` as ${subject}`;
  if (isTimedOut(result)) {
    die(
      `command timed out after ${Math.round(timeout ?? 0)}s${suffix} (${describeCmd(cmd)})`,
    );
  }
  if (result.error) {
    die(`command failed${suffix} (${describeCmd(cmd)}): ${result.error.message}`);
  }
  if (check && result.status !== 0) {
    const detail = commandDetail(result);
    die(`command failed${suffix} (${describeCmd(cmd)}): ${detail}`);
  }
  return result;
}

export function run(cmd: string[], opts: RunOptions = {}): SpawnResult {
  return spawnChecked(cmd, cmd, opts);
}

// The same stdio, timeout and cwd rules as run(), without the exit: a spawn failure or a timeout
// comes back as the result, so a caller that reports state instead of stopping (the doctor's
// user-router probe) can never be aborted by its own probe.
export function spawnResult(cmd: string[], opts: RunOptions = {}): SpawnResult {
  const program = cmd[0];
  if (!program) die("empty command");
  return spawnRaw(program, cmd.slice(1), spawnOptions(opts));
}

// The router bounds each server's startup (spawn, handshake, tools/list, token refresh) at its
// 30 s default, so a host listing tools with the same 30 s budget gives up first and marks the
// router failed, though cached tools would arrive a moment later. A cap below the host's budget
// keeps the answer inside it; 25 s also leaves room for a cold `npx` start.
const ROUTER_STARTUP_TIMEOUT_MS = 25000;

// The environment a child router runs with: a fixed home, search path, stable locale and a startup
// cap, so a router never inherits the caller's settings. It is the human domain's rule only: a
// command run through `sudo -u routeruser` gets its own service-owned environment below.
export function routerEnv(
  home: string,
  searchPath: string,
): Record<string, string> {
  return {
    HOME: home,
    PATH: searchPath,
    TMPDIR: process.env.TMPDIR || "/tmp",
    LANG: process.env.LANG || "en_US.UTF-8",
    MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS: String(ROUTER_STARTUP_TIMEOUT_MS),
  };
}

// The search path a router runs with: the pinned Node bin first, then system directories; the
// bridge's router also gets sbin, because a server it starts may call an administrative tool.
export function routerSearchPath(home: string, withSbin = false): string {
  const dirs = [serviceNodeBinDir(home), ...SYSTEM_PATH_DIRS];
  if (withSbin) dirs.push(...ADMIN_PATH_DIRS);
  return dirs.join(path.delimiter);
}

// One router launch: the environment and the foreground exec, so the admin router and the user
// router cannot drift in env or cwd. Each launcher keeps its own preflight and entry resolution.
export function execRouterLaunch({
  program,
  args,
  home,
  searchPath,
  extraEnv = {},
  cwd,
}: {
  program: string;
  args: string[];
  home: string;
  searchPath: string;
  extraEnv?: Record<string, string>;
  cwd?: string;
}): never {
  runForeground(program, args, { ...routerEnv(home, searchPath), ...extraEnv }, cwd);
}

// Run a router in the foreground and exit with its status. The umask hides new files from other
// users, and the router keeps the terminal, so it prints directly to the user.
export function runForeground(
  program: string,
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): never {
  process.umask(0o077);
  const result = spawnRaw(program, args, {
    stdio: "inherit",
    env,
    cwd,
  });
  process.exit(result.status === null ? 1 : result.status);
}

// A probe's outcome: the command answered, sudo needs a password (`unavailable`), the probe hit
// its timeout, or the command failed.
export type ProbeOutcome =
  | { status: "ok"; result: SpawnResult }
  | { status: "unavailable" }
  | { status: "timedout"; result: SpawnResult }
  | { status: "failed"; result: SpawnResult };

export function probeOutcome(result: SpawnResult): ProbeOutcome {
  if (isTimedOut(result)) return { status: "timedout", result };
  if (result.status === 0) return { status: "ok", result };
  // sudo's refusal on a ticket-less run is "sudo: a password is required"; its prompt on a terminal
  // is "Password:". Either wording means the probe cannot answer without the human.
  if (/password/i.test(result.stderr || "")) {
    return { status: "unavailable" };
  }
  return { status: "failed", result };
}

export function sudo(cmd: string[], opts?: RunOptions): SpawnResult {
  return run(["sudo", ...cmd], opts);
}

// How long any probe may take before it counts as unable to answer; the deep probe is its own policy.
const PROBE_TIMEOUT_SECONDS = 10;

// One probe spawn: a probe reports its result instead of dying, so the doctor classifies a non-zero
// exit, a password prompt and a timeout itself.
function spawnProbe(sudoArgs: string[], timeoutSeconds: number): SpawnResult {
  const opts = spawnOptions({
    capture: true, timeout: timeoutSeconds, cwd: serviceCwd() });
  return spawnRaw("sudo", sudoArgs, opts);
}

// The environment a command running as the service user gets. It carries service-owned values
// only: the human's TMPDIR is a 0700 directory routeruser cannot enter (npm stages every install
// under it) and the human's locale must not reach the service domain, so the service tree's own
// temporary directory and a fixed locale are used.
function serviceChildEnv(): Record<string, string> {
  const home = serviceHome();
  return {
    HOME: home,
    PATH: routerSearchPath(home),
    TMPDIR: serviceTmpDir(home),
    LANG: "en_US.UTF-8",
  };
}

// The argv that runs a command as the service user: a fixed home, search path, temp directory and
// locale, and, for a probe, `-n` so sudo never waits for a password.
function routeruserArgs(cmd: string[], nonInteractive: boolean): string[] {
  const env = serviceChildEnv();
  return [
    ...(nonInteractive ? ["-n"] : []),
    "-u",
    RUSER,
    "env",
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ...cmd,
  ];
}

export function runAsRouteruser(cmd: string[], opts: RunOptions = {}): SpawnResult {
  // The caller's cwd (a 0700 human home) is inaccessible to routeruser, and npm calls
  // process.cwd() before doing anything; the service run directory is readable by both users.
  return spawnChecked(
    ["sudo", ...routeruserArgs(cmd, false)],
    cmd,
    { ...opts, cwd: serviceCwd() },
    RUSER,
  );
}

// A probe as the service user, for the doctor's version and stdio checks.
export function probeAsRouteruser(
  cmd: string[],
  timeoutSeconds = PROBE_TIMEOUT_SECONDS,
): SpawnResult {
  return spawnProbe(routeruserArgs(cmd, true), timeoutSeconds);
}

// `-n` keeps sudo from prompting where the caller must not be asked.
export function sudoProbe(cmd: string[], timeoutSeconds = PROBE_TIMEOUT_SECONDS): ProbeOutcome {
  return probeOutcome(spawnProbe(["-n", ...cmd], timeoutSeconds));
}

// A cwd both the human user and routeruser can enter.
function serviceCwd(): string {
  const dir = runDir();
  return fs.existsSync(dir) ? dir : "/";
}

type TestFlag = "-f" | "-x";

// Whether root can see a file: `test` prints nothing, so a probe with inherited stdin keeps sudo
// able to ask for a password, which the install steps that may prompt need.
export function sudoFileExists(file: string): boolean {
  return spawnProbe(["/bin/test", "-f", file], PROBE_TIMEOUT_SECONDS).status === 0;
}

// The same question as the service user, whose account the probe already names, as the sentence the
// caller dies on: null when the service user can reach the file, the caller's own sentence when the
// probe answered and said no, and the probe's own words when it never answered at all — sudo needs a
// password, or it timed out or could not spawn. A caller never reports "not there" for a probe that
// never spoke.
export function accessProblem(flag: TestFlag, file: string, missing: string): string | null {
  const probe = probeOutcome(probeAsRouteruser(["/bin/test", flag, file], PROBE_TIMEOUT_SECONDS));
  if (probe.status === "ok") return null;
  if (probe.status === "failed" && probe.result.status !== null) return missing;
  return `cannot check ${file}: the probe did not answer`;
}

// A privileged verb runs as the human user; sudo asks that user for the password.
export function requireHumanFor(action: string): void {
  if (process.geteuid!() === 0) {
    die(`run mcr ${action} as the human user (it uses sudo internally)`);
  }
}

export function requireRoot(action: string): void {
  if (process.geteuid!() !== 0) {
    die(`run mcr ${action} as root`);
  }
}

// Prime the sudo timestamp once per verb, so a later privileged step does not prompt mid-operation.
export function ensureSudo(): void {
  sudo(["-v"]);
}

// The npm install flags, one list for the service install and the self-upgrade stage; only the npm
// program and the runner differ.
export function npmInstallArgs(
  prefix: string,
  spec: string,
  installLinks = false,
): string[] {
  return [
    "install",
    "--prefix",
    prefix,
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    ...(installLinks ? ["--install-links"] : []),
    spec,
  ];
}

// A local directory spec is symlinked by npm; `installLinks` packs it into a
// real copy, so the staged source can be removed after the install.
export function npmInstallAsRouteruser(
  prefix: string,
  spec: string,
  installLinks = false,
): void {
  runAsRouteruser(
    [serviceNpmPath(), ...npmInstallArgs(prefix, spec, installLinks)],
    {
    timeout: 600,
  });
}

// One launchd job: the label `bootout` and `kickstart` address it by, and the plist `bootstrap` registers.
type LaunchdJob = { label: string; plistPath: string };

function bootoutLaunchDaemon(job: LaunchdJob): void {
  sudo(["launchctl", "bootout", `system/${job.label}`], {
    check: false,
    capture: true,
  });
}

export function restartLaunchDaemonCommand(label: string): string[] {
  return ["launchctl", "kickstart", "-k", `system/${label}`];
}

export function restartLaunchDaemon(label: string): void {
  sudo(restartLaunchDaemonCommand(label));
}

const PROCESS_LIST_TIMEOUT_SECONDS = 10;

// The process table with the columns the restart probe needs, in the C locale; null when `ps`
// cannot answer at all (it cannot spawn, it fails, or it hits the timeout). A probe reports its
// result instead of dying, so a hung `ps` cannot block status or doctor.
export function listProcessLines(
  timeoutSeconds = PROCESS_LIST_TIMEOUT_SECONDS,
): string[] | null {
  const opts = spawnOptions({
    capture: true, timeout: timeoutSeconds, env: { ...process.env, LC_ALL: "C" } });
  const result = spawnRaw("ps", ["-Ao", "lstart=,command="], opts);
  if (result.error !== undefined || result.status !== 0) return null;
  return (result.stdout || "").split(/\r?\n/);
}

export function stopLaunchDaemon(job: LaunchdJob): void {
  bootoutLaunchDaemon(job);
  if (fs.existsSync(job.plistPath)) {
    sudo(["rm", "-f", job.plistPath]);
  }
}

// `bootout` completes asynchronously: a `bootstrap` during unloading fails with "Bootstrap
// failed: 5: Input/output error", one after re-registration fails with "service is already
// loaded", and both leave the stack without a bridge, so the call is retried. A loaded job is
// unloaded first, so a stale job never runs the previous program.
const BOOTSTRAP_ATTEMPTS = 24;
const BOOTSTRAP_PAUSE_MS = 250;

function bootstrapLaunchDaemon(job: LaunchdJob): void {
  const cmd = ["launchctl", "bootstrap", "system", job.plistPath];
  let detail = "";
  for (let attempt = 1; attempt <= BOOTSTRAP_ATTEMPTS; attempt += 1) {
    const result = sudo(cmd, { check: false, capture: true });
    if (result.status === 0) return;
    detail = commandDetail(result);
    if (/already (loaded|bootstrapped)/i.test(detail)) {
      bootoutLaunchDaemon(job);
    } else if (/invalid|no such file|not found/i.test(detail)) {
      // A broken plist or a missing file does not improve with time.
      break;
    }
    if (attempt === BOOTSTRAP_ATTEMPTS) break;
    sleepSync(BOOTSTRAP_PAUSE_MS);
  }
  die(`cannot load ${job.label}: ${detail || "launchctl bootstrap failed"}; run: sudo ${cmd.join(" ")}`);
}

export function reloadLaunchDaemon(job: LaunchdJob): void {
  bootoutLaunchDaemon(job);
  bootstrapLaunchDaemon(job);
  restartLaunchDaemon(job.label);
}
