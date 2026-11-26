/** Diagnostics: mcr doctor, its check list and the probes the checks share; imports core, paths,
 * process, files, config, bridge-client, probes, restart, install, dscl, broker, broker-protocol,
 * pins, install-register, user-router, plist and doctor-report. */

"use strict";

import * as fs from "node:fs";
import * as path from "node:path";

import {
  BRIDGE_ENV,
  BRIDGE_LABEL,
  HUMAN_UID_MIN,
  MCP_SERVERS_KEY,
  McrExit,
  RUSER,
  attempt,
  isRecord,
  messageOf,
  parseUint,
  type McpEntry,
} from "./core";
import { BROKER_URL } from "./broker-protocol";
import { DEFAULT_ROUTER_VERSION, NODE_VERSION } from "./pins";
import {
  RUN_DIR_OWNER,
  adminSock,
  bridgePlistPath,
  brokerPlistPath,
  cliHomePath,
  hasMode,
  helperPath,
  humanCredentials,
  installedCli,
  isExecutableFile,
  isGroupOrOtherWritable,
  launcherMcp,
  launcherUserRouter,
  mainMcpJson,
  mcpSock,
  routerConfigPath,
  routerVersionArgs,
  runDir,
  secretsEnv,
  serviceHome,
  serviceInstalled,
  serviceMcrPath,
  serviceNodePath,
  statOrNull,
  userMcpJson,
  userRouterInstalled,
  versionFile,
  type ChainProblem,
  type PathStat,
  type StatSource,
} from "./paths";
import {
  probeAsRouteruser,
  probeOutcome,
  restartLaunchDaemonCommand,
  spawnResult,
  sudoProbe,
  type ProbeOutcome,
} from "./process";
import { userRouter } from "./user-router";
import {
  fileSha256,
  readJsonFileOrNull,
  readTextResult,
  resolvePath,
  routerVersionRecorded,
  sameDigest,
  type FileDigest,
} from "./files";
import {
  entrySecretRefs,
  isStdioEntry,
  loadUserConfig,
  serversOf,
  serversWithLiteralSecrets,
  serversWithSecretRefs,
} from "./config";
import {
  bridgeSucceeded,
  bridgeTry,
  missingSecrets,
  secureServers,
  type SecureConfig,
} from "./bridge-client";
import {
  brokerStatus,
  readPlistJsonResult,
  type BrokerStatus,
  type PlistRead,
} from "./probes";
import { describePendingRestart, pendingClientRestart } from "./restart";
import { bridgePlistDict } from "./install";
import { commandChain } from "./install-register";
import { readServiceIds, type ServiceIds } from "./dscl";
import { BROKER_INSTALL_HINT, UNKNOWN_SECRET_PLACEHOLDER } from "./broker";
import { createReport, type DoctorReport } from "./doctor-report";
import { launcherScript } from "./plist";

const FIX_INSTALL = "mcr install";
const FIX_RESTART_BRIDGE =
  `sudo ${restartLaunchDaemonCommand(BRIDGE_LABEL).join(" ")}`;

export function plistProgramArgsMatch(plist: unknown): boolean {
  if (!isRecord(plist)) return false;
  const args = plist.ProgramArguments;
  const expected: string[] = bridgePlistDict().ProgramArguments;
  if (!Array.isArray(args) || args.length !== expected.length) return false;
  return expected.every((value, index) => args[index] === value);
}

// --- probes ---

// The stat a row reads: the mode and uid a predicate looks at, plus the owner name `stat -f %Su`
// answers, which only the sudo reader can fill — the three states `StatSource` describes, so the
// chain walk and the report rows read one representation.
type FileStat = PathStat & { owner?: string };

// `stat -f` through sudo: the mode, the uid and the owner name; `"unknown"` means sudo needs a
// password, `null` a missing or unreadable file.
function sudoStat(file: string): FileStat | null | "unknown" {
  const probe = sudoProbe(["stat", "-f", "%Lp %u %Su", file]);
  if (probe.status === "unavailable") return "unknown";
  if (probe.status !== "ok") return null;
  const [modeText = "", uidText = "", owner = ""] =
    probe.result.stdout.trim().split(/\s+/);
  const mode = Number.parseInt(modeText, 8);
  const uid = parseUint(uidText);
  if (Number.isNaN(mode) || uid === null) return null;
  return { mode, uid, owner };
}

