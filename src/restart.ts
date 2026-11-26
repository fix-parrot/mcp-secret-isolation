/** The pending client restart: the marker mcr writes when it changes a file running routers keep in memory, and the probe that clears it.
 * A router reads config and env once at start, so add/remove/enable/disable/secret reach a client only after it starts new routers; the marker goes once no router older than it is left. Imports core, paths, files and process. */

"use strict";

import * as fs from "node:fs";

import { info, isRecord, messageOf, tableLookup, warn } from "./core";
import { restartMarkerFile, routerCommandMatchers } from "./paths";
import { readJsonObjectResult, writeJsonFile } from "./files";
import { listProcessLines } from "./process";

type RestartReason = "config" | "secrets";

type PendingRestart = {
  at: number;
  reason: RestartReason;
  detail: string;
};

const REASON_TEXT: Record<RestartReason, string> = {
  config: "configuration",
  secrets: "secret",
};

function isRestartReason(value: unknown): value is RestartReason {
  return typeof value === "string" && tableLookup(REASON_TEXT, value) !== undefined;
}

// The one call to action, so `mcr status` and the post-change hint cannot drift.
const RESTART_CALLOUT = "restart your MCP client";

function restartHint(reason: RestartReason): string {
  return `${RESTART_CALLOUT} to load the new ${REASON_TEXT[reason]} (running routers keep the old one)`;
}

export function describePendingRestart(pending: PendingRestart): string {
  const clock = new Date(pending.at).toTimeString().slice(0, 5);
  return `${REASON_TEXT[pending.reason]} for ${pending.detail} changed at ${clock}; ${RESTART_CALLOUT}`;
}

// Best effort: a config change must not fail because the hint file cannot be written; it already succeeded.
export function markClientRestart(reason: RestartReason, detail: string): void {
  const file = restartMarkerFile();
  try {
    writeJsonFile(file, { at: Date.now(), reason, detail });
  } catch (err) {
    warn(`cannot record the pending client restart (${file}): ${messageOf(err)}`);
    return;
  }
  info(restartHint(reason));
}

// The marker is derived state, so a failed removal only leaves a stale hint: report it once, never fail status or doctor.
function clearRestartMarker(file = restartMarkerFile()): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    warn(`cannot remove the pending client restart marker (${file}): ${messageOf(err)}`);
  }
}

// A marker that cannot be read or has the wrong shape is unusable: report it once, remove it, treat it as no restart.
function discardRestartMarker(file: string, problem: string): null {
  warn(`${problem} (${file})`);
  clearRestartMarker(file);
  return null;
}

const MALFORMED_MARKER = "the pending client restart marker is malformed";

// The marker's fields, or null when any of them has the wrong shape.
function pendingRestartFields(value: unknown): PendingRestart | null {
  if (!isRecord(value)) return null;
  const { at, reason, detail } = value;
  if (
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    !isRestartReason(reason) ||
    typeof detail !== "string"
  ) {
    return null;
  }
  return { at, reason, detail };
}

export function readRestartMarker(): PendingRestart | null {
  const file = restartMarkerFile();
  const read = readJsonObjectResult(file);
  if (!read.ok) {
    if (read.missing) return null;
    // JSON that parses to an array or a scalar; the marker's shape is restart.ts's, so it keeps its malformed sentence.
    if (read.error === "expected an object") {
      return discardRestartMarker(file, MALFORMED_MARKER);
    }
    const verb = read.unreadable ? "cannot read" : "cannot parse";
    return discardRestartMarker(
      file,
      `${verb} the pending client restart marker: ${read.error}`,
    );
  }
  const pending = pendingRestartFields(read.value);
  if (pending === null) return discardRestartMarker(file, MALFORMED_MARKER);
  return pending;
}

// The `lstart` field of `ps`: `Fri Nov 27 15:30:01 2026`, with the day of the month padded by a space.
const PS_START = /^\s*(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/;

export function parseStart(text: string): number | null {
  const at = Date.parse(text.trim());
  return Number.isNaN(at) ? null : at;
}

// One router process per client connection: the service copy for the secure router, the human
// launcher for the user router; admin and CLI commands do not match.
export function isRouterCommand(command: string): boolean {
  return routerCommandMatchers().some((shape) => command.includes(shape));
}

// The number of live routers that started before `since`, or null when `ps` cannot answer;
// `ps` reports whole-second starts, at or before the real one, so the comparison errs toward
// stale: a router starting in the same second as the change keeps the marker until the next
// client start, safer than passing `doctor` while one that started just before still runs.
export function staleRouterCount(since: number): number | null {
  const lines = listProcessLines();
  if (lines === null) return null;
  let count = 0;
  for (const line of lines) {
    const match = PS_START.exec(line);
    if (match === null) continue;
    if (!isRouterCommand(match[2]!)) continue;
    const start = parseStart(match[1]!);
    if (start === null) continue;
    if (start <= since) count += 1;
  }
  return count;
}

// The pending marker while any router older than it is alive; it is removed once every live
// router started after the change, or when no router runs at all.
export function pendingClientRestart(
  stale: (since: number) => number | null = staleRouterCount,
): PendingRestart | null {
  const marker = readRestartMarker();
  if (marker === null) return null;
  const remaining = stale(marker.at);
  if (remaining === 0) {
    clearRestartMarker();
    return null;
  }
  return marker;
}
