/** Terminal prompts and the admin usage block. Imports core only. */

"use strict";

import * as fs from "node:fs";

import {
  ADMIN_COMMAND_SPECS,
  EXIT_FAILURE,
  EXIT_INTERRUPT,
  EXIT_OK,
  McrExit,
  die,
  info,
  secretValueProblem,
  sleepSync,
  usageExit,
  usageRows,
} from "./core";

type RawLineResult = {
  value: string | null;
  cancelled: boolean;
};

const KEY_CTRL_C = 0x03;
const KEY_CTRL_D = 0x04;
const KEY_LF = 0x0a;
const KEY_CR = 0x0d;
const KEY_DELETE = 0x7f;
const KEY_BACKSPACE = 0x08;
const POLL_INTERVAL_MS = 10;

type ByteResult = number | "eof" | "again";

function readByte(fd: number): ByteResult {
  const byte = Buffer.alloc(1);
  try {
    const count = fs.readSync(fd, byte, 0, 1, null);
    return count === 0 ? "eof" : byte[0]!;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EOF") return "eof";
    if ((err as NodeJS.ErrnoException).code === "EAGAIN") return "again";
    throw err;
  }
}

type Line = {
  append(code: number): void;
  backspace(): void;
  finish(): string;
};

function newLine(): Line {
  const bytes: number[] = [];
  return {
    append(code) {
      bytes.push(code);
    },
    backspace() {
      bytes.pop();
    },
    finish() {
      return Buffer.from(bytes).toString("utf8");
    },
  };
}

// The terminal read loop: one byte at a time, sleeping on EAGAIN, until the prompt's own byte
// policy ends the line or input closes.
type ByteStep = (byte: number) => RawLineResult | "continue";

function readLineWith(
  step: ByteStep,
  onEof: () => RawLineResult,
): RawLineResult {
  for (;;) {
    const byte = readByte(0);
    if (byte === "again") {
      sleepSync(POLL_INTERVAL_MS);
      continue;
    }
    if (byte === "eof") return onEof();
    const result = step(byte);
    if (result !== "continue") return result;
  }
}

// A plain line ends on a line feed; a partial line at EOF is kept, and an empty one is no input.
function readPlainLine(): RawLineResult {
  const line = newLine();
  return readLineWith(
    (byte) => {
      if (byte === KEY_LF) return { value: line.finish(), cancelled: false };
      line.append(byte);
      return "continue";
    },
    () => {
      const text = line.finish();
      return { value: text === "" ? null : text, cancelled: false };
    },
  );
}

// The hidden prompt: CR or LF ends the line, Ctrl-C cancels, Ctrl-D or EOF is no input, and
// backspace or delete removes the last byte.
function readSecretLine(): RawLineResult {
  const line = newLine();
  return readLineWith(
    (byte) => {
      if (byte === KEY_CTRL_C) return { value: null, cancelled: true };
      if (byte === KEY_CTRL_D) return { value: null, cancelled: false };
      if (byte === KEY_LF || byte === KEY_CR) {
        return { value: line.finish(), cancelled: false };
      }
      if (byte === KEY_DELETE || byte === KEY_BACKSPACE) {
        line.backspace();
        return "continue";
      }
      line.append(byte);
      return "continue";
    },
    () => ({ value: null, cancelled: false }),
  );
}

// `secret` selects the hidden prompt: raw mode, backspace, Ctrl-C, Ctrl-D and a carriage return
// end the line. A plain line ends on a line feed; a trailing CR (CRLF) is dropped here, so the
// line-ending policy stays inside this module, and a partial line at EOF is kept.
function readRawLine(secret: boolean): RawLineResult {
  if (!secret) {
    const read = readPlainLine();
    return { ...read, value: read.value?.replace(/\r+$/, "") ?? null };
  }
  process.stdin.setRawMode(true);
  try {
    return readSecretLine();
  } finally {
    process.stdin.setRawMode(false);
  }
}

// A partial line at EOF is kept for the admin secret path.
export function readLineSync(): string | null {
  return readRawLine(false).value;
}

// The usage block is rendered from the admin command table in core, so a command's name, arity
// and help text have one definition.
const ADMIN_USAGE_COLUMN = 48;

function adminUsageText(): string {
  const rows = Object.values(ADMIN_COMMAND_SPECS)
    .filter((spec) => !("hidden" in spec))
    .map((spec) => ({ line: `  ${spec.synopsis}`, text: spec.text }));
  return ["usage: mcr-admin <command>", ...usageRows(rows, ADMIN_USAGE_COLUMN)]
    .join("\n");
}

export const ADMIN_USAGE = adminUsageText();

export function adminUsage(): never {
  usageExit(`${ADMIN_USAGE}\n`);
}

// --- prompts ---

// The one prompt writer: the default answer in brackets, one trailing space.
function printPrompt(prompt: string, defaultValue = ""): void {
  const suffix = defaultValue ? ` [${defaultValue}]` : "";
  process.stdout.write(`${prompt}${suffix}: `);
}

// The no-input policy for a plain prompt: on a terminal a closed line is a cancel (exit 0); a pipe
// has no way to answer, so the command stops with the caller's sentence.
function requireTerminalInput(context: string): never {
  if (process.stdin.isTTY) {
    process.stdout.write("\n");
    throw new McrExit(EXIT_OK);
  }
  die(`no input: ${context}`);
}

export function ask(prompt: string, defaultValue = ""): string {
  printPrompt(prompt, defaultValue);
  const line = readLineSync();
  if (line === null) {
    requireTerminalInput("run this command in a terminal");
  }
  const answer = line.trim();
  return answer || defaultValue;
}

function readUntil<T>(
  read: () => T,
  accept: (value: T) => boolean,
  onReject: (value: T) => void,
): T {
  for (;;) {
    const value = read();
    if (accept(value)) return value;
    onReject(value);
  }
}

export function askRequired(prompt: string): string {
  return readUntil(
    () => ask(prompt),
    (answer) => answer !== "",
    () => info("(required)"),
  );
}

export function askYes(prompt: string, defaultYes = true): boolean {
  const answer = ask(`${prompt} (y/n)`, defaultYes ? "y" : "n").toLowerCase();
  return answer.startsWith("y");
}

export function askSecret(prompt: string): string {
  if (!process.stdin.isTTY) {
    die("no input: the secret value is prompted in a terminal, not through a pipe");
  }
  let problem: "empty" | "invalid" | null; // the accept check sets it; the retry line prints it
  return readUntil(
    () => {
      printPrompt(prompt);
      // Raw mode turns Ctrl-C into a byte, so the terminal is always restored.
      const { value, cancelled } = readRawLine(true);
      process.stdout.write("\n");

      if (cancelled) {
        throw new McrExit(EXIT_INTERRUPT);
      }
      if (value === null) {
        die("no input: the secret value is prompted in a terminal");
      }
      return value;
    },
    (value) => (problem = secretValueProblem(value)) === null,
    () =>
      info(
        problem === "invalid"
          ? "(the value must not contain quotes, spaces or backslashes)"
          : "(required)",
      ),
  );
}

export function confirm(question: string): void {
  if (!askYes(question, false)) {
    throw new McrExit(EXIT_FAILURE);
  }
}
