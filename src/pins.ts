/** The release pins: the Node build the install places and the router it installs, plus the
 * artifact's own release URL. Imports nothing. */

"use strict";

export const NODE_VERSION = "v26.12.1";
export const NODE_TARBALL = `node-${NODE_VERSION}-darwin-arm64.tar.gz`;
export const NODE_URL = `https://nodejs.org/dist/${NODE_VERSION}/${NODE_TARBALL}`;
export const NODE_SHA = "1901d539912c02afa10d1cc126943a8855a7eedebe830119463470db5e6c59e8";

export const DEFAULT_ROUTER_VERSION = "4.0.2";
export const ROUTER_REPO = "https://github.com/ameshkov/mcp-compress-router";

const MCR_REPO = "https://github.com/fix-parrot/mcp-secret-isolation";
// The release copies the versioned tarball to this name on every tag: one stable URL, which
// `mcr upgrade` reads without a registry.
export const MCR_ASSET = "mcr.tgz";
export const MCR_TARBALL_URL = `${MCR_REPO}/releases/latest/download/${MCR_ASSET}`;
