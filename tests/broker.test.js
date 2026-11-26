"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const mcr = require("../mcr");
const { captureReturn, useEnv } = require("./helpers");
const {
  BROKER,
  BROKER_DEAD_UPSTREAM,
  UPSTREAM_CASES,
  brokerEnv,
  captureConsoleError,
  closedPort,
  closeServer,
  healthz,
  listenLocal,
  listenStub,
  runBrokerSync,
  spawnNode,
  startBroker,
  startBrokerFixture,
  takenPort,
  waitUntil,
  writeSecrets,
} = require("./support");
const DEAD_UPSTREAM = BROKER_DEAD_UPSTREAM;
// The module exports its units for direct tests and starts only when run.
const brokerModule = import(pathToFileURL(BROKER).href);

function startUpstream(t) {
  return listenStub(t, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          headers: req.headers,
          authorization: req.headers.authorization ?? "",
          apiKey: req.headers["x-api-key"] ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
  });
}


function postEcho(port, body) {
  return fetch(`http://127.0.0.1:${port}/api/v1/echo`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body,
  });
}

async function startDirectBroker(t, options = {}) {
  const { createBrokerServer } = await brokerModule;
  const server = createBrokerServer(
    {
      port: 0,
      upstream: options.upstream ?? DEAD_UPSTREAM,
      secretName: "KEY",
      secretsPath: "/unused/secrets.env",
    },
    {
      fetch: options.fetch,
      readFile: () => "KEY=real-key\n",
    },
  );
  await listenLocal(server);
  t.after(async () => {
    server.closeAllConnections();
    await closeServer(server);
  });
  return server.address().port;
}

// The global fetch normalizes a URL before sending it; a raw path reaches the broker as written.
// One request whose headers are exactly the ones a client controls, so the sentinel of each entry
// is a value the upstream can only see if the broker forwarded it.
function rawRequest(port, { method, path: requestPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        ...(headers === undefined ? {} : { headers }),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("broker reports health and forwards the real key", async (t) => {
  const upstream = await startUpstream(t);
  const port = await startBrokerFixture(
    t,
    "OTHER=1\r\n# comment\r\nKEY=real-key\r\n",
    upstream,
  );

  const health = await healthz(port);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.requests, 0);

  const response = await postEcho(port, "hello");
  assert.equal(response.status, 200);
  const echoed = await response.json();
  assert.equal(echoed.authorization, "Bearer real-key");
  assert.equal(echoed.apiKey, "real-key");
  assert.equal(echoed.body, "hello");

  const after = await healthz(port);
  assert.equal(after.body.requests, 1);
});

// The drop set as an independent list: the broker's set must equal it (so deleting an entry fails
// here), and every name is asserted on the upstream side below. Two kinds need the set equality as
// their only pin: authorization and x-api-key, because the broker overwrites both after copying the
// client's headers, and host, because the HTTP client re-derives it even when a caller sets it.
// The other thirteen are also asserted by the value the upstream saw.
const DROP_SET = [
  "accept-encoding",
  "authorization",
  "connection",
  "content-encoding",
  "content-length",
  "cookie",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-api-key",
];

// The headers the transport regenerates for its own request: the upstream legitimately has them,
// so the assertion is that the client's value did not survive, not that the name is absent.
const TRANSPORT_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "host",
  "transfer-encoding",
]);

// The names the hop-by-hop test skips by name, so its three loops cannot drift apart: the two
// framing headers travel only on the chunked request, content-length only on the first one, and
// the broker overwrites the credential headers with its own key.
const CHUNKED_ONLY = new Set(["transfer-encoding", "trailer"]);
const CONTENT_LENGTH_ONLY = new Set(["content-length"]);
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key"]);

