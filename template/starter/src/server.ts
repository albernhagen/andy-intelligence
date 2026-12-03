import { createServer, type Server } from "node:http";
import { greet } from "./index.js";

/** Sent on every response; tighten the CSP when the app serves pages (andy-intelligence AI-492). */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** The starter HTTP app: `/health` for deploy smoke checks and uptime checks, `/` says hello. */
export function createApp(): Server {
  return createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/health") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    } else if (path === "/") {
      res.writeHead(200, { "content-type": "text/plain" }).end(greet("world"));
    } else {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    }
  });
}
