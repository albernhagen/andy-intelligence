import { describe, expect, it, vi } from "vitest";
import { mayHoldPrivateText, urlHosts } from "./private-text";

/** AI-1463 (ADR-0729): the check on a fix's text before Autopilot publishes it. */

const check = (markdown: string, docs: Record<string, string> = {}) =>
  mayHoldPrivateText(
    [{ path: "docs/architecture/data.md", markdown }],
    async (file) => docs[file] ?? null,
  );

// Built from parts so no scanner reads this file as holding a key.
const fake = (prefix: string, length: number) => prefix + "a1B2".repeat(length / 4);

describe("mayHoldPrivateText", () => {
  it.each([
    ["a GitHub token", `Use ${fake("ghp_", 36)}.`],
    ["an AWS key id", `Key ${"AKIA" + "ABCD1234EFGH5678"}.`],
    ["a private key", "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIE"],
    ["a JWT", `${fake("eyJ", 12)}.${fake("", 12)}.sig`],
    ["a model API key", fake("sk-ant-", 40)],
    ["an assigned password", "DB_PASSWORD=hunter2hunter2"],
    ["a camelCase secret in JSON", `"clientSecret": "${fake("", 16)}"`],
    ["a camelCase password", "dbPassword=hunter2hunter2"],
    ["a camelCase token", `accessToken: '${fake("", 16)}'`],
    ["a name ending after the secret word", "SECRET_KEY=s3cr3t-django-k3y"],
    ["a basic auth header", `Authorization: Basic ${"dXNlcjpw" + "YXNzd29yZA=="}`],
    ["a bearer token", `Authorization header: Bearer ${fake("", 24)}`],
    ["a password in a URL", "postgres://app:s3cret@localhost/db"],
    ["a long random string", `The value is ${fake("", 40)}.`],
    ["an email address", "Mail jo.doe+ops@corp.example today."],
  ])("GivenTextWith%s_WhenChecked_ThenHeld", async (_what, text) => {
    expect(await check(text)).toBe(true);
  });

  it.each([
    ["prose naming secrets", "The token: the App's own. Secrets live in Secret Manager."],
    ["prose after a compound name", "`clientSecret`: the OAuth app's. SECRET_KEY = rotated."],
    ["a commit sha", "Pinned at 8f2c1d9a0b7e6f5c4d3a2b1c0d9e8f7a6b5c4d3e."],
    ["a long path", "See docs/architecture/adr/0596-secrets-check-keeps-secrets-from-runs.md."],
    ["a pinned action and package", "`actions/checkout@v4.1.1` and `pnpm@9.0.0`."],
    ["a risk id and code", "R-AI-1415: `// see sectionText` in risk-and-task-limits."],
  ])("GivenTextWith%s_WhenChecked_ThenNotHeld", async (_what, text) => {
    expect(await check(text)).toBe(false);
  });

  it("GivenNoLink_WhenChecked_ThenNoDocIsRead", async () => {
    const read = vi.fn(async () => null);
    await mayHoldPrivateText([{ path: "docs/architecture/data.md", markdown: "Data." }], read);
    expect(read).not.toHaveBeenCalled();
  });

  it("GivenAHostTheChangedFileOrAMappedSectionLinksTo_WhenChecked_ThenNotHeld", async () => {
    const link = "See [the guide](https://Guide.example.com:443/a).";
    const where = "Old: http://guide.example.com/b";
    expect(await check(link, { "docs/architecture/data.md": where })).toBe(false);
    const map = JSON.stringify({ sections: { "product.users": "docs/who.md#users" } });
    expect(await check(link, { "docs/sections.json": map, "docs/who.md": where })).toBe(false);
  });

  it.each([
    "https://wiki.corp.internal/x",
    "-https://wiki.corp.internal/x",
    "www.corp.internal/x",
    "[x](//corp.internal/x)",
    "ftp://10.0.0.7/dump",
    "https://wiki.corp.internal\\@guide.example.com/",
    "https://guide.example.com.corp.internal/",
  ])("GivenALinkToANewHost_%s_ThenHeld", async (link) => {
    const docs = { "docs/architecture/data.md": "https://guide.example.com" };
    expect(await check(`See ${link}`, docs)).toBe(true);
  });
});

describe("urlHosts", () => {
  it("GivenLinksInMarkdown_WhenRead_ThenBareLowerCaseHosts", () => {
    const text = "<https://A.example.com.> (http://u@b.example.com:8080/p) **https://c.io**";
    expect([...urlHosts(text)]).toEqual(["a.example.com", "b.example.com", "c.io"]);
  });
});