// The installed router answering `--version`: routerVersionArgs() already names the Node that runs
// it, so this probe must not prepend a program of its own (doing that ran `node <node> <entry>`).
export function routerVersionProbe(): ProbeOutcome {
  return probeOutcome(probeAsRouteruser(routerVersionArgs(), 30));
}

// --- the run ---

// What every check may read: the values gathered once before the checks run.
type DoctorRun = {
  report: DoctorReport;
  secure: SecureConfig;
  surfaces: Record<ConfigSurfaceId, ConfigSurface>;
  serviceInstalled: boolean;
  serviceIds: ServiceIds | null;
  bridgePlist: PlistRead | null;
  // The recorded pin, the default a fresh install writes when nothing is recorded yet, or null when
  // the file cannot be used; `pinUnrecorded` is what the version row says about that state.
  pinned: string | null;
  pinUnrecorded: string;
  runningDigest: FileDigest;
  broker: BrokerStatus;
};

// The pin, read once by the run, so the version row's words and the verdict they go with come from
// one read: `routerVersionRecorded()` is the reader and prints the sentence the human sees, and
// which of its two sentences it printed is which failure this run met.
function readPinned(): { pinned: string | null; pinUnrecorded: string } {
  if (!fs.existsSync(versionFile())) {
    return { pinned: DEFAULT_ROUTER_VERSION, pinUnrecorded: "cannot be read" };
  }
  try {
    return { pinned: routerVersionRecorded(), pinUnrecorded: "cannot be read" };
  } catch (err) {
    if (!(err instanceof McrExit)) throw err;
    // The failed-read sentence names the file and the errno; anything else is a value it read.
    const unreadable = messageOf(err).startsWith(`cannot read ${versionFile()}`);
    return { pinned: null, pinUnrecorded: unreadable ? "cannot be read" : "is not a version" };
  }
}

type Check = {
  name: string;
  // A check runs always or only while the bridge answers, and the runner applies that gate once;
  // a check that needs the service installed gates itself, as `checkServiceCopy` does.
  requires: "always" | "bridge";
  // A check that starts every server runs only when the operator asks for it.
  deepOnly?: boolean;
  run: (run: DoctorRun) => void | Promise<void>;
};

// --- check helpers ---

function exists(
  run: DoctorRun,
  { file, label }: { file: string; label: string },
): boolean {
  const present = fs.existsSync(file);
  run.report.check({
    label,
    status: present ? "ok" : "fail",
    fix: FIX_INSTALL,
    file,
  });
  return present;
}

// The one sudo-skip frame the doctor's rows print: `what` says what root would have looked at.
const sudoSkip = (what?: string): string =>
  `cannot verify ${what === undefined ? "" : `${what} `}without sudo`;

// One stat read and one verdict per path: `statOf` says who reads it (`statOrNull` for a path the
// human can stat, `sudoStat` for one only root can) and `meets` says what the file must satisfy.
// The report owns the states a check has no verdict for: `null` prints the missing row and an
// `"unknown"` stat the skip that says it needs sudo. One function, so a sudo check cannot forget it.
function reportPathStat(
  run: DoctorRun,
  {
    file,
    label,
    missingLabel,
    statOf = statOrNull,
    meets,
    fix = FIX_INSTALL,
  }: {
    file: string;
    label: string;
    missingLabel: string;
    statOf?: StatSource;
    meets: (stat: FileStat) => boolean;
    fix?: string;
  },
): void {
  const stat = statOf(file);
  if (stat === "unknown") {
    run.report.check({
      label: `permissions (${sudoSkip()})`,
      status: "skip",
      file,
    });
    return;
  }
  if (stat === null) {
    run.report.check({ label: missingLabel, status: "fail", fix, file });
    return;
  }
  run.report.check({ label, status: meets(stat) ? "ok" : "fail", fix, file });
}