test("broker drops every entry of its hop-by-hop set", async (t) => {
  const { HOP_BY_HOP_HEADERS } = await brokerModule;
  assert.deepEqual(
    [...HOP_BY_HOP_HEADERS].sort(),
    [...DROP_SET].sort(),
    "the broker's drop set and the pinned list disagree",
  );

  const upstream = await startUpstream(t);
  const port = await startBrokerFixture(t, "KEY=real-key\n", upstream);

  const clientHeaders = {};
  for (const name of DROP_SET) {
    if (CHUNKED_ONLY.has(name) || CONTENT_LENGTH_ONLY.has(name)) {
      continue;
    }
    clientHeaders[name] = `client-${name}`;
  }
  clientHeaders["content-length"] = "5";
  const response = await rawRequest(port, {
    method: "POST",
    path: "/api/v1/echo",
    headers: { "content-type": "text/plain", ...clientHeaders },
    body: "hello",
  });
  assert.equal(response.status, 200, response.body);
  const seen = JSON.parse(response.body).headers;

  assert.equal(seen.authorization, "Bearer real-key");
  assert.equal(seen["x-api-key"], "real-key");
  for (const name of DROP_SET) {
    if (CHUNKED_ONLY.has(name)) continue;
    const expected = `client-${name}`;
    if (CREDENTIAL_HEADERS.has(name)) continue;
    if (TRANSPORT_HEADERS.has(name)) {
      assert.notEqual(seen[name], expected, `${name} reached the upstream`);
      continue;
    }
    assert.equal(seen[name], undefined, `${name} reached the upstream`);
  }

  const chunked = await rawRequest(port, {
    method: "POST",
    path: "/api/v1/echo",
    headers: {
      "content-type": "text/plain",
      "transfer-encoding": "chunked",
      trailer: "client-trailer",
    },
    body: "hello",
  });
  assert.equal(chunked.status, 200, chunked.body);
  const chunkedSeen = JSON.parse(chunked.body).headers;
  assert.notEqual(
    chunkedSeen["transfer-encoding"],
    "chunked",
    "the client transfer-encoding reached the upstream",
  );
  assert.notEqual(
    chunkedSeen.trailer,
    "client-trailer",
    "the client trailer reached the upstream",
  );
});

test("brokerHealth reads the broker health reply", async (t) => {
  const port = await startBrokerFixture(t, "KEY=real-key\n");

  assert.deepEqual(
    await mcr.__test.brokerHealth(`http://127.0.0.1:${port}`),
    { state: "ok", detail: `${DEAD_UPSTREAM} (requests: 0)` },
  );
});

test("broker reads the last duplicate key", async (t) => {
  const upstream = await startUpstream(t);
  const port = await startBrokerFixture(
    t,
    "KEY=old-key\nKEY=new-key\n",
    upstream,
  );

  const response = await postEcho(port, "hello");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).apiKey, "new-key");
});

function brokerValidateEnv(overrides = {}) {
  return {
    MCR_BROKER_PORT: "8787",
    MCR_BROKER_UPSTREAM: DEAD_UPSTREAM,
    MCR_BROKER_SECRET: "KEY",
    MCR_SECRETS: "/unused/secrets.env",
    ...overrides,
  };
}

async function validateUpstream(overrides = {}) {
  const { validateBrokerConfig } = await brokerModule;
  return validateBrokerConfig(brokerValidateEnv(overrides));
}

// The broker's own upstream rule, in one place for both tests that walk the shared table: an
// accepted URL is the origin with its trailing slashes stripped, a refused one a message naming the
// variable. The caller keeps its own assertions on top of these.
async function assertBrokerUpstream(url, accepted) {
  const config = await validateUpstream({ MCR_BROKER_UPSTREAM: url });
  assert.equal("error" in config, !accepted, url);
  if (accepted) {
    assert.equal(config.upstream, url.replace(/\/+$/, ""), url);
  } else {
    assert.match(config.error, /MCR_BROKER_UPSTREAM/, url);
  }
  return config;
}

test("broker returns 413 for a body above the limit", async (t) => {
  const port = await startBrokerFixture(t, "KEY=real-key\n");

  const { MAX_BODY } = await brokerModule;
  const response = await postEcho(port, Buffer.alloc(MAX_BODY + 1, "a"));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "request body too large" });

  const after = await healthz(port);
  assert.equal(after.body.requests, 0);
});

test("broker reports a missing key", async (t) => {
  const port = await startBrokerFixture(t, "OTHER=1\n");

  const health = await healthz(port);
  assert.equal(health.status, 503);
  assert.equal(health.body.ok, false);

  const response = await postEcho(port, "hello");
  assert.equal(response.status, 503);
});

test("broker exits 78 when the port is taken", async (t) => {
  const port = await takenPort(t);
  const secrets = writeSecrets(t, "KEY=real-key\n");

  const { child, stderr } = spawnNode(t, [BROKER], {
    env: brokerEnv({ port, upstream: DEAD_UPSTREAM, secrets }),
  });
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 78);
  assert.match(stderr(), /cannot listen/);
});

test("broker validates its configuration in one place", async () => {
  const { validateBrokerConfig } = await brokerModule;
  const valid = brokerValidateEnv({
    MCR_BROKER_UPSTREAM: "https://api.example.com///",
    MCR_BROKER_SECRET: "OPENAI_API_KEY",
    MCR_SECRETS: "/Users/routeruser/config/secrets.env",
  });

  assert.deepEqual(validateBrokerConfig(valid), {
    port: 8787,
    upstream: "https://api.example.com",
    secretName: "OPENAI_API_KEY",
    secretsPath: "/Users/routeruser/config/secrets.env",
  });
});

function mcrBrokerOrigin(upstream) {
  try {
    const settings = captureReturn(() =>
      mcr.__test.brokerSettings({
        upstream,
        secretName: "OPENAI_API_KEY",
        provider: "openai",
      }),
    ).value;
    return { origin: settings.upstream };
  } catch (err) {
    if (!(err instanceof mcr.McrExit)) throw err;
    return { error: err.message };
  }
}

