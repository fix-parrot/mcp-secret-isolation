/** The `mcr add` pipeline: the interactive and flag forms, the routing decision and the prompts.
 * Imports core, prompt, config, bridge-client, restart, user-router and install. */

"use strict";

import {
  DESCRIPTION_FLAG,
  HEADER_FLAG,
  bareEnvRefs,
  die,
  hasEnvRef,
  info,
  usageError,
  type EnvValue,
} from "./core";
import { ask, askRequired, askSecret, askYes } from "./prompt";
import {
  checkDescription,
  checkServerName,
  hasLiteralSecret,
  isHttpUrl,
  localSpecKind,
  normalizeHeaderFlags,
  secretNameProblem,
  userRouterSafe,
  validateEnvFlag,
} from "./config";
import {
  bridgeOrDie,
  requireStoredSecrets,
  setSecretViaBridge,
} from "./bridge-client";
import { markClientRestart } from "./restart";
import {
  addUserEntry,
  userServerEntry,
  type LiteralEnvValue,
} from "./user-router";
import { installStdioServer } from "./install";

// A bare NAME means "secret already stored in secrets.env"; NAME=VALUE is a literal value.
async function collectEnvInteractive(): Promise<EnvValue[]> {
  const envs: EnvValue[] = [];
  process.stdout.write("Environment variables (empty name to finish).\n");
  for (;;) {
    const name = ask("  env var name");
    if (!name) return envs;
    const nameProblem = secretNameProblem(name);
    if (nameProblem === "invalid") {
      info("(invalid name)");
      continue;
    }
    if (nameProblem === "reserved") {
      info("(reserved name)");
      continue;
    }
    if (askYes("  is it a secret (stored in secrets.env)?", true)) {
      const value = askSecret(`  value for ${name}`);
      await setSecretViaBridge(name, value);
      envs.push({ kind: "secret", name });
    } else {
      const value = ask("  value");
      if (hasLiteralSecret(value)) {
        die(
          `the value for ${name} looks like a literal secret; answer yes to store it in secrets.env`,
        );
      }
      envs.push({ kind: "literal", name, value });
    }
  }
}

// The positionals of the flag form, one spelling for the usage block, the parser's error and the
// help row in entry.ts.
const ADD_POSITIONALS = "<name> <target>";
export const ADD_SYNOPSIS = `[${ADD_POSITIONALS}]`;

export const ADD_USAGE = `usage: mcr add
       mcr add ${ADD_POSITIONALS} --description TEXT <url | package | path>
               [--env NAME[=VALUE]] [--header "Name: value"]

Without arguments mcr asks every value. With a name it never prompts and never
logs in: run 'mcr login <name>' afterwards. A URL goes to the secure router, a
package or a path without secrets goes to the user router. A bare --env NAME
is a secret already stored with 'mcr secret <NAME>'; a \${VAR} value is resolved
from secrets.env too. A literal secret never travels in argv. A --header value
is sent as-is, so an HTTP server with a static token takes
--header "Authorization: Bearer \${NAME}" instead of an OAuth login.`;

export type AddRequest = {
  name: string;
  description: string;
  target: string;
  envs: EnvValue[];
  headers: string[];
};

// The `mcr add` flags and positionals the dispatcher parsed; addArgsEmpty alone decides the form.
export type AddArgs = {
  description: string | undefined;
  env: string[];
  header: string[];
  positionals: string[];
};

// The flag form cannot prompt: it refuses a missing secret with the command that stores one, and prints the next step instead of offering a login.
type AddPrompting = {
  checkSecrets: (request: AddRequest) => Promise<void>;
  afterHttp: (request: AddRequest) => Promise<void>;
};

// The flags carry no secret values, so every entry is validated at parse time instead of in the
// hidden prompt.
function parseAddArgs(args: AddArgs): AddRequest {
  const { description, env, header, positionals } = args;
  if (positionals.length < 2) {
    usageError(`usage: mcr add ${ADD_POSITIONALS} --description TEXT`);
  }
  if (positionals.length > 2) {
    usageError(`unexpected argument: ${positionals[2]}`);
  }
  if (description === undefined || description === "") {
    usageError("--description is required");
  }
  const [name, target] = positionals;
  return {
    name: name!,
    description,
    target: target!,
    envs: env.map((item) => validateEnvFlag(item)),
    headers: normalizeHeaderFlags(header),
  };
}

