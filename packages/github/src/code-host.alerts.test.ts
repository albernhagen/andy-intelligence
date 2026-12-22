import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GitHubCodeHost } from "./code-host";

/** AI-498: `listDependencyAlerts` against a stand-in GitHub. */

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const urlOf = (input: string | URL | Request) =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/** Routes GitHub API calls by method + path; anything else is a 500. */
function fakeGitHub(routes: Record<string, (url: URL) => Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    const route = routes[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
    return route ? route(url) : json(500, { message: `unexpected ${url.pathname}` });
  });
}

const installed = {
  "GET /repos/albernhagen/andy-intelligence/installation": () =>
    json(200, { id: 42, permissions: { contents: "write", metadata: "read" } }),
  "POST /app/installations/42/access_tokens": () =>
    json(201, {
      token: "ghs_test",
      expires_at: "2099-01-01T00:00:00Z",
      permissions: {},
      repository_selection: "selected",
    }),
};

const host = (fetch: typeof globalThis.fetch) =>
  new GitHubCodeHost({ appId: "1", slug: "andy-intelligence", privateKey }, fetch);

describe("listDependencyAlerts", () => {
  const A = "/repos/albernhagen/andy-intelligence/dependabot/alerts";
  const alert = {
    number: 7,
    html_url: "https://github.com/albernhagen/andy-intelligence/security/dependabot/7",
    dependency: {
      package: { name: "undici", ecosystem: "npm" },
      manifest_path: "pnpm-lock.yaml",
    },
    security_advisory: { ghsa_id: "GHSA-aaaa-bbbb-cccc", cve_id: null, summary: "Bad thing" },
    security_vulnerability: { severity: "high", first_patched_version: { identifier: "7.1.2" } },
  };

  it("GivenOpenAlerts_WhenListed_ThenOnlyOpenHighAndCriticalAreAskedForAndMapped", async () => {
    let query = "";
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${A}`]: (url) => {
        query = url.search;
        return json(200, [alert, { number: 8 }]);
      },
    });
    const listing = await host(fetch).listDependencyAlerts("albernhagen/andy-intelligence");
    expect(new URLSearchParams(query).get("state")).toBe("open");
    expect(new URLSearchParams(query).get("severity")).toBe("high,critical");
    expect(listing).toEqual({
      status: "ok",
      complete: true,
      alerts: [
        {
          number: 7,
          url: alert.html_url,
          severity: "high",
          packageName: "undici",
          ecosystem: "npm",
          manifestPath: "pnpm-lock.yaml",
          advisoryId: "GHSA-aaaa-bbbb-cccc",
          cveId: null,
          summary: "Bad thing",
          patchedVersion: "7.1.2",
        },
      ],
    });
  });

  it("GivenTheAppLacksTheGrant_WhenListed_ThenNoPermission", async () => {
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${A}`]: () => json(403, { message: "Resource not accessible by integration" }),
    });
    expect(await host(fetch).listDependencyAlerts("albernhagen/andy-intelligence")).toEqual({
      status: "no_permission",
    });
  });

  it("GivenAlertsAreOff_WhenListed_ThenAlertsOff", async () => {
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${A}`]: () =>
        json(403, { message: "Dependabot alerts are disabled for this repository." }),
    });
    expect(await host(fetch).listDependencyAlerts("albernhagen/andy-intelligence")).toEqual({
      status: "alerts_off",
    });
  });

  it("GivenTheAppIsNotInstalled_WhenListed_ThenNull", async () => {
    const fetch = fakeGitHub({
      "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
    });
    expect(await host(fetch).listDependencyAlerts("albernhagen/other")).toBeNull();
  });
});
