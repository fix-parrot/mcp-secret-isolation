"use strict";

// The doctor tests' shared fixture: the secure config the admin socket answers with, the socket
// itself, and the files an installed machine has. Both tests/doctor-rows.test.js and
// tests/doctor-pin-socket.test.js build a doctor run on it, so a row that changes shape is one
// change here and not two. `node --test` does not collect this file: only `*.test.js` is. The
// artifact loader and the env pinning are tests/helpers.js's; this file is what the two doctor
// files agree on.

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { mcr, offlineEnv, tempDir, useEnv } = require("./helpers");

// The stdio servers a secure config can answer with. Each row the secure surface prints needs a
// server it can judge, and a test asks for the ones it asserts on.
const SECURE_SERVERS = {
  probe: { type: "stdio", command: "/bin/sh", args: [], description: "probe" },
  writ: { type: "stdio", command: "/bin/cat", args: [], description: "writ" },
};

// The secure config the admin socket answers with, as the text the bridge's `config` command
// prints: the named servers, in the order a test names them.
function secureConfig(...names) {
  const mcpServers = {};
  for (const name of names) mcpServers[name] = SECURE_SERVERS[name];
  return JSON.stringify({ mcpServers });
}

// The reply must end with the exit trailer the bridge client expects.
function trailer(code) {
  return mcr.__test.formatExitTrailer(code);
}

// The admin socket the doctor asks: `config`, `secrets` and `tools`, one reply per connection; a
// request that is none of those gets no reply, so the client's own trailer rule fails a new request
// instead of letting it pass silently. `toolsFailFor` names the servers whose `tools` answer fails;
// `onSecrets` runs just before the secret list is answered, where a test can change the world.
async function stubAdmin(
  t,
  configText,
  code = 0,
  { toolsFailFor = [], onSecrets = null } = {},
) {
  const dir = tempDir(t, "mcr-doctor-");
  const server = net.createServer((conn) => {
    conn.on("error", () => {});
    let text = "";
    conn.on("data", (chunk) => {
      text += chunk;
      if (!text.includes("\n")) return;
      const args = JSON.parse(text.trim());
      const command = args[0];
      if (command === "config") conn.write(`${configText}${trailer(code)}`);
      else if (command === "secrets") {
        if (onSecrets !== null) onSecrets();
        conn.write(`MCR_SEED_KEY\n${trailer(0)}`);
      } else if (command === "tools") {
        const failed = toolsFailFor.includes(args[1]);
        conn.write(`tools ${args[1]}\n${trailer(failed ? 1 : 0)}`);
      }
      conn.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.join(dir, "admin.sock"), resolve);
  });
  t.after(() => server.close());
  useEnv(t, { MCR_RUN_DIR: dir });
  return { env: { MCR_RUN_DIR: dir } };
}

// The rest of an installed machine, minus the sudo timestamp: the pin the version rows compare
// against, and the bridge plist with the arguments those rows expect. `offlineEnv` gives the HOME,
// so nothing here reaches the home the developer runs the suite from.
function installedEnv(t, overrides = {}) {
  const env = offlineEnv(t, overrides);
  fs.mkdirSync(path.dirname(mcr.__test.versionFile(env.HOME)), { recursive: true });
  // A value the default is not (4.0.2), so a version row that names it can only have read this
  // file; tests/doctor-rows.test.js asserts one row by this very number.
  fs.writeFileSync(mcr.__test.versionFile(env.HOME), "4.0.9\n");
  fs.writeFileSync(env.MCR_BRIDGE_PLIST, mcr.__test.plistXml(mcr.__test.bridgePlistDict()));
  return env;
}

module.exports = { installedEnv, secureConfig, stubAdmin };
