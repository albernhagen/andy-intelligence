import { InMemoryBaselineConfigStore, type BaselineConfig } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { REPO, createdApp, githubApp, repo } from "./test-app";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import {
  BASELINE_DEVIATIONS_PATH,
  BASELINE_DEVIATIONS_RATE_LIMIT,
  baselineDeviationsAudience,
} from "./baseline-deviations";
import {
  ACTIONS_ISSUER,
  SYSTEM_REVIEW_RUN_REF,
  actionsTokenVerifier,
  type ActionsClaims,
} from "./token";

/** Stand-in for Actions OIDC verification: the bearer is the JSON of its claims. */
const verify = async (jwt: string): Promise<ActionsClaims> => {
  if (!jwt.startsWith("{")) throw new Error("bad signature");
  return JSON.parse(jwt) as ActionsClaims;
};

const OTHER = "albernhagen/managed";
const review = (repository = OTHER, extra: Partial<ActionsClaims> = {}): ActionsClaims => ({
  repository,
  workflow_ref: `${repository}/.github/workflows/system-security-review.yml@refs/heads/main`,
  job_workflow_ref: SYSTEM_REVIEW_RUN_REF,
  run_id: "7",
  event_name: "schedule",
  ...extra,
});

const meta = { updatedAt: "2026-12-01T00:00:00.000Z", updatedBy: "user:andy" };

async function setup(config?: (projectId: string) => BaselineConfig) {
  const baselineConfigs = new InMemoryBaselineConfigStore();
  const t = githubApp({ verifyBaselineDeviationsToken: verify }, { baselineConfigs });
  t.host.install(repo(OTHER));
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "MG", key: "MG", repos: [OTHER] });
  if (config) await baselineConfigs.put(config(project.id), null);
  const read = (claims: ActionsClaims | string | null) =>
    t.call(
      BASELINE_DEVIATIONS_PATH,
      { method: "GET" },
      claims === null ? null : typeof claims === "string" ? claims : JSON.stringify(claims),
    );
  return { ...t, read };
}

describe("baseline deviations endpoint (AI-627)", () => {
  it("GivenTheSystemReviewOfARegisteredRepo_WhenItReads_ThenTheControlPlanesDeviationsInTheMirrorShape", async () => {
    const { read } = await setup((projectId) => ({
      projectId,
      items: {
        ".github/workflows/e2e.yml": {
          state: "off",
          reason: "no UI",
          keptAtVersion: null,
          ...meta,
        },
        // On the security floor: ignored, as the update PR's mirror leaves it out.
        ".github/workflows/security-review.yml": {
          state: "off",
          reason: "noisy",
          keptAtVersion: null,
          ...meta,
        },
      },
      rules: {
        "protect-release-tags/update": {
          state: "keep-local",
          reason: "own tags",
          keptAtVersion: null,
          ...meta,
        },
      },
      catchUpSkips: {},
      autoUpdatePausedUntil: null,
      requiredChecks: [],
      updatedAt: meta.updatedAt,
    }));
    const res = await read(review());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repository: OTHER,
      overrides: {
        paths: { ".github/workflows/e2e.yml": { state: "off", reason: "no UI" } },
        rules: { "protect-release-tags/update": { state: "keep-local", reason: "own tags" } },
      },
    });
  });

  it("GivenNoStoredConfig_WhenTheReviewReads_ThenNoOverrides", async () => {
    const { read } = await setup();
    const res = await read(review());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repository: OTHER, overrides: null });
  });

  it("GivenNoOrAForgedToken_WhenReading_Then401", async () => {
    const { read } = await setup();
    expect((await read(null)).status).toBe(401);
    expect((await read("forged")).status).toBe(401);
  });

  it("GivenAnyOtherWorkflowRefOrTriggerOrAnUnregisteredRepo_WhenReading_Then403", async () => {
    const { read } = await setup();
    const callerRef = `${OTHER}/.github/workflows/system-security-review.yml@refs/heads/main`;
    for (const extra of [
      { job_workflow_ref: callerRef },
      { job_workflow_ref: undefined },
      { workflow_ref: callerRef.replace("refs/heads/main", "refs/heads/evil") },
      { workflow_ref: `${OTHER}/.github/workflows/ci.yml@refs/heads/main` },
      { event_name: "push" },
    ]) {
      expect((await read(review(OTHER, extra))).status).toBe(403);
    }
    expect((await read(review(REPO))).status).toBe(403);
  });

  it("GivenTooManyReadsInAMinute_WhenReading_Then429", async () => {
    const { read } = await setup();
    for (let i = 0; i < BASELINE_DEVIATIONS_RATE_LIMIT; i++) {
      expect((await read(review())).status).toBe(200);
    }
    expect((await read(review())).status).toBe(429);
  });
});

describe("baseline deviations audience (AI-627)", () => {
  it("GivenATokenForOneRoute_WhenTheOtherVerifiesIt_ThenItIsRefused", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwks = createLocalJWKSet({
      keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }],
    });
    const sign = (aud: string) =>
      new SignJWT({ ...review() })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(ACTIONS_ISSUER)
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    const url = "https://cp.example";
    const forToken = actionsTokenVerifier(url, jwks);
    const forDeviations = actionsTokenVerifier(baselineDeviationsAudience(`${url}/`), jwks);
    expect(baselineDeviationsAudience(url)).toBe("https://cp.example/github/baseline-deviations");
    await expect(forDeviations(await sign(baselineDeviationsAudience(url)))).resolves.toMatchObject(
      {
        repository: OTHER,
      },
    );
    await expect(forToken(await sign(baselineDeviationsAudience(url)))).rejects.toThrow();
    await expect(forDeviations(await sign(url))).rejects.toThrow();
  });
});
