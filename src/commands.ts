/** Everyday commands: status, add, login, secret, list, config and install. */

"use strict";

import { spawn } from "node:child_process";

import {
  MCR_VERSION,
  MIN_NODE_MAJOR,
  ROUTER_CONFIG_CHANGE_COMMANDS,
  ROUTER_NAMED_COMMANDS,
  die,
  info,
  jsonText,
  warn,
  type AdminCommandName,
} from "./core";
import { launcherUserRouter, userRouterInstalled } from "./paths";
import { requireHumanFor } from "./process";
import { routerVersion } from "./files";
import { askRequired, askSecret, askYes } from "./prompt";
import { checkServerName, isHttpUrl, loadUserConfig, serversOf } from "./config";
import { requireSecretName } from "./secrets";
import {
  BRIDGE_UNREACHABLE_HINT,
  bridgeOrDie,
  bridgeStream,
  bridgeTry,
  isAuthUrlNotice,
  secretNames,
  secureServers,
  setSecretViaBridge,
  stripRouterBanner,
} from "./bridge-client";
import { brokerConfig } from "./probes";
import {
  describePendingRestart,
  markClientRestart,
  pendingClientRestart,
} from "./restart";
import { userRouter, userServerNames } from "./user-router";
import { cmdAdd as runAdd, type AddArgs, type AddRequest } from "./add";
import { readHumanConfig, resolveServiceIds, runInstall } from "./install";
import { serviceIdsFromFlags } from "./install-account";
import { BROKER_INSTALL_HINT, brokerStatusRows, printBrokerStatusRows } from "./broker";
import { clientSetup } from "./clients";

function openBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
  child.once("spawn", () => {
    info("opening the authorization URL in your browser");
  });
  child.on("error", () => {});
  child.unref();
}

export async function cmdLogin(name?: string): Promise<void> {
  if (name === undefined) {
    const secure = await secureServerLines();
    if (!secure.answered) die(BRIDGE_UNREACHABLE_HINT);
    if (secure.code !== 0) {
      die(`could not list the servers; the router exited ${secure.code}`);
    }
    for (const line of secure.lines) process.stdout.write(`${line}\n`);
    name = askRequired("Server name to log in");
  }
  checkServerName(name);
  if (userServerNames().includes(name)) {
    die(`${name} runs in the user router and has no OAuth login`);
  }

  let expectingUrl = false;
  let opened = false;
  const onLine = (line: string): void => {
    if (opened) return;
    if (isAuthUrlNotice(line)) {
      expectingUrl = true;
    } else if (expectingUrl && isHttpUrl(line)) {
      opened = true;
      openBrowser(line);
    }
  };

  const code = await bridgeStream(["login", name], { timeout: null, onLine });
  if (code !== 0) {
    die(`login failed for ${name}`);
  }
}

// The interactive add offers a login once an HTTP server exists; that flow lives here, so the
// add pipeline takes it as a hook.
async function offerLogin(request: AddRequest): Promise<void> {
  if (askYes(`Log in to ${request.name} now?`, true)) {
    await cmdLogin(request.name);
  }
}

export function cmdAdd(args: AddArgs): Promise<void> {
  return runAdd({ afterHttp: offerLogin }, args);
}

export async function cmdSecret(name?: string): Promise<void> {
  name ??= askRequired("Secret name");
  requireSecretName(name);
  const value = askSecret(`value for ${name}`);
  await setSecretViaBridge(name, value);
  process.stdout.write(`secret ${name} set (${[...value].length} characters)\n`);
  if (brokerConfig()?.secret === name) {
    info(
      "the provider broker reads the key per request. " +
        "A router that uses it still needs a restart",
    );
  }
  markClientRestart("secrets", name);
}

// The one failure line for a router command that did not succeed, whichever domain answered; the
// die form and the bridge form both use it.
function commandFailure(command: string, name: string | undefined): string {
  return `command failed: ${[command, name].filter(Boolean).join(" ")}`;
}

// The dispatcher records a pending client restart through the core table; the credential-only
// commands (login, logout) stay hot.
export async function cmdSimple({
  command,
  name,
}: {
  command: AdminCommandName;
  name: string | undefined;
}): Promise<void> {
  const inUserRouter = name !== undefined && userServerNames().includes(name);
  if (inUserRouter && command === "logout") {
    die(`${name} runs in the user router and has no OAuth tokens`);
  }
  const args = [command, ...(name === undefined ? [] : [name])];
  if (inUserRouter && ROUTER_NAMED_COMMANDS.has(command)) {
    if (!userRouterInstalled()) {
      die(`${launcherUserRouter()} is missing; run: mcr install`);
    }
    const result = userRouter([command, name]);
    if (result.status !== 0) die(commandFailure(command, name));
  } else {
    await bridgeOrDie(args, commandFailure(command, name));
  }
  if (ROUTER_CONFIG_CHANGE_COMMANDS.has(command)) {
    markClientRestart("config", name ?? command);
  }
}

