import { generateKeyPairSync } from "node:crypto";
import { vi } from "vitest";
import { GitHubCodeHost } from "./code-host";

// Shared by the code-host.*.test.ts files that were one file before AI-1112.

export const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" }, // the format GitHub hands out
  publicKeyEncoding: { type: "spki", format: "pem" },
});

export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Routes GitHub API calls by method + path; anything else is a 500. */
export function fakeGitHub(routes: Record<string, (init?: RequestInit, url?: URL) => Response>) {
  return vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    // Octokit encodes `/` in a path parameter (as GitHub accepts it): match the decoded path.
    const route = routes[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
    return Promise.resolve(
      route ? route(init, url) : json(500, { message: `unexpected ${url.pathname}` }),
    );
  });
}

export const installed: Record<string, () => Response> = {
  "GET /repos/albernhagen/andy-intelligence/installation": () =>
    json(200, { id: 42, permissions: { contents: "write", metadata: "read" } }),
  "POST /app/installations/42/access_tokens": () =>
    json(201, {
      token: "ghs_test",
      expires_at: "2099-01-01T00:00:00Z",
      permissions: {},
      repository_selection: "selected",
    }),
  "GET /repos/albernhagen/andy-intelligence": () =>
    json(200, {
      full_name: "albernhagen/andy-intelligence",
      default_branch: "main",
      private: false,
      html_url: "https://github.com/albernhagen/andy-intelligence",
    }),
};

export const host = (fetch: typeof globalThis.fetch) =>
  new GitHubCodeHost({ appId: "1", slug: "andy-intelligence", privateKey }, fetch);