// The broker validates the upstream on its own; one table of URLs goes through both validators, so a rule change fails here.
test("broker and mcr accept the same upstream origins", async () => {
  for (const { url, accepted } of UPSTREAM_CASES) {
    const broker = await assertBrokerUpstream(url, accepted);
    const side = mcrBrokerOrigin(url);
    assert.equal("error" in broker, !accepted, url);
    assert.equal("error" in side, !accepted, url);
    if (!accepted) continue;
    assert.equal(broker.upstream, side.origin, url);
  }
});

// The broker parses secrets.env on its own; one fixture goes through both readers, so comments, CRLF, duplicates, malformed lines and reserved names cannot drift.
test("broker and mcr read one secrets.env fixture the same way", async (t) => {
  const upstream = await startUpstream(t);
  // The whitespace-prefixed duplicate and the lowercase name come last, so a reader that accepted
  // either would answer with them; a value may hold '='.
  const secrets = writeSecrets(
    t,
    "# comment\r\nPATH=/bad\r\nlower=ok\nEQ=a=b\r\nKEY=first\r\nMALFORMED\r\nKEY=last\r\n KEY=spaced\r\n",
  );
  useEnv(t, { MCR_SECRETS_ENV: secrets });
  const port = await closedPort();
  await startBroker(t, { port, upstream, secrets });

  // The broker must refuse a name mcr would never store; the reader below drops the same PATH line.
  assert.deepEqual(
    await validateUpstream({
      MCR_BROKER_UPSTREAM: upstream,
      MCR_BROKER_SECRET: "PATH",
      MCR_SECRETS: secrets,
    }),
    { error: "MCR_BROKER_SECRET must not be a reserved name" },
  );

  const expected = mcr.__test.readSecrets().KEY;
  assert.equal(expected, "last");
  assert.equal(mcr.__test.readSecrets().PATH, undefined);
  assert.equal(mcr.__test.readSecrets().EQ, "a=b");
  assert.equal(mcr.__test.readSecrets().lower, "ok");

  const response = await postEcho(port, "hello");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).apiKey, expected);
});

// The broker keeps its own copy of the reserved-name rule and folds the name to upper case before
// it compares, as src/secrets.ts does; every name and prefix mcr refuses must be refused here in
// either case, or the broker would start the service under a name mcr never stores.
test("broker reserves every secret name mcr reserves", async () => {
  const base = { MCR_SECRETS: "/nonexistent/secrets.env" };
  const reserved = [...mcr.__test.RESERVED_SECRETS];
  const prefixes = mcr.__test.RESERVED_SECRET_PREFIXES;
  const lowerCased = [...reserved.map((name) => name.toLowerCase()), ...prefixes.map((prefix) => `${prefix.toLowerCase()}probe`)];
  for (const name of [...reserved, ...prefixes.map((prefix) => `${prefix}PROBE`), ...lowerCased]) {
    assert.deepEqual(
      await validateUpstream({ ...base, MCR_BROKER_SECRET: name }),
      { error: "MCR_BROKER_SECRET must not be a reserved name" },
      name,
    );
  }
  const accepted = await validateUpstream({
    ...base,
    MCR_BROKER_SECRET: "PROVIDER_KEY",
  });
  assert.equal(accepted.secretName, "PROVIDER_KEY");
});

test("broker refuses an invalid configuration with EX_CONFIG", (t) => {
  const env = brokerEnv({
    port: 1,
    upstream: DEAD_UPSTREAM,
    secrets: writeSecrets(t, ""),
  });
  const without = (...keys) => () =>
    Object.fromEntries(
      Object.entries(env).filter(([key]) => !keys.includes(key)),
    );
  const cases = [
    {
      name: "missing port",
      env: without("MCR_BROKER_PORT"),
      stderr: /MCR_BROKER_PORT must be set/,
    },
    {
      name: "invalid port",
      env: () => ({ ...env, MCR_BROKER_PORT: "abc" }),
      stderr: /MCR_BROKER_PORT/,
    },
    {
      name: "zero port",
      env: () => ({ ...env, MCR_BROKER_PORT: "0" }),
      stderr: /MCR_BROKER_PORT must be an integer/,
    },
    {
      name: "missing upstream",
      env: without("MCR_BROKER_UPSTREAM"),
      stderr: /MCR_BROKER_UPSTREAM must be set/,
    },
    {
      name: "invalid upstream",
      env: () => ({ ...env, MCR_BROKER_UPSTREAM: "https://x.test/v1" }),
      stderr: /MCR_BROKER_UPSTREAM/,
    },
    {
      name: "missing secret name",
      env: without("MCR_BROKER_SECRET"),
      stderr: /MCR_BROKER_SECRET must be set/,
    },
    {
      name: "invalid secret name",
      env: () => ({ ...env, MCR_BROKER_SECRET: "bad-name" }),
      stderr: /MCR_BROKER_SECRET must be a valid secret name/,
    },
    {
      name: "missing secrets file",
      env: without("MCR_SECRETS"),
      stderr: /MCR_SECRETS must be set/,
    },
  ];
  for (const c of cases) {
    const result = runBrokerSync(c.env());
    assert.equal(result.status, 78, c.name);
    assert.match(result.stderr, c.stderr, c.name);
  }
});

