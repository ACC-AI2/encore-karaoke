import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext } from "@playwright/test";
import { parseKnownHosts } from "../src/lib/known-hosts";

/**
 * This install's home address and its name, for the tests that open Encore at a
 * number address (where the TV offers to reopen by name) or by name.
 *
 * They come from the setting the server reads, ENCORE_KNOWN_HOSTS (src/lib/known-hosts.ts):
 * the environment, else .env.local (what a reused dev server loaded), else an example.
 * playwright.config.ts hands the same value to the dev server it starts, so test and
 * server always agree. The first entry with an address is used.
 *
 * The browser never needs that address or name to exist: routeToDevServer() sends
 * the requests to the dev server on 127.0.0.1 with their Host header intact, so the
 * page and the server behave as if it had been opened there.
 */
export const EXAMPLE_KNOWN_HOSTS = "192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net";

// The dev server's port as PM2 starts it: ENCORE_PORT from the environment, else
// .env.local, else 4001 (scripts/encore-settings.cjs, plain CommonJS).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const settings = require("../scripts/encore-settings.cjs") as { devPort: () => number };
export const DEV_PORT = settings.devPort();

function fromEnvLocal(name: string): string | undefined {
  try {
    for (const line of readFileSync(join(__dirname, "..", ".env.local"), "utf8").split("\n")) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && m[1] === name) return m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* no .env.local (CI, a fresh checkout) */
  }
  return undefined;
}

/** ENCORE_KNOWN_HOSTS as the dev server sees it. */
export function e2eKnownHosts(): string {
  return (
    process.env.ENCORE_KNOWN_HOSTS?.trim() ||
    fromEnvLocal("ENCORE_KNOWN_HOSTS")?.trim() ||
    EXAMPLE_KNOWN_HOSTS
  );
}

export interface HomeAddress {
  /** A number address of this install, e.g. 192.168.1.50. */
  ip: string;
  /** Its name, e.g. 192.168.1.50.nip.io: what the TV offers to reopen at. */
  name: string;
  numericOrigin: string;
  namedOrigin: string;
}

export function homeAddress(): HomeAddress {
  const known = parseKnownHosts(e2eKnownHosts()).find((h) => h.ip);
  if (!known?.ip) {
    throw new Error(
      "ENCORE_KNOWN_HOSTS has no entry with an address (a nip.io name, or address=name): the number-address tests need one",
    );
  }
  return {
    ip: known.ip,
    name: known.name,
    numericOrigin: `http://${known.ip}:${DEV_PORT}`,
    namedOrigin: `http://${known.name}:${DEV_PORT}`,
  };
}

/**
 * Serve this context's requests for `hostnames` (on the dev port) from the dev server
 * on 127.0.0.1: HTTP with the Host header kept, and the dev server's live-reload
 * WebSocket (the page doesn't start without it) relayed both ways.
 */
export async function routeToDevServer(context: BrowserContext, hostnames: string[]) {
  const wanted = new Set(hostnames.map((h) => h.toLowerCase()));
  const ours = (url: URL) =>
    wanted.has(url.hostname.toLowerCase()) && url.port === String(DEV_PORT);
  await context.routeWebSocket(ours, (ws) => {
    const target = new URL(ws.url());
    target.hostname = "127.0.0.1";
    const server = new WebSocket(target.toString());
    server.binaryType = "arraybuffer";
    const early: (string | Buffer)[] = [];
    server.addEventListener("open", () => early.splice(0).forEach((m) => server.send(m)));
    server.addEventListener("message", (e) =>
      ws.send(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer)),
    );
    server.addEventListener("close", () => ws.close());
    ws.onMessage((m) => (server.readyState === WebSocket.OPEN ? server.send(m) : early.push(m)));
    ws.onClose(() => server.close());
  });
  await context.route(ours, async (route) => {
    const url = new URL(route.request().url());
    const host = url.host;
    url.hostname = "127.0.0.1";
    const response = await route.fetch({
      url: url.toString(),
      headers: { ...route.request().headers(), host },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
}
