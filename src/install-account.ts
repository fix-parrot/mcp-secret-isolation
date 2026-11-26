/** The service account and id layer: install flags, the account read, create and re-lock
 * steps. The dscl primitives it calls live in dscl.ts; install.ts re-exports this module for the
 * install path and the test seam. */

"use strict";

import {
  DEFAULT_SERVICE_IDS,
  RGROUP,
  RUSER,
  SERVICE_ID_MAX,
  SERVICE_ID_MIN,
  EXIT_USAGE,
  die,
  info,
  parseUint,
  say,
  warn,
} from "./core";
import { parseArgsOrDie } from "./args";
import { RHOME } from "./paths";
import {
  RESET_SERVICE_ACCOUNT_HINT,
  dscl,
  idOccupant,
  readDsclRecord,
  readServiceIds,
  recordAttr,
  recordNumber,
  serviceIdsForAccount,
  serviceIdsFromRecord,
  type ServiceIds,
} from "./dscl";

// The (uid, gid) pair as one description: the two kinds, in the order the messages name them.
const SERVICE_ID_KINDS = ["uid", "gid"] as const;
type IdKind = (typeof SERVICE_ID_KINDS)[number];

// The two install id flags: the CLI schema in entry.ts and parseServiceIds below read one schema.
export const SERVICE_ID_OPTIONS = {
  "service-uid": { type: "string" },
  "service-gid": { type: "string" },
} as const;

// The install flags. An absent flag means "use the default"; the digit shape and the range check
// for both ids are here, so a caller that parsed the flags passes values, not an argv.
export function serviceIdsFromFlags(
  flags: Partial<Record<IdKind, string | undefined>>,
): Partial<ServiceIds> {
  const ids: Partial<ServiceIds> = {};
  for (const kind of SERVICE_ID_KINDS) {
    const raw = flags[kind];
    if (raw === undefined) continue;
    const value = parseUint(raw);
    if (value === null) {
      die(`--service-${kind} must be a number: ${raw}`, EXIT_USAGE);
    }
    if (value < SERVICE_ID_MIN || value > SERVICE_ID_MAX) {
      die(
        `--service-${kind} ${value} is outside ${SERVICE_ID_MIN}-${SERVICE_ID_MAX}, the macOS system range`,
        EXIT_USAGE,
      );
    }
    ids[kind] = value;
  }
  return ids;
}

// The argv form, for a caller that holds the install flags as words.
export function parseServiceIds(argv: string[]): Partial<ServiceIds> {
  const { values } = parseArgsOrDie({
    args: argv,
    options: SERVICE_ID_OPTIONS,
  });
  return serviceIdsFromFlags({
    uid: values["service-uid"],
    gid: values["service-gid"],
  });
}

export function resolveServiceIds(flags: Partial<ServiceIds> = {}): ServiceIds {
  return serviceIdsForAccount(readServiceIds(), flags);
}

function ensureServiceGroup(gid: number, record: string | null): void {
  if (record === null) {
    dscl(["-create", `/Groups/${RGROUP}`]);
    dscl(["-create", `/Groups/${RGROUP}`, "PrimaryGroupID", String(gid)]);
    return;
  }
  const actual = recordNumber(record, "PrimaryGroupID");
  if (actual !== gid) {
    die(
      `/Groups/${RGROUP} exists with gid ${actual ?? "(unreadable)"}, not ${gid}; remove the group and run mcr install again`,
    );
  }
}

// The account attributes the create step writes; the validation below reads the same table through an explicit allowlist.
function serviceUserAttrs(ids: ServiceIds): Record<string, string> {
  return {
    UserShell: "/usr/bin/false",
    RealName: "mcp-compress-router service user",
    UniqueID: String(ids.uid),
    PrimaryGroupID: String(ids.gid),
    NFSHomeDirectory: RHOME,
    IsHidden: "1",
  };
}

// RealName is a label and IsHidden is repaired rather than refused, so only these attributes identify the service account.
const SERVICE_USER_VALIDATED = [
  "UniqueID",
  "PrimaryGroupID",
  "NFSHomeDirectory",
  "UserShell",
] as const;

function assertServiceUserRecord(
  record: string,
  attrs: Record<string, string>,
): void {
  for (const key of SERVICE_USER_VALIDATED) {
    const value = attrs[key] ?? "";
    if (recordAttr(record, key) !== value) {
      die(
        `/Users/${RUSER} exists but is not the mcr service account (${key} is not ${value}); ${RESET_SERVICE_ACCOUNT_HINT}, then run mcr install again`,
      );
    }
  }
}

function createServiceUser(ids: ServiceIds): void {
  dscl(["-create", `/Users/${RUSER}`]);
  for (const [key, value] of Object.entries(serviceUserAttrs(ids))) {
    dscl(["-create", `/Users/${RUSER}`, key, value]);
  }
}

function ensureServiceUser(ids: ServiceIds, record: string | null): void {
  if (record !== null) {
    const attrs = serviceUserAttrs(ids);
    assertServiceUserRecord(record, attrs);
    const hidden = attrs["IsHidden"] ?? "";
    if (recordAttr(record, "IsHidden") !== hidden) {
      dscl(["-create", `/Users/${RUSER}`, "IsHidden", hidden]);
    }
    // mcr never sets a password: authentication data means someone else created it
    // with credentials and interactive login could reach the service user; sudo -u and launchd need none.
    if (recordAttr(record, "AuthenticationAuthority") !== null) {
      warn(
        `/Users/${RUSER} carries authentication data (AuthenticationAuthority); mcr never sets a password — review the account`,
      );
    }
    info("user already exists — re-locking it");
    return;
  }
  createServiceUser(ids);
}

// The "already taken" sentence, in the one spelling both ids use; the kind names the flag.
function reportTakenId(kind: IdKind, value: number, occupant: string): never {
  die(
    `${kind} ${value} is already taken by ${occupant}; mcr never picks another number. Free ${value} or pass --service-${kind} N with N in ${SERVICE_ID_MIN}-${SERVICE_ID_MAX}`,
  );
}

// Both ids are checked before the first change, so a refused install leaves no half-created group
// behind; each kind keeps its own guard (the dscl reads differ) and hands its record to ensure.
function refuseTakenIds(ids: ServiceIds): {
  group: string | null;
  user: string | null;
} {
  const groupRecord = readDsclRecord(`/Groups/${RGROUP}`);
  if (groupRecord === null) {
    const occupant = idOccupant("/Groups", "PrimaryGroupID", ids.gid);
    if (occupant !== null) reportTakenId("gid", ids.gid, occupant);
  }
  const userRecord = readDsclRecord(`/Users/${RUSER}`);
  if (serviceIdsFromRecord(userRecord) === null) {
    const occupant = idOccupant("/Users", "UniqueID", ids.uid);
    if (occupant !== null) reportTakenId("uid", ids.uid, occupant);
  }
  return { group: groupRecord, user: userRecord };
}

export function ensureUserAndGroup(ids: ServiceIds = DEFAULT_SERVICE_IDS): void {
  say("user and group");
  const records = refuseTakenIds(ids);
  ensureServiceGroup(ids.gid, records.group);
  ensureServiceUser(ids, records.user);
  // No password is set: the account has a false shell, is hidden, and sudo -u and launchd select it by uid without authentication.
}
