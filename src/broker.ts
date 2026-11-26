/** The provider broker: its settings, plist, install/rollback steps and status; imports core,
 * broker-protocol, paths, process, config, plist, install, clients, bridge-client and probes. */

"use strict";

import {
  BROKER_LABEL,
  NAME_RE,
  RGROUP,
  RUSER,
  die,
  info,
  printLines,
  say,
  tableLookup,
  waitUntil,
  warn,
} from "./core";
import {
  BROKER_ENV,
  BROKER_PORT,
  BROKER_URL,
  type BrokerProviderSettings,
} from "./broker-protocol";
import {
  BROKER_LOG,
  BROKER_SRC,
  RHOME,
  SERVICE_LOG_DIR,
  brokerPlistPath,
  secretsEnv,
  serviceBrokerPath,
  serviceNodePath,
} from "./paths";
import {
  ensureSudo,
  requireHumanFor,
  restartLaunchDaemon,
  stopLaunchDaemon,
  sudo,
} from "./process";
import { parseHttpUrl, secretNameProblem } from "./config";
import { launchDaemonPlist, type LaunchDaemonDict } from "./plist";
import {
  brokerSource,
  installBrokerServiceFile,
  installPlist,
  requireBrokerSource,
  type BrokerSource,
} from "./install";
import {
  brokerClientReturnSteps,
  brokerClientSteps,
} from "./clients";
import {
  requireStoredSecrets,
  secretHint,
} from "./bridge-client";
import {
  brokerConfig,
  brokerHealth,
  brokerInstalled,
  brokerStatus,
  type BrokerHealth,
} from "./probes";

type BrokerFlags = {
  upstream?: string | undefined;
  secretName?: string | undefined;
  provider?: string | undefined;
};

// The installed path is fixed, so only a plist builder can override it.
type BrokerInstallOptions = BrokerProviderSettings & {
  source: BrokerSource;
};

// The install flags and the metavar each one shows: one table builds the parser's schema in entry.ts
// and the sentence the usage, the missing-flag error, the doctor's rows and the post-install print.
export const BROKER_INSTALL_FLAGS = { upstream: "URL", "secret-name": "NAME", provider: "ID" };
const BROKER_INSTALL_ARGS = Object.entries(BROKER_INSTALL_FLAGS).map(([n, m]) => `--${n} ${m}`).join(" ");
export const BROKER_INSTALL_HINT = `mcr broker install ${BROKER_INSTALL_ARGS}`;

export const BROKER_USAGE = `usage: mcr broker <install|status|restart|uninstall> [options]
  install    ${BROKER_INSTALL_ARGS}
  status
  restart
  uninstall`;

export function brokerSettings(flags: BrokerFlags): BrokerProviderSettings {
  const { upstream, secretName, provider: providerId } = flags;
  if (!upstream || !secretName || !providerId) {
    die(`broker install needs ${BROKER_INSTALL_ARGS}`);
  }
  const origin = upstream.replace(/\/+$/, "");
  const parsed = parseHttpUrl(origin);
  if ("error" in parsed) {
    die(`invalid --upstream: '${origin}'`);
  }
  if (parsed.url.pathname !== "/" || parsed.url.search || parsed.url.hash) {
    die(`invalid --upstream: give the origin without a path: '${origin}'`);
  }
  // The rule's owner is secrets.ts, so a change there reaches this flag instead of a copy.
  const nameProblem = secretNameProblem(secretName);
  if (nameProblem === "invalid") {
    die(`invalid --secret-name: '${secretName}'`);
  }
  if (nameProblem === "reserved") {
    die(`reserved --secret-name: '${secretName}'`);
  }
  if (!NAME_RE.test(providerId)) {
    die(`invalid --provider id: '${providerId}'`);
  }
  return { upstream: origin, secret: secretName, provider: providerId };
}

// The human cannot read the 0700 service home, so the stored-secret question goes to the bridge,
// the same authority `mcr add` and the doctor ask; it hides reserved names too.
async function checkBrokerInputs(
  flags: BrokerFlags,
): Promise<BrokerInstallOptions> {
  requireHumanFor("broker install");
  const settings = brokerSettings(flags);

  const source = requireBrokerSource(
    brokerSource(),
    `missing ${BROKER_SRC}; run mcr install first`,
  );

  await requireStoredSecrets([settings.secret], `in ${secretsEnv()}`);
  ensureSudo();
  return { ...settings, source };
}

// The broker plist; the provider id is metadata for `mcr broker uninstall` and `mcr doctor`,
// ignored by the broker. The program path is the install tree's, never a caller's value.
export function brokerPlistDict(
  input: BrokerProviderSettings,
): LaunchDaemonDict {
  const { upstream, secret, provider } = input;
  return launchDaemonPlist({
    label: BROKER_LABEL,
    programArguments: [serviceNodePath(), serviceBrokerPath()],
    environment: {
      [BROKER_ENV.port]: String(BROKER_PORT),
      [BROKER_ENV.upstream]: upstream,
      [BROKER_ENV.secret]: secret,
      [BROKER_ENV.provider]: provider,
      [BROKER_ENV.secrets]: secretsEnv(),
      HOME: RHOME,
    },
    log: BROKER_LOG,
    userName: RUSER,
    groupName: RGROUP,
    throttleInterval: 5,
  });
}