// A version probe: the subject, what it must report and the fix for a mismatch. Only the arm with a
// null `expected` names the sentence for it; a caller whose expected is a constant has none to name.
export function reportVersionProbe(
  run: Pick<DoctorRun, "report">,
  probe: ProbeOutcome,
  options:
    | { subject: string; expected: string; fix?: string }
    | { subject: string; expected: null; fix?: string; unrecorded: string },
): void {
  const { subject, fix = FIX_INSTALL } = options;
  if (options.expected === null) {
    // Comparing a value the run cannot use against the default a fresh install writes would report
    // a match against a version no install ever wrote; the pin file's own row carries the fix.
    run.report.check({
      label: `${subject} (the recorded version ${options.unrecorded})`,
      status: "fail",
    });
    return;
  }
  if (probe.status === "timedout") {
    run.report.check({ label: `${subject} check (timed out)`, status: "fail", fix });
    return;
  }
  if (probe.status === "ok") {
    const reported = probe.result.stdout.trim();
    run.report.check({
      label: `${subject} matches ${options.expected} (${reported})`,
      status: reported === options.expected ? "ok" : "fail",
      fix,
    });
    return;
  }
  if (probe.status === "unavailable") {
    run.report.check({ label: `${subject} (${sudoSkip()})`, status: "skip" });
    return;
  }
  run.report.check({ label: `${subject} check`, status: "fail", fix });
}

function textEquals(file: string, text: string): boolean {
  const read = readTextResult(file);
  return read.ok && read.text === text;
}

// The generated launcher resolves the CLI through $HOME, so accept either the literal path or the
// $HOME form.
function runsCli(file: string): boolean {
  const read = readTextResult(file);
  if (!read.ok) return false;
  return (
    read.text.includes(installedCli()) || read.text.includes(cliHomePath())
  );
}

// --- the checks ---

function checkBridge(run: DoctorRun): void {
  run.report.check({
    label: "bridge reachable",
    status: run.secure.answered ? "ok" : "fail",
    fix: FIX_RESTART_BRIDGE,
  });
  const file = bridgePlistPath();
  if (!exists(run, { file, label: "launchd plist installed" })) return;
  if (run.bridgePlist !== null && !run.bridgePlist.ok && !run.bridgePlist.missing) {
    run.report.check({
      label: "bridge plist is readable",
      status: "fail",
      fix: `plutil: ${run.bridgePlist.error}`,
      file,
    });
  }
  const plist = run.bridgePlist?.ok ? run.bridgePlist.value : null;
  run.report.check({
    label: "bridge plist runs the pinned node and the service copy",
    status: plistProgramArgsMatch(plist) ? "ok" : "fail",
    fix: FIX_INSTALL,
    file,
  });
  // The argv names the program itself: this probe asks the pinned Node, whose version is a constant.
  reportVersionProbe(run, probeOutcome(probeAsRouteruser([serviceNodePath(), "--version"], 30)), {
    subject: "pinned node version",
    expected: NODE_VERSION,
  });
}

function checkServiceAccount(run: DoctorRun): void {
  const ids = run.serviceIds;
  if (ids === null) {
    run.report.check({
      label: `${RUSER} account exists`,
      status: "fail",
      fix: FIX_INSTALL,
    });
    return;
  }
  run.report.check({
    label: `${RUSER} has uid/gid ${ids.uid}/${ids.gid}`,
    status: "ok",
  });
  const plist = run.bridgePlist?.ok ? run.bridgePlist.value : null;
  const env =
    plist !== null && isRecord(plist.EnvironmentVariables)
      ? plist.EnvironmentVariables
      : null;
  if (env === null) return;
  run.report.check({
    label: "bridge plist drops to the service uid/gid",
    status:
      String(env[BRIDGE_ENV.serviceUid]) === String(ids.uid) &&
      String(env[BRIDGE_ENV.serviceGid]) === String(ids.gid)
        ? "ok"
        : "fail",
    fix: FIX_INSTALL,
  });
}

function checkRunDirAndSockets(run: DoctorRun): void {
  reportPathStat(run, {
    file: runDir(),
    label: "run directory is root-owned and not group/other-writable",
    missingLabel: "run directory exists",
    meets: (stat) =>
      stat.uid === RUN_DIR_OWNER.uid && !isGroupOrOtherWritable(stat),
  });
  // The sockets exist only while the bridge runs: with the bridge down its own FAIL already says
  // so, and a second pair of socket failures plus a kickstart hint would only repeat it.
  if (!run.secure.answered) return;
  for (const socketPath of [adminSock(), mcpSock()]) {
    reportPathStat(run, {
      file: socketPath,
      label: "socket is owned by you with mode 0600",
      missingLabel: "socket exists",
      meets: (stat) => stat.uid === process.getuid!() && hasMode(stat, 0o600),
      fix: FIX_RESTART_BRIDGE,
    });
  }
}

