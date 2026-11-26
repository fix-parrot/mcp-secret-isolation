/** The provider broker's wire contract: the localhost address, the routes and the plist env ids.
 * broker/broker.mjs mirrors these values and cannot import them; the parity test boots it and a
 * rename on either side fails there, not as an outage. Imports nothing. */

"use strict";

export const BROKER_PORT = 8787;
export const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
export const BROKER_HEALTH_PATH = "/healthz";
const BROKER_API_PREFIX = "/api/v1";
export const BROKER_BASE_URL = `${BROKER_URL}${BROKER_API_PREFIX}`;

// Every name broker/broker.mjs requires is here; install writes them into the plist and the
// probes read them back.
export const BROKER_ENV = {
  upstream: "MCR_BROKER_UPSTREAM",
  secret: "MCR_BROKER_SECRET",
  provider: "MCR_BROKER_PROVIDER",
  port: "MCR_BROKER_PORT",
  secrets: "MCR_SECRETS",
} as const;

// The placeholder key the printed client steps tell a human to store.
export const BROKER_PLACEHOLDER = "local-broker";

// The broker's provider settings, as its plist environment carries them: `mcr broker install`
// writes them and the probes read them back, so one type serves both sides.
export type BrokerProviderSettings = {
  upstream: string;
  secret: string;
  provider: string;
};
