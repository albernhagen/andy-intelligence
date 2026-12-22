import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_TEXT,
  allowRequest,
  cli,
  pageUrl,
  screenshotName,
  textExcerpt,
} from "./preview-browser.mjs";

const ORIGIN = "https://pr-3---shop-preview-abc123-uc.a.run.app";
const HOST = "pr-3---shop-preview-abc123-uc.a.run.app";

describe("preview-browser (AI-878): the runner stays on the preview", () => {
  it("opens paths on the preview's origin only", () => {
    expect(pageUrl("/orders?x=1", ORIGIN)).toBe(`${ORIGIN}/orders?x=1`);
    for (const path of ["//evil.com/", "https://evil.com/", "orders", "", "\\\\evil.com"]) {
      expect(() => pageUrl(path, ORIGIN)).toThrow();
    }
  });

  it("lets requests reach the preview host over https and nothing else", () => {
    expect(allowRequest(`${ORIGIN}/app.js`, HOST)).toBe(true);
    for (const url of [
      `http://${HOST}/`,
      `https://${HOST}:8443/`,
      "https://fonts.googleapis.com/css",
      `https://${HOST}.evil.com/`,
      "https://metadata.google.internal/",
      "data:text/html,hi",
      "not a url",
    ]) {
      expect(allowRequest(url, HOST)).toBe(false);
    }
  });

  it("names screenshots as one PNG file in the artifacts folder", () => {
    expect(screenshotName("home-page.png")).toBe("home-page.png");
    for (const name of ["../x.png", "a/b.png", "x.jpg", ".hidden.png", "a..png", ""]) {
      expect(() => screenshotName(name)).toThrow();
    }
  });

  it("folds and caps page text", () => {
    expect(textExcerpt("  a \n\n b ")).toBe("a b");
    expect(textExcerpt("x".repeat(MAX_TEXT + 5))).toHaveLength(MAX_TEXT + " [cut]".length);
  });
});

/** A fake Playwright: records the launch and each routed request; the page loads `requests`. */
function fakePlaywright({ requests = [], bodyFails = false } = {}) {
  const seen = { launch: null, continued: [], aborted: [], shots: [], closed: false };
  let handler;
  const send = async (url) => {
    const request = { url: () => url, headers: () => ({ accept: "*/*" }) };
    await handler({
      request: () => request,
      abort: async (why) => seen.aborted.push([url, why]),
      continue: async ({ headers }) => seen.continued.push([url, headers]),
    });
  };
  const newPage = async () => {
    let at = "";
    return {
      goto: async (url) => {
        at = url;
        for (const r of [url, ...requests]) await send(r);
        return { status: () => 200 };
      },
      url: () => at,
      title: async () => "  Orders \n page ",
      locator: () => ({
        innerText: async () => {
          if (bodyFails) throw new Error("no body");
          return "Hello\n\n world";
        },
      }),
      screenshot: async ({ path, fullPage }) => {
        writeFileSync(path, "png");
        seen.shots.push([path, fullPage]);
      },
    };
  };
  const browser = {
    close: async () => {
      seen.closed = true;
    },
    newContext: async () => ({
      route: async (_pattern, fn) => {
        handler = fn;
      },
      newPage,
    }),
  };
  const chromium = {
    launch: async (options) => {
      seen.launch = options;
      return browser;
    },
  };
  return { seen, load: async () => ({ chromium }) };
}

const sink = () => {
  const chunks = [];
  return { write: (s) => chunks.push(s), text: () => chunks.join("") };
};

describe("preview-browser cli (AI-878): one page, the preview host only", () => {
  it("prints the page, sends the token to the preview only and blocks other hosts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browser-"));
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "tok\n");
    const shots = join(dir, "shots");
    const { seen, load } = fakePlaywright({
      requests: [`${ORIGIN}/app.js`, "https://fonts.googleapis.com/x.css", "not a url"],
    });
    const env = {
      PREVIEW_ORIGIN: ORIGIN,
      PREVIEW_ARTIFACTS_DIR: shots,
      PREVIEW_ID_TOKEN_FILE: tokenFile,
      HTTPS_PROXY: "http://proxy:3128",
    };
    const out = sink();
    const args = ["/orders", "--screenshot", "orders.png", "--full-page"];
    expect(await cli(args, { out, err: sink(), env, load })).toBe(0);
    expect(out.text()).toBe(
      [
        `url: ${ORIGIN}/orders`,
        "status: 200",
        "title: Orders page",
        "text: Hello world",
        "screenshot: orders.png",
        "blocked hosts: fonts.googleapis.com, unparsed",
        "",
      ].join("\n"),
    );
    expect(seen.launch).toEqual({ headless: true, proxy: { server: "http://proxy:3128" } });
    expect(seen.continued.map(([url]) => url)).toEqual([`${ORIGIN}/orders`, `${ORIGIN}/app.js`]);
    expect(seen.continued[0][1].authorization).toBe("Bearer tok");
    expect(seen.aborted.map(([, why]) => why)).toEqual(["blockedbyclient", "blockedbyclient"]);
    expect(seen.shots).toEqual([[join(shots, "orders.png"), true]]);
    expect(existsSync(join(shots, "orders.png"))).toBe(true);
    expect(seen.closed).toBe(true);
  });

  it("works without a token, proxy or screenshot, and with an unreadable body", async () => {
    const { seen, load } = fakePlaywright({ bodyFails: true });
    const out = sink();
    expect(await cli(["/"], { out, err: sink(), env: { PREVIEW_ORIGIN: ORIGIN }, load })).toBe(0);
    expect(out.text()).toContain("text: \n");
    expect(seen.launch).toEqual({ headless: true });
    expect(seen.continued[0][1].authorization).toBeUndefined();
    expect(seen.closed).toBe(true);
  });

  it("refuses bad arguments before a browser starts", async () => {
    const { seen, load } = fakePlaywright();
    const env = { PREVIEW_ORIGIN: ORIGIN };
    for (const [args, message] of [
      [[], /give one path/],
      [["/a", "/b"], /give one path/],
      [["//evil.com/"], /single \//],
      [["/", "--screenshot", "x.png"], /PREVIEW_ARTIFACTS_DIR is not set/],
    ]) {
      const err = sink();
      expect(await cli(args, { out: sink(), err, env, load })).toBe(1);
      expect(err.text()).toMatch(message);
    }
    expect(seen.launch).toBeNull();
  });
});
