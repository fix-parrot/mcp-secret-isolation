#!/usr/bin/env node
/**
 * Provider credential broker.
 *
 * The client sends a placeholder ("local-broker" in the printed steps) to this
 * localhost proxy.
 * The broker replaces the auth headers with the real key from the service
 * user's secrets.env and streams the upstream response back. The key is read
 * per request, so `mcr secret NAME` needs no restart. /healthz reports whether
 * the key is readable.
 *
 * 127.0.0.1 only. MCR_BROKER_PORT, MCR_BROKER_UPSTREAM, MCR_BROKER_SECRET and
 * MCR_SECRETS are required: the broker has no defaults. `mcr broker install`
 * writes the plist.
 */

import fs from "node:fs";
import http from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

const MAX_BODY = 32 * 1024 * 1024;
// The time-to-headers budget for one proxied request; docs/guides/operating.md publishes it, and
// the test pins both.
const UPSTREAM_HEADERS_TIMEOUT_MS = 120_000;
const EX_CONFIG = 78;
// Mirrors BROKER_HEALTH_PATH and BROKER_API_PREFIX in src/broker-protocol.ts; the broker is
// standalone and cannot import them. The parity test in tests/broker.test.js boots this module and
// reads /healthz through mcr, so a rename on either side fails there.
const HEALTH_PATH = "/healthz";
const API_PREFIX = "/api/v1";
// Mirrors VAR_RE in src/core.ts; the broker is standalone and cannot import it.
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Mirrors RESERVED_SECRETS in src/core.ts and the prefix rule in
// src/secrets.ts; the broker is standalone and cannot import them. A name mcr
// would never store must not start the broker.
const RESERVED_SECRETS = new Set([
  "HOME",
  "PATH",
  "TMPDIR",
  "SHELL",
  "USER",
  "LOGNAME",
  "IFS",
  "ENV",
  "BASH_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "MCP_COMPRESS_ROUTER_HOME",
  "MCP_COMPRESS_ROUTER_STARTUP_TIMEOUT_MS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);
const RESERVED_SECRET_PREFIXES = ["LD_", "DYLD_", "NPM_CONFIG_", "SSL_", "CURL_"];

function reservedSecret(name) {
  const upper = name.toUpperCase();
  return (
    RESERVED_SECRETS.has(upper) ||
    RESERVED_SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

// One list for both directions: the broker replaces credentials, and the
// client gets a decoded body, so neither side may see these. The key goes out
// as both `authorization` and `x-api-key` because the broker cannot know which
// scheme the upstream reads, and MCR_BROKER_PROVIDER (metadata for `mcr broker
// uninstall` and `mcr doctor`) names the account rather than the scheme; a
// third credential header would need a provider table here.
const HOP_BY_HOP_HEADERS = new Set([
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
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class UpstreamTimeoutError extends Error {
  constructor() {
    super("upstream headers timeout");
    this.name = "TimeoutError";
  }
}

function fatal(message) {
  console.error(`broker: ${message}`);
  process.exit(EX_CONFIG);
}

// The upstream is the origin only: no userinfo, no path, no query. The same
// rule runs in `mcr broker install`, so a manual plist edit cannot drift.
function validUpstream(value) {
  if (!/^https?:\/\//.test(value) || /\s/.test(value)) {
    return false;
  }
  const authority = value.slice(value.indexOf("://") + 3).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes("@")) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!url.hostname) {
    return false;
  }
  return url.pathname === "/" && !url.search && !url.hash;
}

function validateBrokerConfig(env) {
  // One table for the "must be set" rule: each env name is read and named once, and the order
  // fixes which missing variable the broker reports. The upstream's trailing slashes are stripped
  // before the check, so a value of slashes alone still reads as unset.
  const required = [
    { name: "MCR_BROKER_PORT", value: env.MCR_BROKER_PORT ?? "" },
    {
      name: "MCR_BROKER_UPSTREAM",
      value: (env.MCR_BROKER_UPSTREAM ?? "").replace(/\/+$/, ""),
    },
    { name: "MCR_BROKER_SECRET", value: env.MCR_BROKER_SECRET ?? "" },
    { name: "MCR_SECRETS", value: env.MCR_SECRETS ?? "" },
  ];
  for (const { name, value } of required) {
    if (!value) {
      return { error: `${name} must be set` };
    }
  }

  const [portRow, upstreamRow, secretRow, secretsRow] = required;
  const port = Number(portRow.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: `${portRow.name} must be an integer in 1..65535` };
  }
  if (!VAR_RE.test(secretRow.value)) {
    return { error: `${secretRow.name} must be a valid secret name` };
  }
  if (reservedSecret(secretRow.value)) {
    return { error: `${secretRow.name} must not be a reserved name` };
  }
  if (!validUpstream(upstreamRow.value)) {
    return {
      error: `${upstreamRow.name} must be an http(s) origin without userinfo or a path`,
    };
  }
  return {
    port,
    upstream: upstreamRow.value,
    secretName: secretRow.value,
    secretsPath: secretsRow.value,
  };
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

// One request as the handlers see it: the pair and the path, so no handler threads three
// positional arguments and a new fact needs no signature change.
function requestContext(req, res) {
  return { req, res, url: req.url ?? "/" };
}

function sendError({ req, res, url }, status, message, label = status) {
  if (!res.headersSent) {
    sendJson(res, status, { error: message });
  } else {
    res.destroy();
  }
  console.error(`broker: ${req.method} ${url} -> ${label}`);
}

// Copy an iterable of [name, value] pairs, dropping the hop-by-hop headers.
function copyHeaders(source) {
  const headers = {};
  for (const [name, value] of source) {
    if (!HOP_BY_HOP_HEADERS.has(name) && value !== undefined) {
      headers[name] = value;
    }
  }
  return headers;
}

// The upstream response headers to the client. A Headers iterator gives one entry per Set-Cookie,
// which the object copyHeaders builds would collapse; the array keeps every cookie.
function copyResponseHeaders(headers) {
  const copied = copyHeaders(headers);
  if (typeof headers.getSetCookie === "function") {
    const cookies = headers.getSetCookie();
    if (cookies.length > 0) {
      copied["set-cookie"] = cookies;
    }
  }
  return copied;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      throw new HttpError(413, "request body too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function readRequestBody(req) {
  if (req.method === "GET" || req.method === "HEAD") {
    return undefined;
  }
  return readBody(req);
}

function upstreamHeaders(req, key) {
  const headers = copyHeaders(Object.entries(req.headers));
  headers.authorization = `Bearer ${key}`;
  headers["x-api-key"] = key;
  return headers;
}

// Resolve the request against the upstream origin. The raw path must already be inside the API
// prefix, and URL normalization must not move the resolved target outside it either: a path such
// as `/x/../api/v1/d` never was a broker route, so it answers 404 instead of gaining the key.
function resolveTarget(upstream, url) {
  if (!url.startsWith(`${API_PREFIX}/`)) return null;
  let target;
  try {
    target = new URL(url, `${upstream}/`);
  } catch {
    return null;
  }
  if (target.origin !== new URL(upstream).origin) {
    return null;
  }
  return target.pathname.startsWith(`${API_PREFIX}/`) ? target : null;
}

function fail(ctx, err) {
  if (err instanceof HttpError) {
    sendError(ctx, err.status, err.message);
    return;
  }
  // TimeoutError is the name UpstreamTimeoutError sets and the name a fetch abort or an injected
  // fetch error carries.
  const timedOut =
    err?.name === "TimeoutError" || err?.cause?.name === "TimeoutError";
  sendError(
    ctx,
    timedOut ? 504 : 502,
    timedOut ? "broker upstream timeout" : "broker upstream error",
    err?.name ?? "error",
  );
}

function createBrokerServer(
  config,
  { fetch = globalThis.fetch, readFile = fs.readFileSync } = {},
) {
  let requests = 0;

  /** Read the provider key from the service user's secrets file. */
  function readKey() {
    let key = "";
    try {
      const text = readFile(config.secretsPath, "utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line || line.startsWith("#") || !line.includes("=")) {
          continue;
        }
        const eq = line.indexOf("=");
        if (line.slice(0, eq) === config.secretName) {
          // The last value wins, as in mcr's own secrets.env reader.
          key = line.slice(eq + 1);
        }
      }
    } catch {
      // Missing/unreadable secrets file: /healthz and requests report 503.
    }
    return key;
  }

  async function handle(ctx) {
    const { req, res, url } = ctx;
    if (url === HEALTH_PATH) {
      const key = readKey();
      sendJson(res, key ? 200 : 503, {
        ok: Boolean(key),
        upstream: config.upstream,
        requests,
      });
      return;
    }

    const target = resolveTarget(config.upstream, url);
    if (!target) {
      sendError(ctx, 404, "not found");
      return;
    }

    const key = readKey();
    if (!key) {
      sendError(ctx, 503, "broker secret is unavailable");
      return;
    }

    await proxy(ctx, target, key);
  }

  // The request body, or undefined when the client left before sending it: the disconnect is a
  // normal close, not a failure to report.
  async function readOrDrop(ctx, isClientDisconnect) {
    try {
      return await readRequestBody(ctx.req);
    } catch (err) {
      if (isClientDisconnect()) return undefined;
      throw err;
    }
  }

  // The upstream response to the client: headers, then the body as it arrives; a client that left
  // is not an error.
  function respondUpstream(ctx, upstream, isClientDisconnect) {
    const { req, res, url } = ctx;
    res.writeHead(upstream.status, copyResponseHeaders(upstream.headers));
    if (!upstream.body) {
      res.end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on("error", (err) => {
      if (!isClientDisconnect()) {
        console.error(
          `broker: ${req.method} ${url} stream -> ${err?.name ?? "error"}`,
        );
      }
      res.destroy();
    });
    stream.pipe(res);
  }

  async function proxy(ctx, target, key) {
    const controller = new AbortController();
    // "client" and "timeout" tell every catch whether an abort is a normal disconnect or a real
    // upstream failure; one predicate answers that question.
    const state = { origin: null };
    const isClientDisconnect = () => state.origin === "client";
    ctx.res.on("close", () => {
      if (!ctx.res.writableEnded) {
        state.origin ??= "client";
        controller.abort();
      }
    });

    const body = await readOrDrop(ctx, isClientDisconnect);
    if (body === undefined && isClientDisconnect()) return;
    requests += 1;
    const headers = upstreamHeaders(ctx.req, key);

    // The upstream response; null when the client left while the headers were pending. The timeout
    // covers time-to-headers only, so a stream that has sent headers may keep streaming (SSE).
    async function fetchUpstream() {
      const timer = setTimeout(() => {
        state.origin ??= "timeout";
        controller.abort(new UpstreamTimeoutError());
      }, UPSTREAM_HEADERS_TIMEOUT_MS);
      timer.unref();
      try {
        return await fetch(target, {
          method: ctx.req.method,
          headers,
          body,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        if (isClientDisconnect()) return null;
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    const upstream = await fetchUpstream();
    if (upstream === null) return;
    respondUpstream(ctx, upstream, isClientDisconnect);
  }

  return http.createServer((req, res) => {
    const ctx = requestContext(req, res);
    handle(ctx).catch((err) => fail(ctx, err));
  });
}

function start() {
  const config = validateBrokerConfig(process.env);
  if ("error" in config) {
    fatal(config.error);
  }

  const server = createBrokerServer(config);

  server.on("error", (err) => {
    fatal(`cannot listen on 127.0.0.1:${config.port}: ${err.message}`);
  });

  server.listen(config.port, "127.0.0.1", () => {
    console.error(
      `broker: listening on 127.0.0.1:${config.port} -> ${config.upstream}`,
    );
  });

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
}

// Imported by the tests: only a direct run starts the server.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  start();
}

export {
  HOP_BY_HOP_HEADERS,
  MAX_BODY,
  UPSTREAM_HEADERS_TIMEOUT_MS,
  createBrokerServer,
  validateBrokerConfig,
};
