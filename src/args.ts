/** The CLI argument parser: one strict node:util parse that reports a usage error. Sits above
 * core, which stays free of node:util. */

"use strict";

import {
  parseArgs,
  type ParseArgsConfig,
  type ParseArgsOptionsConfig,
} from "node:util";

import { EXIT_USAGE, die, messageOf } from "./core";

// The strict shape every command parse uses: one options schema, strict, and the positionals
// policy the caller names.
export type ParseConfig<O extends ParseArgsOptionsConfig> = {
  args: readonly string[];
  allowPositionals: boolean;
  strict: true;
  options: O;
};

// The parsed result of a command parse, for a caller that types its handler around it.
export type ParsedCommand<
  O extends ParseArgsOptionsConfig = ParseArgsOptionsConfig,
> = ReturnType<typeof parseArgs<ParseConfig<O>>>;

// The options schema type itself, so entry.ts needs no node:util import for its generics.
export type { ParseArgsOptionsConfig } from "node:util";

export function parseArgsOrDie<T extends ParseArgsConfig>(
  config: T,
): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (err) {
    die(messageOf(err), EXIT_USAGE);
  }
}