// The service home keeps secrets from the human user: it is 0700, the secret files 0600 and
// service-user-owned; file modes need sudo.
function checkServicePerms(run: DoctorRun): void {
  reportPathStat(run, {
    file: serviceHome(),
    label: "service home is 0700",
    // Both states name the same thing, as before: a missing home is not a row called "exists".
    missingLabel: "service home is 0700",
    meets: (stat) => hasMode(stat, 0o700),
  });
  for (const file of [secretsEnv(), routerConfigPath()]) {
    // Both states name the same row: an absent file is not a row called "exists".
    const label = `service file is ${RUSER}-owned with mode 0600`;
    reportPathStat(run, {
      file,
      label,
      missingLabel: label,
      statOf: sudoStat,
      meets: (stat) => stat.mode === 0o600 && stat.owner === RUSER,
    });
  }
}

// What a surface's read answers: the servers block, or why the file is unusable. `present` keeps
// an absent file from reading as invalid JSON, a verdict the check's absent row owns.
type SurfaceRead = {
  present: boolean;
  valid: boolean;
  servers: Record<string, McpEntry>;
};

// A read taken once: the hygiene check and the deep probe both ask for the user config, and
// loadUserConfig parses and validates the file on every call.
function cachedRead(read: () => SurfaceRead): () => SurfaceRead {
  let cached: SurfaceRead | null = null;
  return () => (cached ??= read());
}

// One config surface the doctor reads for secret hygiene.
type ConfigSurface = {
  name: string;
  file: string;
  read: () => SurfaceRead;
  // The words the count row says between the surface's name and its server count; the check reads
  // these instead of branching on what the surface holds.
  row: "has no secret references" | "has no literal secrets";
  offenders: (servers: Record<string, McpEntry>) => string[];
  // Where a leaking server must move, appended to the server names.
  fixTail: string;
  absent: "ok" | "fail";
};

function readUserSurface(): SurfaceRead {
  const file = userMcpJson();
  if (!fs.existsSync(file)) return { present: false, valid: true, servers: {} };
  const config = attempt(() => loadUserConfig(), null);
  if (config === null) return { present: true, valid: false, servers: {} };
  return {
    present: true,
    valid: true,
    servers: config[MCP_SERVERS_KEY],
  };
}

function readHumanSurface(): SurfaceRead {
  const file = mainMcpJson();
  if (!fs.existsSync(file)) return { present: false, valid: true, servers: {} };
  const config = readJsonFileOrNull(file);
  return {
    present: true,
    valid: config !== null,
    servers: serversOf(config),
  };
}

// The surface names the hygiene checks select by: a check names its surface, so reordering the
// descriptors cannot silently re-target a check.
type ConfigSurfaceId = "user" | "human" | "secure";

// The surfaces, built once for the run: their paths resolve when the run is built, like every other
// human path, and each read is cached, so a file is parsed however many checks ask for it.
function configSurfaces(secure: SecureConfig): Record<ConfigSurfaceId, ConfigSurface> {
  return {
    user: {
      name: "user router config",
      file: userMcpJson(),
      read: cachedRead(readUserSurface),
      row: "has no secret references",
      offenders: serversWithSecretRefs,
      fixTail: " to the secure router",
      absent: "fail",
    },
    human: {
      name: "human mcp.json",
      file: mainMcpJson(),
      read: cachedRead(readHumanSurface),
      row: "has no literal secrets",
      offenders: serversWithLiteralSecrets,
      fixTail: " to the secure router",
      absent: "ok",
    },
    secure: {
      name: "secure config",
      file: routerConfigPath(),
      read: () => ({
        present: secure.answered,
        valid: secure.valid,
        servers: secure.servers,
      }),
      row: "has no literal secrets",
      offenders: serversWithLiteralSecrets,
      fixTail: " values to secrets.env",
      absent: "ok",
    },
  };
}

