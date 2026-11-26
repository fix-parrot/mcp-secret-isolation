/** The bridge's exit trailer: the one wire fact both the privileged daemon and the human client
 * read, so the daemon never loads the client module. Imports core for the failure code only. */

"use strict";

import { EXIT_FAILURE } from "./core";

// The admin reply ends with the trailer, its own last line carrying the command's exit code; the
// daemon writes it and the client parses it.
export const EXIT_TRAILER_NAME = "__MCR_EXIT__";
const EXIT_TRAILER_LINE_RE = new RegExp(`^${EXIT_TRAILER_NAME} (\\d+)$`);

export function formatExitTrailer(code: number): string {
  return `\n${EXIT_TRAILER_NAME} ${code}\n`;
}

// The trailer is the last line of the reply: "\n__MCR_EXIT__ <code>\n"; the reply text excludes it.
export function parseExitTrailer(fullText: string): {
  text: string;
  code: number;
  trailer: boolean;
} {
  const end = fullText.length - 1;
  const start =
    fullText[end] === "\n" ? fullText.lastIndexOf("\n", end - 1) : -1;
  if (start === -1) return { text: fullText, code: EXIT_FAILURE, trailer: false };
  const trailer = EXIT_TRAILER_LINE_RE.exec(fullText.slice(start + 1, end));
  if (trailer === null) return { text: fullText, code: EXIT_FAILURE, trailer: false };
  return {
    text: fullText.slice(0, start),
    code: Number.parseInt(trailer[1] ?? String(EXIT_FAILURE), 10),
    trailer: true,
  };
}

// A line shaped like the exit trailer is protocol; a real output line merely starting with the
// marker passes.
export function isTrailerLine(line: string): boolean {
  return EXIT_TRAILER_LINE_RE.test(line);
}
