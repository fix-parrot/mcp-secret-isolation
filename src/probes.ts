/** Live probes: plist JSON, the provider broker health and its settings; imports core,
 * broker-protocol, paths, process and config. */

"use strict";

import * as fs from "node:fs";

import {
  isRecord,
  messageOf,
  type SpawnResult,
} from "./core";
import {
  BROKER_ENV,
  BROKER_HEALTH_PATH,
  BROKER_URL,
  type BrokerProviderSettings,
} from "./broker-protocol";
import { brokerPlistPath } from "./paths";
import { commandDetail, run } from "./process";
import { parseConfig } from "./config";

// A missing plist, a conversion failure and a non-object reply stay distinguishable,
// so a caller can tell "not installed" from "cannot read it".
export type PlistRead =
  | { ok: true; value: Record<string, any> }
  | { ok: false; missing: true }
  | { ok: false; missing: false; error: string };

export function readPlistJsonResult(file: string): PlistRead {
  if (!fs.existsSync(file)) return { ok: false, missing: true };
  let result: SpawnResult;
  try {
    result = run(["plutil", "-convert", "json", "-o", "-", file], {
      check: false,
      capture: true,
    });
  } catch (err) {
    return { ok: false, missing: false, error: messageOf(err) };
  }
  if (result.status !== 0) {
    const detail = commandDetail(result);
    return {
      ok: false,
      missing: false,
      error: detail || `plutil exited ${result.status}`,
    };
  }
  const value = parseConfig(result.stdout);
  if (value === null) {
    return {
      ok: false,
      missing: false,
      error: "plutil returned a non-object",
    };
  }
  return { ok: true, value };
}

type BrokerState = "ok" | "no-key" | "down";

export type BrokerHealth = { state: BrokerState; detail: string };

// The JSON body of the broker's health reply; broker/broker.mjs sends it and tests/broker.test.js pins the two sides.
type BrokerHealthPayload = {
  ok: boolean;
  upstream: string;
  requests: number;
};

function isBrokerHealthPayload(value: unknown): value is BrokerHealthPayload {
  return (
    isRecord(value) &&
    typeof value.ok === "boolean" &&
    typeof value.upstream === "string" &&
    typeof value.requests === "number"
  );
}

export async function brokerHealth(url = BROKER_URL): Promise<BrokerHealth> {
  let response: Response;
  try {
    response = await fetch(`${url}${BROKER_HEALTH_PATH}`, {
      signal: AbortSignal.timeout(2000),
    });
  } catch (err) {
    const cause = (err as { cause?: { message?: string } }).cause;
    const detail = cause?.message || messageOf(err);
    return { state: "down", detail };
  }
  if (response.status === 503) {
    return {
      state: "no-key",
      detail: "the broker is running, but the key is unavailable",
    };
  }
  if (!response.ok) {
    return { state: "down", detail: `HTTP ${response.status}` };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { state: "down", detail: "invalid /healthz payload" };
  }
  if (!isBrokerHealthPayload(payload)) {
    return { state: "down", detail: "invalid /healthz payload" };
  }
  return {
    state: payload.ok ? "ok" : "no-key",
    detail: `${payload.upstream} (requests: ${payload.requests})`,
  };
}

function brokerStateLabel(state: BrokerState): string {
  if (state === "ok") return "running";
  if (state === "no-key") return "running, key unavailable";
  return "DOWN";
}

// What the broker plist itself contributes: it parsed and carries the settings; it parsed but
// carries no broker settings; or it could not be parsed at all. The two failure states are told
// apart, because "the file is broken" and "the file has no settings" ask for different fixes.
type BrokerPlistState = "ok" | "no-settings" | "unparsed";

// The keys broker/broker.mjs requires to start, in the order it checks them, minus the provider id
// it ignores: the plist environment must carry each as a non-empty string, or the settings are gone.
function missingSettingsEnv(env: unknown): string[] {
  const required = [
    BROKER_ENV.port,
    BROKER_ENV.upstream,
    BROKER_ENV.secret,
    BROKER_ENV.secrets,
  ];
  if (!isRecord(env)) return [...required];
  return required.filter((name) => typeof env[name] !== "string" || !env[name]);
}

// The broker as the status surfaces see it: whether `mcr broker install` wrote a plist and, when
// it did, the settings that plist carries, which required keys it lacks, the plist's own state,
// the health and its one-line label.
export type BrokerStatus =
  | { installed: false }
  | {
      installed: true;
      state: BrokerState;
      detail: string;
      label: string;
      settings: BrokerProviderSettings | null;
      missingSettings: string[];
      plistState: BrokerPlistState;
    };

// The one definition of "the broker is installed": install writes the plist, uninstall removes it.
export function brokerInstalled(): boolean {
  return fs.existsSync(brokerPlistPath());
}

export async function brokerStatus(): Promise<BrokerStatus> {
  if (!brokerInstalled()) return { installed: false };
  // One plist read answers the settings and the plist's own state; the health answers the port.
  const plist = readPlistJsonResult(brokerPlistPath());
  const settings = plist.ok
    ? brokerEnvSettings(plist.value.EnvironmentVariables)
    : null;
  const plistState: BrokerPlistState = !plist.ok
    ? "unparsed"
    : settings === null
      ? "no-settings"
      : "ok";
  const missingSettings = plist.ok
    ? missingSettingsEnv(plist.value.EnvironmentVariables)
    : [];
  const { state, detail } = await brokerHealth();
  return {
    installed: true,
    state,
    detail,
    label: brokerStateLabel(state),
    settings,
    missingSettings,
    plistState,
  };
}

// The provider settings a plist environment carries, or null when it is not a record or misses the
// upstream or the secret name. The provider id is metadata the broker ignores: a plist without it
// still answers the two questions the callers ask (which secret, which origin), so such a plist
// reads with "" rather than as an unreadable one, and the hint keeps the real secret name.
function brokerEnvSettings(env: unknown): BrokerProviderSettings | null {
  if (!isRecord(env)) return null;
  const upstream = env[BROKER_ENV.upstream];
  const secret = env[BROKER_ENV.secret];
  const provider = env[BROKER_ENV.provider];
  if (typeof upstream !== "string" || !upstream) return null;
  if (typeof secret !== "string" || !secret) return null;
  return {
    upstream,
    secret,
    provider: typeof provider === "string" ? provider : "",
  };
}

// The settings of an installed broker, or null when the plist is absent or incomplete.
export function brokerConfig(): BrokerProviderSettings | null {
  const plist = readPlistJsonResult(brokerPlistPath());
  if (!plist.ok) return null;
  return brokerEnvSettings(plist.value.EnvironmentVariables);
}
