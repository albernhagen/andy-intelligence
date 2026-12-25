import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { IMMUTABLE_CACHE, staticCacheHeaders } from "./static-cache";

/** AI-1236: the page and service worker are always re-checked; hashed assets are cached. */

function app() {
  const a = new Hono();
  a.use("*", staticCacheHeaders());
  a.get("/assets/index-abc.js", (c) => c.body("js", 200, { "content-type": "text/javascript" }));
  a.get("/sw.js", (c) => c.body("sw", 200, { "content-type": "text/javascript" }));
  a.get("/api/x", (c) => c.json({}));
  a.get("/missing.js", (c) => c.body("no", 404));
  a.get("*", (c) => c.html("<!doctype html>"));
  return a;
}

describe("staticCacheHeaders", () => {
  it.each([
    ["/settings/notifications", "no-cache"],
    ["/", "no-cache"],
    ["/sw.js", "no-cache"],
    ["/assets/index-abc.js", IMMUTABLE_CACHE],
    // A missing asset falls back to the page: it must not be cached for a year.
    ["/assets/index-missing.js", "no-cache"],
  ])("GivenPath %s_WhenServed_ThenCacheControlIs %s", async (path, expected) => {
    const res = await app().request(path);
    expect(res.headers.get("cache-control")).toBe(expected);
  });

  it.each(["/api/x", "/missing.js"])(
    "GivenPath %s_WhenServed_ThenNoCacheHeaderIsAdded",
    async (path) => {
      expect((await app().request(path)).headers.get("cache-control")).toBeNull();
    },
  );
});
