/** Client setup: the printed commands that connect a client to the launchers. Imports
 * broker-protocol, paths and process; never reads or writes a client file. */

"use strict";

import { BROKER_BASE_URL, BROKER_PLACEHOLDER } from "./broker-protocol";
import {
  launcherMcp,
  launcherUserRouter,
  opencodeConfigHomePath,
} from "./paths";
import { which } from "./process";

const CLIENTS = [
  { id: "opencode", display: "OpenCode", addFlags: ["--global"] },
  { id: "claude", display: "Claude Code", addFlags: ["--scope", "user"] },
  { id: "codex", display: "Codex", addFlags: [] },
] as const;

type ClientRow = (typeof CLIENTS)[number];

const LAUNCHED_SERVERS = [
  { name: "mcp-compress-router", launcher: launcherMcp },
  { name: "mcp-user", launcher: launcherUserRouter },
];

// The rows by id, for a caller that starts from a name; a printed command takes the row itself.
export const CLIENT_BY_ID: Record<ClientRow["id"], ClientRow> = Object.fromEntries(
  CLIENTS.map((client) => [client.id, client]),
) as Record<ClientRow["id"], ClientRow>;

export function mcpAddCommand(
  client: ClientRow,
  name: string,
  launcher: string,
): string {
  return [client.id, "mcp", "add", name, ...client.addFlags, "--", launcher].join(
    " ",
  );
}

// The broker's client wiring: the provider configuration a human edits, the commands that replace
// the account with the placeholder and the ones that restore the real key. mcr prints these steps
// and never edits a client file.
type BrokerClient = {
  display: string;
  configFile: string;
  // The block that points the provider at the broker, as the client's file spells it.
  providerBlock: (provider: string) => string[];
  // One note about the file's older form, when the client has one.
  configNote?: string;
  // The commands that replace the provider account with the placeholder.
  placeholderSteps: (provider: string) => string[];
  // The numbered steps that return to the direct provider.
  returnSteps: (provider: string) => string[];
};

// The one client the broker wiring prints steps for. A second client adds a row here and turns the
// two renderers below back into a loop over a registry.
const OPENCODE_V2_BROKER: BrokerClient = {
  display: "OpenCode V2",
  configFile: opencodeConfigHomePath(),
  providerBlock: (provider) => [
    '  "providers": {',
    `    "${provider}": { "settings": { "baseURL": "${BROKER_BASE_URL}" } }`,
    "  }",
  ],
  configNote: 'If the file still has "provider.options.baseURL", remove that block.',
  placeholderSteps: (provider) => [
    `  opencode auth logout ${provider} <label>`,
    "  # without a label the command opens a picker",
    `  opencode auth login ${provider} --method key`,
    `  # paste: ${BROKER_PLACEHOLDER}`,
    "  opencode auth list",
  ],
  // The row's own configFile, not a second call to opencodeConfigHomePath().
  returnSteps: (provider) => [
    `  1. remove the "${provider}" baseURL from ${OPENCODE_V2_BROKER.configFile}`,
    `  2. opencode auth login ${provider} --method key   # the real key`,
    "  3. opencode auth list",
  ],
};

// The install steps: the OpenCode V2 block, then the note that another client does the same in its
// own configuration.
export function brokerClientSteps(provider: string): string[] {
  const lines = [
    `The broker works with any client that sets the provider base URL to ${BROKER_BASE_URL} and a placeholder key.`,
    "",
    `${OPENCODE_V2_BROKER.display}: point the provider at the broker. Add this to ${OPENCODE_V2_BROKER.configFile}:`,
    ...OPENCODE_V2_BROKER.providerBlock(provider),
  ];
  if (OPENCODE_V2_BROKER.configNote !== undefined) {
    lines.push(OPENCODE_V2_BROKER.configNote);
  }
  lines.push(
    "",
    "Replace the provider account with the placeholder:",
    ...OPENCODE_V2_BROKER.placeholderSteps(provider),
    `The list must show only ${BROKER_PLACEHOLDER}. A real key left in the store keeps the isolation off.`,
    "",
    "In another client, set the base URL and the placeholder in that client's own provider configuration.",
  );
  return lines;
}

// The return steps: the same client facts in reverse.
export function brokerClientReturnSteps(provider: string): string[] {
  return [
    "",
    "Return the client to the direct provider. Remove the provider base URL and sign in with the real key.",
    `${OPENCODE_V2_BROKER.display}:`,
    ...OPENCODE_V2_BROKER.returnSteps(provider),
    "In another client, do the same in that client's own configuration.",
  ];
}

export function clientSetup(
  has: (command: string) => boolean = (command) => which(command) !== null,
): string[] {
  const lines: string[] = ["Connect your client:"];
  const found = CLIENTS.filter((client) => has(client.id));
  if (found.length === 0) {
    lines.push("  No client command found on PATH.");
  }
  for (const client of found) {
    lines.push(`  ${client.display}:`);
    for (const server of LAUNCHED_SERVERS) {
      lines.push(`    ${mcpAddCommand(client, server.name, server.launcher())}`);
    }
  }
  lines.push("  Cursor, VS Code and other clients: README.md, section Client setup.");
  lines.push("  Launchers:");
  lines.push(`    ${launcherMcp()}`);
  lines.push(`    ${launcherUserRouter()}`);
  return lines;
}