// One hygiene check: presence, parse validity, the server count and the offending servers, all
// from the same read.
function checkConfigHygiene(run: DoctorRun, id: ConfigSurfaceId): void {
  const surface = run.surfaces[id];
  const { present, valid, servers } = surface.read();
  if (!present) {
    run.report.check({
      label: surface.absent === "fail" ? `${surface.name} exists` : `${surface.name} is absent`,
      status: surface.absent,
      ...(surface.absent === "fail" ? { fix: FIX_INSTALL } : {}),
      file: surface.file,
    });
    return;
  }
  run.report.check({
    label: `${surface.name} is valid JSON`,
    status: valid ? "ok" : "fail",
    fix: `fix ${surface.file}`,
    file: surface.file,
  });
  if (!valid) return;
  const offenders = surface.offenders(servers);
  const count = Object.keys(servers).length;
  run.report.check({
    label: `${surface.name} ${surface.row} (${count} servers)`,
    status: offenders.length === 0 ? "ok" : "fail",
    ...(offenders.length === 0
      ? {}
      : { fix: `move ${offenders.join(", ")}${surface.fixTail}` }),
  });
}

function checkUserRouterFiles(run: DoctorRun): void {
  const user = run.surfaces.user;
  if (user.read().present) {
    reportPathStat(run, {
      file: user.file,
      label: "user router config is 0600",
      missingLabel: "user router config exists",
      meets: (stat) => hasMode(stat, 0o600),
    });
  }
  const launcher = launcherUserRouter();
  run.report.check({
    label: "user router launcher points at mcr",
    // The launcher is a generated script: only this comparison catches a stub that merely exits or
    // a stale copy, either of which is executable and mentions the CLI.
    status:
      isExecutableFile(launcher) && textEquals(launcher, launcherScript("mcr-user-router"))
        ? "ok"
        : "fail",
    fix: FIX_INSTALL,
    file: launcher,
  });
}

function checkHumanCredentials(run: DoctorRun): void {
  const file = humanCredentials();
  run.report.check({
    label: "human credentials copy removed",
    status: fs.existsSync(file) ? "fail" : "ok",
    fix: `rm ${file}`,
    file,
  });
}

function checkVersionFile(run: DoctorRun): void {
  const file = versionFile();
  if (!exists(run, { file, label: "router version file exists" })) return;
  run.report.check({
    label: "router version file is valid",
    status: run.pinned === null ? "fail" : "ok",
    fix: `fix ${file}`,
    file,
  });
}

// Both copies of this program and the digest they must share; a matching path is reported too, so
// the line count is not the only signal.
function checkCliCopies(run: DoctorRun): void {
  const runningFile = resolvePath(__filename);
  const installedFile = resolvePath(installedCli());
  if (runningFile === installedFile) {
    run.report.check({
      label: "installed CLI is the running file",
      status: "ok",
      file: installedFile,
    });
  } else {
    run.report.check({
      label: `installed CLI matches ${runningFile}`,
      status: sameDigest(fileSha256(installedFile), run.runningDigest)
        ? "ok"
        : "fail",
      fix: FIX_INSTALL,
      file: installedFile,
    });
  }
  const mcp = launcherMcp();
  run.report.check({
    label: "MCP launcher installed",
    status: isExecutableFile(mcp) && runsCli(mcp) ? "ok" : "fail",
    fix: FIX_INSTALL,
    file: mcp,
  });
  const helper = helperPath();
  if (exists(run, { file: helper, label: "root-owned helper installed" })) {
    run.report.check({
      label: "root-owned helper matches the running CLI",
      status: sameDigest(fileSha256(helper), run.runningDigest) ? "ok" : "fail",
      fix: FIX_INSTALL,
    });
    reportPathStat(run, {
      file: path.dirname(helper),
      label: "helper directory is root-owned and not group/other-writable",
      missingLabel: "helper directory exists",
      meets: (stat) =>
        stat.uid === RUN_DIR_OWNER.uid && !isGroupOrOtherWritable(stat),
    });
  }
}

function checkServiceCopy(run: DoctorRun): void {
  if (!run.serviceInstalled) return;
  const digest = fileSha256(serviceMcrPath(), { via: "sudo" });
  if (digest.kind === "unverified") {
    run.report.check({
      label: "service copy digest",
      status: "skip",
      file: serviceMcrPath(),
    });
    return;
  }
  run.report.check({
    label: "service copy matches the running CLI",
    status: sameDigest(digest, run.runningDigest) ? "ok" : "fail",
    fix: FIX_INSTALL,
    file: serviceMcrPath(),
  });
}

