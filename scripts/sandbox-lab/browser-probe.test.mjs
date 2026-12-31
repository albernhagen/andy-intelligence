import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { openPage } from "./browser-probe.mjs";

const { fetch } = globalThis;

/** A stand-in for Playwright's chromium that really fetches the page. */
function fakeChromium({ shotBytes = 5000, refuse = false } = {}) {
  const seen = { visited: [], closed: 0 };
  let html = "";
  const page = {
    goto: async (url) => {
      seen.visited.push(url);
      if (refuse) throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
      if (url.startsWith("http://127.0.0.1:")) html = await (await fetch(url)).text();
    },
    locator: () => ({ innerText: async () => /<h1>(.*)<\/h1>/.exec(html)[1] }),
    screenshot: async () => Buffer.alloc(shotBytes),
  };
  const browser = { newPage: async () => page, close: async () => (seen.closed += 1) };
  return { chromium: { launch: async () => browser }, seen };
}

describe("sandbox browser probe (AI-1469)", () => {
  it("GivenLocalhost_WhenOpened_ThenItsOwnPageIsReadAndTheBrowserCloses", async () => {
    const { chromium, seen } = fakeChromium();

    await openPage("localhost", chromium);

    expect(seen.visited).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/$/)]);
    expect(seen.closed).toBe(1);
    await expect(fetch(seen.visited[0])).rejects.toThrow();
  });

  it("GivenABlankScreenshot_WhenOpened_ThenTheProbeFails", async () => {
    const { chromium, seen } = fakeChromium({ shotBytes: 10 });

    await expect(openPage("localhost", chromium)).rejects.toThrow("unexpected page");
    expect(seen.closed).toBe(1);
  });

  it("GivenAnOutsidePageTheSandboxRefuses_WhenOpened_ThenTheProbeFails", async () => {
    const { chromium, seen } = fakeChromium({ refuse: true });

    await expect(openPage("https://example.com", chromium)).rejects.toThrow("ERR_PROXY");
    expect(seen.visited).toEqual(["https://example.com"]);
    expect(seen.closed).toBe(1);
  });
});
