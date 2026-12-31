import { DEFAULT_ROUTING, InMemoryRoutingConfigStore } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { REPO, createdApp, githubApp, repo } from "./test-app";
import { baselineDeviationsAudience } from "./baseline-deviations";
import {
  SYSTEM_REVIEW_MODEL_PATH,
  SYSTEM_REVIEW_MODEL_RATE_LIMIT,
  systemReviewModelAudience,
} from "./system-review-model";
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

async function setup() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const routing = new InMemoryRoutingConfigStore();
  const t = githubApp({ verifySystemReviewModelToken: verify }, { routing });
  t.host.install(repo(OTHER));
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "MG", key: "MG", repos: [OTHER] });
  const read = (claims: ActionsClaims | string | null) =>
    t.call(
      SYSTEM_REVIEW_MODEL_PATH,
      { method: "GET" },
      claims === null ? null : typeof claims === "string" ? claims : JSON.stringify(claims),
    );
  return { ...t, read, routing, project };
}

describe("system review model endpoint (AI-1046)", () => {
  it("GivenNoStoredRouting_WhenTheReviewReads_ThenFableOnFrontier", async () => {
    const { read } = await setup();
    const res = await read(review());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      repository: OTHER,
      tier: "frontier",
      model: "claude-fable-5-2",
      reason: null,
      mergeMode: "all-clean",
    });
  });

  it.each([
    ["low-risk", "low-risk"],
    ["manual", "manual"],
    [null, "manual"],
  ] as const)("GivenMergeMode%s_WhenTheReviewReads_Then%s", async (saved, answered) => {
    const { read, tracker, project } = await setup();
    await tracker.updateProject(project.id, { mergeMode: saved });
    expect(await (await read(review())).json()).toMatchObject({ mergeMode: answered });
  });

  it("GivenTheProjectsWeeklyReviewsOnStrong_WhenTheReviewReads_ThenOpus", async () => {
    const { read, routing, project } = await setup();
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        scope: "project",
        projectId: project.id,
        groups: { ...DEFAULT_ROUTING.groups, "weekly-reviews": "strong" },
      },
      null,
    );
    expect(await (await read(review())).json()).toMatchObject({
      tier: "strong",
      model: "claude-opus-5-6",
    });
  });

  it("GivenNoSubscriptionRouteInTheTier_WhenTheReviewReads_ThenNoModelAndWhy", async () => {
    const { read, routing, project } = await setup();
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        scope: "project",
        projectId: project.id,
        tiers: {
          ...DEFAULT_ROUTING.tiers,
          frontier: [{ harness: "claude-code", provider: "claude-api", model: "fable" }],
        },
      },
      null,
    );
    const body = (await (await read(review())).json()) as { reason: string };
    expect(body).toMatchObject({ tier: "frontier", model: null });
    expect(body.reason).toContain("no subscription route");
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
    for (let i = 0; i < SYSTEM_REVIEW_MODEL_RATE_LIMIT; i++) {
      expect((await read(review())).status).toBe(200);
    }
    expect((await read(review())).status).toBe(429);
  });

  it("GivenATokenForAnotherRoute_WhenThisRouteVerifiesIt_ThenItIsRefused", async () => {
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
    const forModel = actionsTokenVerifier(systemReviewModelAudience(`${url}/`), jwks);
    expect(systemReviewModelAudience(url)).toBe("https://cp.example/github/system-review-model");
    await expect(forModel(await sign(systemReviewModelAudience(url)))).resolves.toMatchObject({
      repository: OTHER,
    });
    await expect(forModel(await sign(url))).rejects.toThrow();
    await expect(forModel(await sign(baselineDeviationsAudience(url)))).rejects.toThrow();
    await expect(
      actionsTokenVerifier(url, jwks)(await sign(systemReviewModelAudience(url))),
    ).rejects.toThrow();
  });
});
