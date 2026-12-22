import { describe, expect, it } from "vitest";
import {
  MAX_TEXT,
  allowRequest,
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
