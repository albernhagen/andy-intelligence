import { generateKeyPairSync } from "node:crypto";
import sodium from "libsodium-wrappers";
import { describe, expect, it, vi } from "vitest";
import { GitHubCodeHost } from "./code-host";

// AI-565 (ADR-0212): the agent token, sealed, as one fixed secret on the repo or its environment.
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeGitHub(routes: Record<string, (init?: RequestInit) => Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const route = routes[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
    return route ? route(init) : json(500, { message: `unexpected ${url.pathname}` });
  });
}

const REPO = "albernhagen/widgets";
const R = `/repos/${REPO}`;
const installed = {
  [`GET ${R}/installation`]: () =>
    json(200, { id: 42, permissions: { contents: "write", metadata: "read" } }),
  "POST /app/installations/42/access_tokens": () =>
    json(201, { token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
};
const host = (fetch: typeof globalThis.fetch) =>
  new GitHubCodeHost({ appId: "1", slug: "andy-intelligence", privateKey }, fetch);

async function keyPair() {
  await sodium.ready;
  const pair = sodium.crypto_box_keypair();
  return { pair, key: sodium.to_base64(pair.publicKey, sodium.base64_variants.ORIGINAL) };
}

describe("GitHubCodeHost.writeAgentToken", () => {
  it.each([
    ["repo", `${R}/actions/secrets`],
    ["agent", `${R}/environments/agent/secrets`],
    ["review", `${R}/environments/review/secrets`],
    ["preview-check", `${R}/environments/preview-check/secrets`],
  ] as const)(
    "GivenTarget%s_WhenWritten_ThenTheFixedSecretIsPutSealedToThatTargetsKey",
    async (target, base) => {
      const { pair, key } = await keyPair();
      const put = vi.fn((_init?: RequestInit) => new Response(null, { status: 201 }));
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${base}/public-key`]: () => json(200, { key_id: "k1", key }),
        [`PUT ${base}/CLAUDE_CODE_OAUTH_TOKEN`]: put,
      });
      expect(await host(fetch).writeAgentToken(REPO, target, "sk-ant-oat01-x")).toEqual({
        result: "written",
      });
      const sent = put.mock.calls[0]![0]!.body as string;
      expect(sent).not.toContain("sk-ant");
      const body = JSON.parse(sent) as { key_id: string; encrypted_value: string };
      expect(body.key_id).toBe("k1");
      const opened = sodium.crypto_box_seal_open(
        sodium.from_base64(body.encrypted_value, sodium.base64_variants.ORIGINAL),
        pair.publicKey,
        pair.privateKey,
      );
      expect(sodium.to_string(opened)).toBe("sk-ant-oat01-x");
    },
  );

  it("GivenNoAgentEnvironment_WhenWritten_ThenNoEnvironment", async () => {
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${R}/environments/agent/secrets/public-key`]: () => json(404, { message: "Not Found" }),
    });
    expect(await host(fetch).writeAgentToken(REPO, "agent", "t")).toEqual({
      result: "no_environment",
    });
  });

  it("GivenTheAppLacksSecretsWrite_WhenWritten_ThenRefusedWithTheStatus", async () => {
    const { key } = await keyPair();
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${R}/actions/secrets/public-key`]: () => json(200, { key_id: "k1", key }),
      [`PUT ${R}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: () =>
        json(403, { message: "Resource not accessible by integration" }),
    });
    expect(await host(fetch).writeAgentToken(REPO, "repo", "t")).toEqual({
      result: "refused",
      status: 403,
    });
  });

  it("GivenAServerError_WhenWritten_ThenThrowsWithoutTheValue", async () => {
    const { key } = await keyPair();
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${R}/actions/secrets/public-key`]: () => json(200, { key_id: "k1", key }),
      [`PUT ${R}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: () => json(502, { message: "bad" }),
    });
    const err = await host(fetch)
      .writeAgentToken(REPO, "repo", "sk-ant-secret")
      .then(
        () => new Error("no throw"),
        (e: unknown) => e as Error,
      );
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/agent token repo write failed \(502\)/);
    expect(err.message).not.toContain("sk-ant");
  });

  it("GivenAnUnknownTargetOrEmptyValue_WhenWritten_ThenThrowsWithoutCallingGitHub", async () => {
    const fetch = fakeGitHub(installed);
    await expect(host(fetch).writeAgentToken(REPO, "org" as never, "t")).rejects.toThrow();
    await expect(host(fetch).writeAgentToken(REPO, "repo", "")).rejects.toThrow(/empty/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("GivenTheAppIsNotInstalled_WhenWritten_ThenNull", async () => {
    const fetch = fakeGitHub({ [`GET ${R}/installation`]: () => json(404, { message: "x" }) });
    expect(await host(fetch).writeAgentToken(REPO, "repo", "t")).toBeNull();
  });
});

describe("GitHubCodeHost.deleteAgentToken (AI-1274)", () => {
  it.each([
    [204, { result: "deleted" }],
    [404, { result: "absent" }],
    [403, { result: "refused", status: 403 }],
  ] as const)(
    "GivenTheHostAnswers%s_WhenDeleted_ThenTheFixedSecretAnswer",
    async (status, want) => {
      const del = vi.fn(() =>
        status === 204 ? new Response(null, { status }) : json(status, { message: "x" }),
      );
      const fetch = fakeGitHub({
        ...installed,
        [`DELETE ${R}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: del,
      });
      expect(await host(fetch).deleteAgentToken(REPO)).toEqual(want);
      expect(del).toHaveBeenCalledTimes(1);
    },
  );
});