// The marker's semantics belong to restart.ts; this check only reports the pending wait.
function checkClientRestart(run: DoctorRun): void {
  const pending = pendingClientRestart();
  run.report.check({
    label: "the running routers use the current configuration and secrets",
    status: pending === null ? "ok" : "fail",
    ...(pending === null ? {} : { fix: describePendingRestart(pending) }),
  });
}

// The broker rows: the plist's own state when it is not "ok", then always the port's state, so an
// operator sees both whether the file is usable and whether the broker answers. A working broker
// with a stripped plist is not told to reinstall.
export function checkBroker(run: Pick<DoctorRun, "report" | "broker">): void {
  if (!run.broker.installed) {
    run.report.check({
      label: `provider broker is not installed (optional: ${BROKER_INSTALL_HINT})`,
      status: "skip",
    });
    return;
  }
  if (run.broker.plistState === "unparsed" || run.broker.plistState === "no-settings") {
    const missingSettings = run.broker.missingSettings;
    // A restart reloads the same bytes and the broker refuses to start without its settings, so
    // only the install writes them again.
    run.report.check({
      label:
        run.broker.plistState === "unparsed"
          ? "provider broker plist is unreadable"
          : missingSettings.length === 0
            ? "provider broker plist has no broker settings"
            : `provider broker plist has no broker settings (missing ${missingSettings.join(", ")})`,
      status: "fail",
      fix: BROKER_INSTALL_HINT,
      file: brokerPlistPath(),
    });
  }
  // Without readable settings the secret name is unknown, and the step marks it the way the
  // install hint marks its own placeholders, instead of offering a literal name called NAME.
  const secret = run.broker.settings?.secret ?? UNKNOWN_SECRET_PLACEHOLDER;
  run.report.check({
    label: `provider broker reachable (${BROKER_URL})`,
    status: run.broker.state === "ok" ? "ok" : "fail",
    fix: run.broker.state === "no-key" ? `mcr secret ${secret}` : "mcr broker restart",
  });
}

// The human accounts from the directory service, read without sudo. A listing that cannot be read
// returns null: the row is a skip, never an aborted run.
function humanAccounts(): { name: string; uid: number }[] | null {
  const listing = spawnResult(["dscl", ".", "-list", "/Users", "UniqueID"], {
    check: false,
    capture: true,
    timeout: 10,
  });
  if (listing.status !== 0) return null;
  const accounts: { name: string; uid: number }[] = [];
  for (const line of listing.stdout.split("\n")) {
    const [name, id] = line.trim().split(/\s+/);
    const uid = Number(id);
    if (name === undefined || !Number.isInteger(uid) || uid < HUMAN_UID_MIN) continue;
    accounts.push({ name, uid });
  }
  return accounts;
}

// The broker port has no client authentication, so every other human account can spend the
// provider key through it. The check runs as that human user, so its own account is not reported.
export function checkLocalAccounts(run: Pick<DoctorRun, "report" | "broker">): void {
  if (!run.broker.installed) return;
  const accounts = humanAccounts();
  if (accounts === null) {
    run.report.check({ label: "local accounts cannot be listed", status: "skip" });
    return;
  }
  const own = process.getuid?.();
  const others = accounts.filter((account) => account.uid !== own);
  if (others.length === 0) {
    run.report.check({
      label: "only the current account can use the broker",
      status: "ok",
    });
    return;
  }
  const names = others.map((account) => `${account.name} (${account.uid})`).join(", ");
  run.report.check({
    label: `another local account can use the broker: ${names}`,
    status: "fail",
    fix: "mcr broker uninstall, or give the provider key a spend limit",
  });
}

async function checkSecretRefs(run: DoctorRun): Promise<void> {
  // The secure surface's hygiene check printed the validity row for this same config, so an
  // unusable one is reported there and not a second time here.
  if (!run.secure.valid) return;
  const referenced = new Set<string>();
  for (const entry of Object.values(run.secure.servers)) {
    for (const ref of entrySecretRefs(entry)) referenced.add(ref);
  }
  const absent = await missingSecrets(referenced, { hint: null });
  if (absent === null) {
    // The authority for the stored names did not answer, so "every reference exists" is unknown:
    // report the unreadable list and no verdict on the references rather than an empty diff.
    run.report.check({
      label: "secret list readable",
      status: "fail",
      fix: FIX_RESTART_BRIDGE,
    });
    return;
  }
  const missing = absent.sort();
  run.report.check({
    label: `all \${VAR} references exist in secrets.env (${referenced.size} refs)`,
    status: missing.length === 0 ? "ok" : "fail",
    ...(missing.length === 0
      ? {}
      : { fix: `mcr secret ${missing.join(" ")}` }),
  });
}

