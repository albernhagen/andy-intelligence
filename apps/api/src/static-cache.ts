import type { MiddlewareHandler } from "hono";

/**
 * Cache headers for the web app's files (AI-1236). The page itself (index.html, served for every
 * app path) and the service worker are `no-cache`: the browser checks for a new deploy each time,
 * so an installed phone app never keeps an old page. Vite's hashed `/assets/*` files never change
 * under one name, so they are cached for a year. Runs after the static handler; an API answer or
 * a header the handler already set is left alone.
 */
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

export function staticCacheHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const path = c.req.path;
    if (path.startsWith("/api/") || c.res.status !== 200 || c.res.headers.has("cache-control"))
      return;
    const page = isPage(c.res.headers.get("content-type"));
    // A missing asset falls back to index.html with a 200: never cache that page for a year.
    if (path.startsWith("/assets/") && !page) c.res.headers.set("cache-control", IMMUTABLE_CACHE);
    else if (page || path === "/sw.js") c.res.headers.set("cache-control", "no-cache");
  };
}

const isPage = (type: string | null) => type?.startsWith("text/html") === true;