// A non-interactive run cannot ask for a missing secret, so it stops with the
// command that writes one; bare env names and ${VAR} refs in env values and headers are the lookups.
async function assertSecretsStored(request: AddRequest): Promise<void> {
  const { envs, headers } = request;
  const wanted = new Set<string>();
  const texts = [
    ...envs.map((env) => (env.kind === "literal" ? env.value : "")),
    ...headers.map((header) => header.slice(header.indexOf(":") + 1)),
  ];
  for (const env of envs) {
    if (env.kind === "secret") wanted.add(env.name);
  }
  for (const text of texts) {
    // ${VAR:-fallback} carries its own value, so only a bare reference needs the secret to exist.
    for (const name of bareEnvRefs(text)) wanted.add(name);
  }
  if (wanted.size === 0) return;
  await requireStoredSecrets(wanted, "stored");
}

async function addHttpServer(
  request: AddRequest,
  prompting: AddPrompting,
): Promise<void> {
  const { name, description, target, envs, headers } = request;
  if (envs.length > 0) {
    usageError("--env is not supported for an HTTP server");
  }
  if (headers.length > 0) await prompting.checkSecrets(request);
  await bridgeOrDie(
    [
      "add-http",
      name,
      target,
      DESCRIPTION_FLAG,
      description,
      ...headers.flatMap((header) => [HEADER_FLAG, header]),
    ],
    "could not add the HTTP server",
  );
  await prompting.afterHttp(request);
}

async function addSecureStdioServer(
  request: AddRequest,
  prompting: AddPrompting,
): Promise<void> {
  const { name, description, target, envs } = request;
  await prompting.checkSecrets(request);
  installStdioServer({
    source: localSpecKind(target) === null ? "npm" : "local",
    target,
    name,
    description,
    envs,
  });
}

// The entry is built only from literal env values: the placement check below refuses a bare
// secret before this runs, so no user-router entry can reference secrets.env.
function literalEnvs(envs: EnvValue[]): LiteralEnvValue[] {
  return envs.filter((env): env is LiteralEnvValue => env.kind === "literal");
}

const FLAG_PROMPTING: AddPrompting = {
  checkSecrets: assertSecretsStored,
  afterHttp: async ({ name, headers }) => {
    if (headers.some((header) => hasEnvRef(header))) {
      info(`${name} sends its header value from secrets.env; no login needed`);
    } else if (headers.length > 0) {
      info(`${name} sends its configured header; no login needed`);
    } else {
      info(`run 'mcr login ${name}' to authenticate`);
    }
  },
};

async function applyAdd(
  request: AddRequest,
  prompting: AddPrompting,
): Promise<void> {
  const { name, description, target, headers } = request;
  checkServerName(name);
  checkDescription(description);

  if (isHttpUrl(target)) {
    await addHttpServer(request, prompting);
  } else if (headers.length > 0) {
    usageError("--header is only for an HTTP server");
  } else {
    // One list decides the placement and becomes the written entry: a bare secret is not a
    // literal value, so such a request never builds a user-router entry at all.
    const envs = literalEnvs(request.envs);
    const entry =
      envs.length === request.envs.length
        ? userServerEntry({ name, description, target, envs })
        : null;
    if (entry !== null && userRouterSafe(entry)) {
      addUserEntry(name, entry);
    } else {
      await addSecureStdioServer(request, prompting);
    }
  }
  markClientRestart("config", name);
}

// The interactive form offers a login; the login flow itself lives above this module, so the
// caller passes that callback in. Its secrets are stored as the prompts run
// (collectEnvInteractive), so the interactive form needs no secret check.
async function addInteractive(
  afterHttp: AddPrompting["afterHttp"],
): Promise<void> {
  const name = askRequired("Server name");
  checkServerName(name);
  const description = askRequired("Description (shown to the model)");
  const target = askRequired("URL / npm package / local path");
  const envs: EnvValue[] = isHttpUrl(target)
    ? []
    : await collectEnvInteractive();
  await applyAdd(
    { name, description, target, envs, headers: [] },
    { checkSecrets: async () => {}, afterHttp },
  );
}

function addArgsEmpty(args: AddArgs): boolean {
  return (
    args.positionals.length === 0 &&
    args.description === undefined &&
    args.env.length === 0 &&
    args.header.length === 0
  );
}

export async function cmdAdd(
  hooks: Pick<AddPrompting, "afterHttp">,
  args: AddArgs,
): Promise<void> {
  if (addArgsEmpty(args)) {
    await addInteractive(hooks.afterHttp);
    return;
  }
  await applyAdd(parseAddArgs(args), FLAG_PROMPTING);
}
