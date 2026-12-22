import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAX_SCREENSHOTS,
  previewTarget,
  screenshotFiles,
  verdictProblems,
} from "./executor-preview-check.mjs";

const SCRIPT = fileURLToPath(import.meta.resolve("./executor-preview-check.mjs"));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args]);

describe("previewTarget (AI-878): only the project's pr-<n> preview", () => {
  it("accepts both Cloud Run URL forms of a pr-<n> tag on <service>-preview", () => {
    expect(
      previewTarget("https://pr-12---shop-preview-abc123xyz-uc.a.run.app/", { service: "shop" }),
    ).toEqual({
      host: "pr-12---shop-preview-abc123xyz-uc.a.run.app",
      pr: 12,
      origin: "https://pr-12---shop-preview-abc123xyz-uc.a.run.app",
    });
    expect(
      previewTarget("https://pr-7---shop-preview-123456789.us-central1.run.app/orders", {
        service: "shop",
        pr: "7",
      }).host,
    ).toBe("pr-7---shop-preview-123456789.us-central1.run.app");
  });

  it.each([
    ["the main service", "https://pr-12---shop-abc123-uc.a.run.app/"],
    ["an untagged preview", "https://shop-preview-abc123-uc.a.run.app/"],
    ["another tag", "https://candidate---shop-preview-abc123-uc.a.run.app/"],
    ["another project's service", "https://pr-12---other-preview-abc123-uc.a.run.app/"],
    ["a look-alike domain", "https://pr-12---shop-preview-abc.a.run.app.evil.com/"],
    ["another host", "https://example.com/"],
    ["http", "http://pr-12---shop-preview-abc123-uc.a.run.app/"],
    ["user info", "https://a:b@pr-12---shop-preview-abc123-uc.a.run.app/"],
    ["a port", "https://pr-12---shop-preview-abc123-uc.a.run.app:8443/"],
    ["a query", "https://pr-12---shop-preview-abc123-uc.a.run.app/?next=https://x.com"],
    ["pr-0", "https://pr-0---shop-preview-abc123-uc.a.run.app/"],
    ["an IP", "https://10.0.0.1/"],
    ["garbage", "not a url"],
  ])("refuses %s", (_name, url) => {
    expect(() => previewTarget(url, { service: "shop" })).toThrow();
  });

  it("refuses another PR's preview and a bad service name", () => {
    expect(() =>
      previewTarget("https://pr-12---shop-preview-abc123-uc.a.run.app/", {
        service: "shop",
        pr: 13,
      }),
    ).toThrow(/PR 12, not PR 13/);
    expect(() =>
      previewTarget("https://pr-12---shop-preview-abc123-uc.a.run.app/", { service: "Shop.*" }),
    ).toThrow(/--service/);
  });

  it("the CLI prints the host or fails", () => {
    const url = "https://pr-3---shop-preview-abc123-uc.a.run.app/";
    const ok = run("--target", "--url", url, "--service", "shop");
    expect(ok.status).toBe(0);
    expect(ok.stdout.toString()).toBe("pr-3---shop-preview-abc123-uc.a.run.app\n");
    expect(run("--target", "--url", "https://x.com/", "--service", "shop").status).toBe(1);
  });
});

describe("screenshotFiles and verdictProblems (AI-878): what leaves the run", () => {
  it("keeps PNGs only, never through a symlink, at most MAX_SCREENSHOTS", () => {
    const dir = mkdtempSync(join(tmpdir(), "shots-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "a.png"), PNG);
    writeFileSync(join(dir, "sub", "b.png"), PNG);
    writeFileSync(join(dir, "fake.png"), "not a png");
    writeFileSync(join(dir, "bad name.png"), PNG);
    symlinkSync("/etc/hostname", join(dir, "link.png"));
    const { keep, drop } = screenshotFiles(dir);
    expect(keep).toEqual(["a.png", "sub/b.png"]);
    expect(drop.map((d) => d.why).sort()).toEqual(["bad name", "not a PNG", "not a regular file"]);

    const many = mkdtempSync(join(tmpdir(), "shots-"));
    for (let i = 0; i < MAX_SCREENSHOTS + 2; i++) {
      writeFileSync(join(many, `s${String(i).padStart(2, "0")}.png`), PNG);
    }
    const capped = screenshotFiles(many);
    expect(capped.keep).toHaveLength(MAX_SCREENSHOTS);
    expect(capped.drop.every((d) => d.why === "over the cap")).toBe(true);
  });

  const verdict = (path) =>
    JSON.stringify({
      tickets: [{ key: "AI-1", criteria: [{ screenshots: [{ path, caption: "home" }] }] }],
    });

  it("refuses a verdict with a token or a screenshot that was not collected", () => {
    expect(verdictProblems(verdict("a.png"), { collected: ["a.png"] })).toEqual([]);
    expect(verdictProblems(verdict("b.png"), { collected: ["a.png"] })).toEqual([
      "screenshot b.png was not collected",
    ]);
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl";
    expect(verdictProblems(`{"summary":"${jwt}"}`, { collected: [] })).toEqual([
      "the verdict carries a token",
    ]);
    expect(
      verdictProblems(`{"summary":"secret-xyz"}`, { collected: [], token: "secret-xyz" }),
    ).toEqual(["the verdict carries a token"]);
  });

  it("the CLI copies kept screenshots to the upload folder and fails on a bad verdict", () => {
    const dir = mkdtempSync(join(tmpdir(), "shots-"));
    const out = mkdtempSync(join(tmpdir(), "upload-"));
    const file = join(mkdtempSync(join(tmpdir(), "verdict-")), "verdict.json");
    writeFileSync(join(dir, "a.png"), PNG);
    writeFileSync(join(dir, "notes.txt"), "x");
    writeFileSync(file, verdict("a.png"));
    const ok = run("--collect", "--dir", dir, "--out", out, "--verdict", file);
    expect(ok.stderr.toString()).toBe("");
    expect(ok.status).toBe(0);
    expect(readdirSync(out)).toEqual(["a.png"]);
    writeFileSync(file, verdict("missing.png"));
    expect(run("--collect", "--dir", dir, "--out", out, "--verdict", file).status).toBe(1);
  });
});