// Print the wait line and poll healthz until the broker answers; a non-empty attempt budget
// means a probe always ran, so the last answer is the value and each caller keeps its own
// stop, die or warn policy.
async function awaitBrokerHealthy(): Promise<BrokerHealth> {
  info("waiting for the broker");
  const { value } = await waitUntil(
    () => brokerHealth(),
    (health) => health.state === "ok",
    { attempts: 30, intervalMs: 1000 },
  );
  return value!;
}

// The one hint for a failed broker state: the secret to set, or the log to read. Install and restart
// print it, and the doctor prints the same step. A caller whose plist names no secret passes
// undefined and gets the placeholder below, so the fallback is told once instead of per caller.
export const UNKNOWN_SECRET_PLACEHOLDER = "<NAME>";
export function brokerHint(state: BrokerHealth["state"], secret: string | undefined): string {
  return state === "no-key" ? secretHint(secret ?? UNKNOWN_SECRET_PLACEHOLDER) : `inspect ${BROKER_LOG}`;
}

// Null when the broker answers, or the failure text after stopping it; the client steps are still
// printed before the install gives up, so the human sees what to do once it is fixed.
async function waitForBroker(secret: string): Promise<string | null> {
  const health = await awaitBrokerHealthy();
  if (health.state === "ok") return null;
  stopLaunchDaemon({ label: BROKER_LABEL, plistPath: brokerPlistPath() });
  return `the broker did not become healthy (${health.detail}); ${brokerHint(health.state, secret)}`;
}

async function installBroker(input: BrokerInstallOptions): Promise<void> {
  say("installing the provider broker");
  sudo(["mkdir", "-p", SERVICE_LOG_DIR]);
  installBrokerServiceFile(input.source);
  installPlist(brokerPlistDict(input), brokerPlistPath());

  const failure = await waitForBroker(input.secret);
  printLines(brokerClientSteps(input.provider));
  if (failure !== null) die(failure);
}

function uninstallBroker(): void {
  requireHumanFor("broker uninstall");
  if (!brokerInstalled()) {
    die("the broker is not installed");
  }
  // A plist without the provider id reads it as "", and a hand-edited one can carry blanks: the
  // printed steps then use the placeholder, so the operator never sees `remove the "   " baseURL`.
  const provider = (brokerConfig()?.provider ?? "").trim() || "<provider>";
  ensureSudo();
  say("stopping the provider broker");
  stopLaunchDaemon({ label: BROKER_LABEL, plistPath: brokerPlistPath() });
  info("broker stopped and its plist removed");
  printLines(brokerClientReturnSteps(provider));
}

// The broker state as rows: one label/value line, and the detail under it.
type BrokerStatusRow = { label: string; value: string } | { detail: string };
type BrokerStatusRender = { named: (label: string, value: string) => void; detail: (text: string) => void };

export async function brokerStatusRows(): Promise<BrokerStatusRow[]> {
  const broker = await brokerStatus();
  if (!broker.installed) return [{ label: "broker", value: "not installed" }];
  return [
    { label: "broker", value: `${broker.label} (${BROKER_URL})` },
    { detail: `upstream: ${broker.detail}` },
  ];
}

// One pass over the rows: the row shape is told here, and each surface keeps its own column.
export function printBrokerStatusRows(rows: BrokerStatusRow[], render: BrokerStatusRender): void {
  for (const row of rows) {
    if ("detail" in row) render.detail(row.detail);
    else render.named(row.label, row.value);
  }
}

async function showBrokerStatus(): Promise<void> {
  printBrokerStatusRows(await brokerStatusRows(), {
    named: (label, value) => printLines([`${label}: ${value}`]),
    detail: (text) => printLines([`  ${text}`]),
  });
}

async function restartBroker(): Promise<void> {
  requireHumanFor("broker restart");
  if (!brokerInstalled()) die("the broker is not installed");
  const secret = brokerConfig()?.secret;
  ensureSudo();
  restartLaunchDaemon(BROKER_LABEL);
  const health = await awaitBrokerHealthy();
  if (health.state === "down") {
    die(
      `the broker did not come up (${health.detail}); ${brokerHint(health.state, secret)}`,
    );
  }
  if (health.state === "no-key") {
    warn(
      `the broker is running, but the key is unavailable (${health.detail}); ${brokerHint(health.state, secret)}`,
    );
  }
  process.stdout.write(`broker restarted (${BROKER_URL})\n`);
}

// The broker verbs and whether each one writes. The dispatch and the AGENTS.md isolation pin read
// the same table, so a new verb is classified where it is added and cannot slip past the rules an
// agent follows. `install` builds its handler from the flags, hence the parameter.
export const BROKER_VERBS: Record<
  string,
  { run: (flags: BrokerFlags) => Promise<void>; writes: boolean }
> = {
  install: {
    run: async (flags) => installBroker(await checkBrokerInputs(flags)),
    writes: true,
  },
  uninstall: { run: async () => uninstallBroker(), writes: true },
  status: { run: showBrokerStatus, writes: false },
  restart: { run: restartBroker, writes: true },
};

export async function cmdBroker(
  action: string,
  flags: BrokerFlags = {},
): Promise<void> {
  const verb = tableLookup(BROKER_VERBS, action);
  await (verb ?? die(`unknown broker action: ${action}`)).run(flags);
}