test("the published broker limits are pinned", async () => {
  const { MAX_BODY, UPSTREAM_HEADERS_TIMEOUT_MS } = await brokerModule;
  assert.equal(UPSTREAM_HEADERS_TIMEOUT_MS, 120_000);
  assert.equal(MAX_BODY, 32 * 1024 * 1024);

  // docs/guides/operating.md publishes both numbers; a changed constant must update the page.
  const docs = readFileSync(
    path.join(__dirname, "..", "docs", "guides", "operating.md"),
    "utf8",
  );
  assert.match(docs, /120 s/);
  assert.match(docs, /32 MB/);
});

test("broker refuses a path that leaves /api/v1", async (t) => {
  let fetched = 0;
  const port = await startDirectBroker(t, {
    fetch: async () => {
      fetched += 1;
      return new Response("{}");
    },
  });

  // An outward path is not a broker route, and an inward one never was: normalization must not
  // move a request into the prefix.
  for (const requestPath of ["/api/v1/../healthz", "/x/../api/v1/d"]) {
    const response = await rawRequest(port, {
      method: "GET",
      path: requestPath,
    });
    assert.equal(response.status, 404, requestPath);
    assert.deepEqual(JSON.parse(response.body), { error: "not found" });
  }
  assert.equal(fetched, 0);
});

test("broker keeps every Set-Cookie header", async (t) => {
  const upstream = await listenStub(t, (req, res) => {
    res.writeHead(200, {
      "content-type": "text/plain",
      "set-cookie": ["first=1; Path=/", "second=2; Path=/"],
    });
    res.end("ok");
  });
  const port = await startDirectBroker(t, { upstream });

  const response = await fetch(`http://127.0.0.1:${port}/api/v1/cookies`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers.getSetCookie(), [
    "first=1; Path=/",
    "second=2; Path=/",
  ]);
  assert.equal(await response.text(), "ok");
});

test("broker maps an upstream headers timeout to 504", async (t) => {
  const port = await startDirectBroker(t, {
    fetch: async () => {
      throw new DOMException("headers timeout", "TimeoutError");
    },
  });

  const logged = captureConsoleError(t);

  const response = await fetch(`http://127.0.0.1:${port}/api/v1/echo`);
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: "broker upstream timeout" });
  assert.deepEqual(logged, ["broker: GET /api/v1/echo -> TimeoutError"]);
});

test("broker maps an upstream failure to 502", async (t) => {
  const port = await startDirectBroker(t, { fetch: async () => { throw new Error("boom"); } });
  const logged = captureConsoleError(t);
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/echo`);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "broker upstream error" });
  assert.deepEqual(logged, ["broker: GET /api/v1/echo -> Error"]);
});

test("broker treats a client cancel as a disconnect", async (t) => {
  // The fetch stub reports both facts the case needs: the broker reached the upstream, and the
  // abort reached it after the client left. No timer decides either.
  let enteredUpstream;
  let sawAbort;
  const entered = new Promise((resolve) => {
    enteredUpstream = resolve;
  });
  const aborted = new Promise((resolve) => {
    sawAbort = resolve;
  });
  const port = await startDirectBroker(t, {
    fetch: (url, init) =>
      new Promise((resolve, reject) => {
        enteredUpstream();
        init.signal.addEventListener("abort", () => {
          sawAbort();
          reject(init.signal.reason);
        });
      }),
  });

  const logged = captureConsoleError(t);

  const request = http.request({
    host: "127.0.0.1",
    port,
    method: "GET",
    path: "/api/v1/slow",
  });
  request.on("error", () => {});
  request.end();
  await entered;
  request.destroy();
  await aborted;
  // Let the server finish the request it has already handled before reading its log.
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(logged, []);
});

test("broker logs a stream error with its name", async (t) => {
  const port = await startDirectBroker(t, {
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("upstream reset"));
          },
        }),
      ),
  });

  const logged = captureConsoleError(t);

  await fetch(`http://127.0.0.1:${port}/api/v1/stream`).catch(() => {});
  await waitUntil(() => logged.length > 0, {
    onTimeout: () => "the broker logged no stream error",
  });
  assert.match(logged[0], /\/api\/v1\/stream stream -> Error/);
});