// The row one stdio server gets. A command that is not an absolute path, or does not exist as an
// executable the service user can start, reads as "missing or not service-owned"; only a command
// that is there carries the ownership sentence, and the walk names the path it stopped at. An
// earlier wording failed both alike: a missing command claimed an ownership verdict it never took.
export function stdioVerdict(
  name: string,
  command: string,
  {
    absolute,
    executable,
    problem,
  }: { absolute: boolean; executable: boolean; problem: ChainProblem | null },
): { label: string; status: "ok" | "fail"; file: string } {
  const ran = absolute && executable;
  const ownership = problem === null || problem.kind === "writable";
  return {
    label:
      ran && ownership
        ? `stdio "${name}" command is service-owned and not group/other-writable`
        : `stdio "${name}" command is missing or not service-owned`,
    status: ran && problem === null ? "ok" : "fail",
    file: problem === null ? command : problem.path,
  };
}

// The rows one stdio server gets: the executable probe, the ownership walk and the verdict. The
// walk reads through `sudoStat`, so a step that cannot answer prints the sudo skip and stops, and
// a command is never failed for something the doctor could not look at.
function checkStdioServer(
  run: DoctorRun,
  name: string,
  command: string,
  serviceUid: number,
): void {
  // A relative command can never be the service user's program, so it needs no probe.
  const absolute = command.startsWith("/");
  const executable = absolute
    ? probeOutcome(probeAsRouteruser(["/bin/test", "-x", command]))
    : null;
  if (executable !== null && executable.status === "unavailable") {
    run.report.check({
      label: `stdio "${name}" (${sudoSkip()})`,
      status: "skip",
    });
    return;
  }
  const problem = absolute
    ? commandChain(command, { serviceUid, statOf: sudoStat })
    : null;
  if (problem !== null && problem.kind === "unverifiable") {
    run.report.check({
      label: `stdio "${name}" (${sudoSkip("writability")})`,
      status: "skip",
    });
    return;
  }
  const verdict = stdioVerdict(name, command, {
    absolute,
    executable: executable !== null && executable.status === "ok",
    problem,
  });
  run.report.check({
    ...verdict,
    fix: `reinstall with mcr install-server (command: ${command})`,
  });
}

// A stdio command runs as the service user, so the install layer's own rule answers for it; without
// the account to run as, the whole domain is one skip.
function checkStdioCommands(run: DoctorRun): void {
  const ids = run.serviceIds;
  if (ids === null) {
    run.report.check({
      label: "stdio commands (the service account cannot be read)",
      status: "skip",
    });
    return;
  }
  for (const [name, entry] of Object.entries(run.secure.servers)) {
    if (!isStdioEntry(entry)) continue;
    checkStdioServer(run, name, entry.command ? String(entry.command) : "", ids.uid);
  }
}

function checkRouterVersion(run: DoctorRun): void {
  if (!run.serviceInstalled) return;
  // A pin this run could not read and one it read that is not a version are different failures, and
  // the read that built the run names which: this row reads nothing.
  reportVersionProbe(run, routerVersionProbe(), {
    subject: "secure router version",
    expected: run.pinned,
    fix: "mcr upgrade",
    unrecorded: run.pinUnrecorded,
  });
}

// The budget for one deep probe, in seconds: a server that starts a package may need the time, and
// a server that hangs must not hold the doctor past it.
export const DEEP_PROBE_TIMEOUT_SECONDS = 60;

// One domain of `mcr doctor --deep`: the subject the row names and the probe that answers for it.
type ProbeDomain = {
  subject: string;
  names: string[];
  probe: (name: string) => Promise<boolean>;
};

// The deep check's loop, with the report injected: one row per server, and a probe that throws is
// a failed row, never an aborted run.
export async function reportProbes(
  run: Pick<DoctorRun, "report">,
  domains: ProbeDomain[],
): Promise<void> {
  for (const { subject, names, probe } of domains) {
    for (const name of names) {
      let answered = false;
      try {
        answered = await probe(name);
      } catch {
        // Keep the failed row.
      }
      run.report.check({
        label: `${subject} "${name}" answers (tools)`,
        status: answered ? "ok" : "fail",
        fix: `mcr tools ${name}`,
      });
    }
  }
}

