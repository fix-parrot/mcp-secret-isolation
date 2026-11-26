/** The first-install migration: adopt the human router config, move credentials.json
 * into the service tree, remove human copies; human user, sudo for privileged writes, re-exported by install.ts. */

"use strict";

import * as fs from "node:fs";

import { MCP_SERVERS_KEY, die, info, messageOf, say, warn } from "./core";
import {
  humanCredentials,
  mainCfgDir,
  mainMcpJson,
  routerConfigPath,
  serviceCredentials,
  userMcpJson,
} from "./paths";
import { sudoFileExists } from "./process";
import {
  loadUserConfig,
  serversWithLiteralSecrets,
  splitUserServers,
  writeUserConfig,
} from "./config";
import type { RouterConfig } from "./config";
import {
  installSecureConfig,
  installServiceFileIfMissing,
} from "./install-files";

export function adoptRouterConfig(mainConfig: RouterConfig | null): boolean {
  say("router config split and migration");
  const serviceConfig = sudoFileExists(routerConfigPath());
  const adopting = !serviceConfig && mainConfig !== null;
  if (serviceConfig) {
    info(`${routerConfigPath()} exists — the live secure config is kept`);
  } else if (mainConfig !== null) {
    const { moved, kept } = splitUserServers(mainConfig);
    const names = Object.keys(moved).sort();
    if (names.length > 0) {
      const userConfig = loadUserConfig();
      // The JSON-parsed servers block has the ordinary prototype, so assigning a server literally
      // named `__proto__` into it would hit the prototype setter and vanish (while still being
      // reported as moved). Copy into a null-prototype map first: every own key survives.
      const servers: Record<string, unknown> = Object.create(null);
      Object.assign(servers, userConfig[MCP_SERVERS_KEY], moved);
      userConfig[MCP_SERVERS_KEY] = servers as RouterConfig["mcpServers"];
      writeUserConfig(userConfig);
      info(`user router: ${names.join(", ")} -> ${userMcpJson()}`);
    }
    installSecureConfig({ ...mainConfig, [MCP_SERVERS_KEY]: kept });
    const literals = serversWithLiteralSecrets(kept);
    if (literals.length > 0) {
      warn(
        `the migrated config holds literal secrets: ${literals.join(", ")}`,
      );
      warn(
        "move each value to secrets.env with 'mcr secret <NAME>', then re-add the server with 'mcr add'",
      );
    }
  } else {
    installSecureConfig({ [MCP_SERVERS_KEY]: {} });
  }
  return adopting;
}

export function moveCredentials(): void {
  const mainCreds = humanCredentials();
  const serviceCreds = serviceCredentials();
  if (!fs.existsSync(mainCreds)) {
    info("no credentials.json in the main-user config dir");
    return;
  }
  installServiceFileIfMissing(mainCreds, serviceCreds, 0o600);
  unlinkOrDie(mainCreds, "human credentials copy");
  info("the human credentials.json copy was removed");
}

// A removal the migration depends on: any failure stops the run, because the copy is meant to
// disappear; a missing file is OK only where the copy may already be gone.
function unlinkOrDie(file: string, what: string, { missingOk = false } = {}): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (missingOk && (err as NodeJS.ErrnoException).code === "ENOENT") return;
    die(`cannot remove the ${what} ${file}: ${messageOf(err)}`);
  }
}

// The directory goes only when it is empty; anything left in it is the human's and is reported.
function removeDirWhenEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code !== "ENOTEMPTY") {
      warn(`cannot remove ${dir}: ${messageOf(err)}`);
      return;
    }
    const remaining = fs.readdirSync(dir).sort();
    info(`${dir} is not empty — kept: ${remaining.join(", ")}`);
  }
}

export function removeHumanCopies(): void {
  unlinkOrDie(mainMcpJson(), "human config copy", { missingOk: true });
  removeDirWhenEmpty(mainCfgDir());
}
