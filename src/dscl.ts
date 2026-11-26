/** The dscl record and service-id layer: reads, record attributes, id comparison and the reset
 * hint. Imports core and process only, so the human-side account layer never reaches the
 * root-only helper. */

"use strict";

import {
  RGID,
  RGROUP,
  RUID,
  RUSER,
  EXIT_USAGE,
  die,
  parseUint,
  type RunOptions,
  type ServiceAccountIds,
  type SpawnResult,
} from "./core";
import { run, sudo } from "./process";

export type ServiceIds = ServiceAccountIds;

export const RESET_SERVICE_ACCOUNT_HINT = `remove /Users/${RUSER} and the group ${RGROUP}`;

// A `dscl -read` record prints one `key: value` line per attribute; the value for `key`, or null
// when absent.
export function recordAttr(record: string, key: string): string | null {
  const line = record
    .split(/\r?\n/)
    .find((item) => item.startsWith(`${key}:`));
  return line === undefined ? null : line.slice(key.length + 1).trim();
}

// Who holds an id: a name for the message, null when the id is free. The only dscl read that lists
// instead of reading one record, and it lives here with the other dscl primitives.
export function idOccupant(scope: string, attr: string, id: number): string | null {
  const listing = run(["dscl", ".", "-list", scope, attr], {
    check: false,
    capture: true,
  }).stdout;
  for (const line of listing.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.pop() === String(id) && parts.length > 0) {
      return parts.join(" ");
    }
  }
  return null;
}

export function recordNumber(record: string, key: string): number | null {
  const raw = recordAttr(record, key);
  return raw === null ? null : parseUint(raw);
}

export function serviceIdsFromRecord(record: string | null): ServiceIds | null {
  if (record === null) return null;
  const uid = recordNumber(record, "UniqueID");
  const gid = recordNumber(record, "PrimaryGroupID");
  return uid === null || gid === null ? null : { uid, gid };
}

export function dscl(args: string[], opts?: RunOptions): SpawnResult {
  return sudo(["dscl", ".", ...args], opts);
}

// The record a `dscl -read` prints, or null when absent; `unprivileged` covers the account probe
// that runs before any sudo ticket.
export function readDsclRecord(
  dn: string,
  unprivileged = false,
): string | null {
  const result = unprivileged
    ? run(["dscl", ".", "-read", dn], { check: false, capture: true })
    : dscl(["-read", dn], { check: false, capture: true });
  return result.status === 0 ? result.stdout : null;
}

// The account is the source of truth for the ids, so a custom install survives a later
// `mcr install`; this read needs no sudo.
export function readServiceIds(): ServiceIds | null {
  return serviceIdsFromRecord(readDsclRecord(`/Users/${RUSER}`, true));
}

// The ids this install uses; a flag can only describe a fresh account, since an installed
// account's ids are part of the system.
export function serviceIdsForAccount(
  existing: ServiceIds | null,
  flags: Partial<ServiceIds> = {},
): ServiceIds {
  if (existing === null) {
    return { uid: flags.uid ?? RUID, gid: flags.gid ?? RGID };
  }
  for (const kind of ["uid", "gid"] as const) {
    const chosen = flags[kind];
    if (chosen === undefined || chosen === existing[kind]) continue;
    die(
      `--service-${kind} ${chosen} does not match the existing ${RUSER} (${kind} ${existing[kind]}); changing the ids of an installed account is not supported — ${RESET_SERVICE_ACCOUNT_HINT} first`,
      EXIT_USAGE,
    );
  }
  return existing;
}
