/** The root-only `_priv install-server` entry: the flag line, its validation and dispatch to the
 * package or command install. entry.ts dispatches `_priv install-server` here, and requireRoot
 * refuses any other caller. */

"use strict";

import { EXIT_FAILURE, EXIT_USAGE, die, envFlagOf } from "./core";
import { parseArgsOrDie } from "./args";
import { requireRoot } from "./process";
import {
  checkDescription,
  checkServerName,
  validateEnvFlag,
} from "./config";
import { installNpm } from "./install-package";
import { installCustom } from "./install-register";

export const INSTALL_SERVER_USAGE = `usage: mcr install-server --name NAME --description TEXT
       (--npm SPEC | --local PATH | --command PATH) [--entry FILE]
       [--arg ARG] [--copy PATH] [--env NAME[=VALUE]]

Installs a stdio server into the secure router (uses sudo).`;

// The values the parser below produces: derived from it, so a flag added there is a flag here too.
type InstallServerValues = ReturnType<typeof parseInstallServerArgs>;

function parseInstallServerArgs(argv: string[]) {
  const { values } = parseArgsOrDie({
    args: argv,
    options: {
      name: { type: "string" },
      description: { type: "string" },
      npm: { type: "string" },
      local: { type: "string" },
      command: { type: "string" },
      entry: { type: "string" },
      arg: { type: "string", multiple: true },
      copy: { type: "string", multiple: true },
      env: { type: "string", multiple: true, default: [] },
    },
  });
  if (values.name === undefined) die("--name is required", EXIT_USAGE);
  if (values.description === undefined) {
    die("--description is required", EXIT_USAGE);
  }
  return {
    ...values,
    name: values.name,
    description: values.description,
    env: normalizeEnvArgs(values.env),
  };
}

// The argv the human side sends, in the value shape and source table this parser owns, so a
// flag cannot be added on one side only.
export function installServerArgv(values: InstallServerValues): string[] {
  const { flag, spec } = installSourceOf(values);
  return [
    flag,
    spec,
    "--name",
    values.name,
    "--description",
    values.description,
    ...values.env.flatMap((env) => ["--env", env]),
  ];
}

function normalizeEnvArgs(items: string[]): string[] {
  return items.map((item) =>
    envFlagOf(
      validateEnvFlag(item, { code: EXIT_FAILURE, argvHint: false }),
    ),
  );
}

type SourceKind = "npm" | "local" | "command";

// The one source the command was given: a flag, its kind and its value travel together, so the
// error text and the dispatch read the same pair.
type InstallSource = { flag: string; kind: SourceKind; spec: string };

const SOURCE_FLAGS: ReadonlyArray<{ flag: string; kind: SourceKind }> = [
  { flag: "--npm", kind: "npm" },
  { flag: "--local", kind: "local" },
  { flag: "--command", kind: "command" },
];

function installSourceOf(values: InstallServerValues): InstallSource {
  const sources = SOURCE_FLAGS.flatMap(({ flag, kind }) => {
    const spec = values[kind];
    return spec === undefined ? [] : [{ flag, kind, spec }];
  });
  if (sources.length > 1) {
    die(`use only one of ${sources.map((source) => source.flag).join(", ")}`);
  }
  const source = sources[0];
  if (source === undefined) {
    die("one of --npm, --local or --command is required");
  }
  if (source.spec === "") die(`${source.flag} must not be empty`);
  return source;
}

// One strategy per source kind; the dispatch reads `kind`, never the flag string again.
// Both package sources share one install: the sources differ only in `kind`, so a step cannot land
// in the npm path and be forgotten in the local one.
const installPackageSource = (
  { spec }: InstallSource,
  { name, description, entry, env }: InstallServerValues,
  kind: "npm" | "local",
) => installNpm({ name, description, spec, entry, envs: env, kind });

const INSTALLERS: Record<
  SourceKind,
  (source: InstallSource, values: InstallServerValues) => Promise<void>
> = {
  npm: (source, values) => installPackageSource(source, values, "npm"),
  local: (source, values) => installPackageSource(source, values, "local"),
  command: (source, values) =>
    installCustom(
      {
        name: values.name,
        description: values.description,
        command: source.spec,
        args: values.arg ?? [],
        envs: values.env,
      },
      values.copy ?? [],
    ),
};

export function privInstallServer(argv: string[]): void | Promise<void> {
  requireRoot("install-server");
  const values = parseInstallServerArgs(argv);
  checkServerName(values.name, { code: EXIT_FAILURE });
  checkDescription(values.description, { code: EXIT_FAILURE, onEmpty: "die" });
  const source = installSourceOf(values);
  return INSTALLERS[source.kind](source, values);
}