// The secure router's server list, trimmed: one read for `mcr list` and `mcr login`.
type SecureList = { answered: boolean; code: number; lines: string[] };

async function secureServerLines(): Promise<SecureList> {
  const reply = await bridgeTry(["list"]);
  const lines = stripRouterBanner(reply.text);
  if (lines.at(-1) === "") lines.pop();
  while (lines.length > 0 && !lines[0]?.trim()) {
    lines.shift();
  }
  return { answered: reply.ok, code: reply.ok ? reply.code : 1, lines };
}

export async function cmdList(): Promise<void> {
  const secure = await secureServerLines();
  if (secure.lines.length > 0) {
    process.stdout.write(`${secure.lines.join("\n")}\n`);
  }
  if (secure.code !== 0) {
    warn("the secure router is unreachable; showing the user router only");
  }
  const servers = serversOf(loadUserConfig());
  const names = Object.keys(servers).sort();
  process.stdout.write("\nUser router (human domain, no secrets):\n");
  if (names.length === 0) {
    process.stdout.write("  (none)\n");
    return;
  }
  for (const name of names) {
    const entry = servers[name];
    const description = entry?.description || "";
    process.stdout.write(`  ${name.padEnd(22)} ${description}`.trimEnd() + "\n");
  }
}

export async function cmdConfig(user: boolean): Promise<void> {
  if (user) {
    process.stdout.write(jsonText(loadUserConfig()));
    return;
  }
  await cmdSimple({ command: "config", name: undefined });
}

// One label/value line for `mcr status`, so every section shares the column.
const STATUS_COLUMN = 11;

function statusLine(label: string, value: string): string {
  return `${`  ${label}:`.padEnd(STATUS_COLUMN)}${value}\n`;
}

function serverSummary(names: string[]): string {
  return `${names.length} server(s) — ${names.length ? names.join(", ") : "(none)"}`;
}

async function secretStatus(): Promise<string> {
  const secrets = await secretNames();
  if (secrets === null) return "(unavailable)";
  return secrets.length > 0 ? secrets.join(", ") : "(none)";
}

export async function cmdStatus(): Promise<void> {
  process.stdout.write(`mcr ${MCR_VERSION}\n`);
  process.stdout.write(statusLine("router", `${routerVersion()} (pinned)`));
  const secure = await secureServers();
  process.stdout.write(
    statusLine("bridge", secure.answered ? "running" : `DOWN — ${secure.text}`),
  );
  if (secure.ok) {
    const names = Object.keys(secure.servers).sort();
    process.stdout.write(statusLine("secure", serverSummary(names)));
    process.stdout.write(statusLine("secrets", await secretStatus()));
  }
  process.stdout.write(statusLine("user", serverSummary(userServerNames())));
  const pending = pendingClientRestart();
  if (pending !== null) {
    process.stdout.write(statusLine("pending", describePendingRestart(pending)));
  }
  printBrokerStatusRows(await brokerStatusRows(), {
    named: (label, value) => process.stdout.write(statusLine(label, value)),
    detail: (text) => process.stdout.write(`    ${text}\n`),
  });
}

type InstallFlags = {
  uid: string | undefined;
  gid: string | undefined;
};

export async function cmdInstall(options: InstallFlags): Promise<void> {
  requireHumanFor("install");
  if (process.platform !== "darwin") {
    die("macOS only");
  }
  if (Number.parseInt(process.versions.node, 10) < MIN_NODE_MAJOR) {
    die(
      `Node ${MIN_NODE_MAJOR} or newer is required; install it with: brew install node`,
    );
  }

  // The dispatcher parsed the flags; serviceIdsFromFlags owns their shape and range.
  const ids = resolveServiceIds(
    serviceIdsFromFlags({ uid: options.uid, gid: options.gid }),
  );
  const mainConfig = readHumanConfig();
  await runInstall(ids, mainConfig);

  process.stdout.write("\nDone.\n");
  for (const step of [
    "1. add secrets: mcr secret <NAME>",
    "2. connect your client (see the block below)",
    `3. optional: ${BROKER_INSTALL_HINT}`,
    "4. later: mcr doctor, mcr add, mcr login",
  ]) {
    process.stdout.write(`  ${step}\n`);
  }
  process.stdout.write("\n");
  for (const line of clientSetup()) {
    process.stdout.write(`${line}\n`);
  }
}
