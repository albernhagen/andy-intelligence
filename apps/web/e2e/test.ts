import { expect, test as base } from "@playwright/test";

/** The seed's clock (e2e/fake-api.ts), so relative times never change. */
export const SEED_NOW = new Date("2026-11-04T15:00:00.000Z");

/**
 * AI-599: every spec imports `test` from here (lint refuses `@playwright/test`'s in a spec), so
 * each page starts the same way whatever the spec remembers to do:
 *
 * - The clock is the seed's: "3 days ago" reads the same on any day the suite runs.
 * - A write no route of the spec serves is refused and fails the test, naming it. Workers share
 *   one fake API (AI-402), so a write that reached it would change what other checks see. A spec
 *   route that serves the write, or refuses it itself, wins: Playwright tries the newest route
 *   first, and this one is added before the spec's.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.clock.setFixedTime(SEED_NOW);
    const writes: string[] = [];
    await page.route("**/api/**", (route) => {
      const request = route.request();
      if (request.method() === "GET" || request.method() === "HEAD") return route.fallback();
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
      return route.fulfill({ status: 500, json: { error: "Refused: no route serves this write" } });
    });
    await use(page);
    expect(
      writes,
      "these writes would reach the shared fake API; serve or refuse them with page.route",
    ).toEqual([]);
  },
});