// One user-router server answering `tools`, bounded by the deep probe's budget.
export function probeUserServer(
  name: string,
  timeoutSeconds = DEEP_PROBE_TIMEOUT_SECONDS,
): boolean {
  return (
    userRouter(["tools", name], {
      capture: true,
      timeout: timeoutSeconds,
    }).status === 0
  );
}

// The bridge options one secure-domain deep probe uses: both domains of `mcr doctor --deep` share
// one deadline instead of the bridge client's 120 s default.
export function secureProbeOptions(
  timeoutSeconds = DEEP_PROBE_TIMEOUT_SECONDS,
): { hint: null; timeout: number } {
  return { hint: null, timeout: timeoutSeconds };
}

export function probeSecureServer(
  name: string,
  timeoutSeconds = DEEP_PROBE_TIMEOUT_SECONDS,
): Promise<boolean> {
  return bridgeTry(["tools", name], secureProbeOptions(timeoutSeconds)).then(
    bridgeSucceeded,
  );
}

// Each domain answers a tools probe its own way; the loop, the label and the fix are shared.
async function checkDeep(run: DoctorRun): Promise<void> {
  const domains: ProbeDomain[] = [
    {
      subject: "server",
      names: Object.keys(run.secure.servers),
      probe: async (name) => probeSecureServer(name),
    },
    ...(userRouterInstalled()
      ? [
          {
            subject: "user server",
            names: Object.keys(run.surfaces.user.read().servers),
            probe: async (name: string) => probeUserServer(name),
          },
        ]
      : []),
  ];
  await reportProbes(run, domains);
}

const CHECKS: Check[] = [
  { name: "bridge", requires: "always", run: checkBridge },
  { name: "service account", requires: "always", run: checkServiceAccount },
  { name: "run dir and sockets", requires: "always", run: checkRunDirAndSockets },
  { name: "service permissions", requires: "always", run: checkServicePerms },
  { name: "user router files", requires: "always", run: checkUserRouterFiles },
  {
    name: "user router config",
    requires: "always",
    run: (run) => checkConfigHygiene(run, "user"),
  },
  {
    name: "human credentials",
    requires: "always",
    run: checkHumanCredentials,
  },
  {
    name: "human mcp.json",
    requires: "always",
    run: (run) => checkConfigHygiene(run, "human"),
  },
  {
    name: "secure literals",
    requires: "bridge",
    run: (run) => checkConfigHygiene(run, "secure"),
  },
  { name: "version file", requires: "always", run: checkVersionFile },
  { name: "cli copies", requires: "always", run: checkCliCopies },
  { name: "service copy", requires: "always", run: checkServiceCopy },
  { name: "client restart", requires: "always", run: checkClientRestart },
  { name: "broker", requires: "always", run: checkBroker },
  { name: "local accounts", requires: "always", run: checkLocalAccounts },
  { name: "secret refs", requires: "bridge", run: checkSecretRefs },
  { name: "stdio commands", requires: "bridge", run: checkStdioCommands },
  { name: "router version", requires: "bridge", run: checkRouterVersion },
  { name: "deep", requires: "bridge", deepOnly: true, run: checkDeep },
];

// The values the checks share, read once: the bridge's config, the config surfaces built on it, the
// installed state, the service ids, the bridge plist, the pin, this program's digest and the
// broker's state.
async function buildRun(report: DoctorReport): Promise<DoctorRun> {
  const secure = await secureServers({ hint: null });
  const installed = serviceInstalled();
  return {
    report,
    secure,
    surfaces: configSurfaces(secure),
    serviceInstalled: installed,
    serviceIds: readServiceIds(),
    bridgePlist: installed ? readPlistJsonResult(bridgePlistPath()) : null,
    ...readPinned(),
    runningDigest: fileSha256(resolvePath(__filename)),
    broker: await brokerStatus(),
  };
}

export async function cmdDoctor(deep = false): Promise<number> {
  const report = createReport();
  const run = await buildRun(report);
  for (const check of CHECKS) {
    if (check.deepOnly === true && !deep) continue;
    if (check.requires === "bridge" && !run.secure.answered) continue;
    await check.run(run);
  }
  report.summary();
  return report.problems;
}
