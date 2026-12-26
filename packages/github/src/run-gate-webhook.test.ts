import { describe, expect, it } from "vitest";
import { fakeGitHub, host, installed, json } from "./code-host.fixtures";
import { toRunGateDelivery } from "./run-gate-webhook";
import { WebhookPayloadError } from "./webhook";

const REPO = "albernhagen/andy-intelligence";
const CALLBACK = `https://api.github.com/repos/${REPO}/actions/runs/77/deployment_protection_rule`;
const payload = (over: Record<string, unknown> = {}) => ({
  action: "requested",
  environment: "review",
  event: "pull_request",
  deployment_callback_url: CALLBACK,
  repository: { full_name: REPO },
  pull_requests: [{ number: 12, title: "ignored text" }],
  ...over,
});

describe("toRunGateDelivery (AI-1113)", () => {
  it("GivenARequestedRule_WhenParsed_ThenRepoRunEnvironmentAndPrNumbers", () => {
    expect(toRunGateDelivery(payload())).toEqual({
      repo: REPO,
      runId: "77",
      environment: "review",
      prNumbers: [12],
    });
    expect(toRunGateDelivery(payload({ pull_requests: undefined }))?.prNumbers).toEqual([]);
    const nested = payload({ deployment: { pull_requests: [{ number: 12 }, { number: 13 }] } });
    expect(toRunGateDelivery(nested)?.prNumbers).toEqual([12, 13]);
  });

  it("GivenAnotherAction_WhenParsed_ThenNull", () => {
    expect(toRunGateDelivery(payload({ action: "other" }))).toBeNull();
  });

  it("GivenACallbackForAnotherRepoOrHost_WhenParsed_ThenItThrows", () => {
    for (const url of [
      CALLBACK.replace(REPO, "evil/repo"),
      CALLBACK.replace("api.github.com", "evil.test"),
      `${CALLBACK}?x=1`,
    ]) {
      expect(() => toRunGateDelivery(payload({ deployment_callback_url: url }))).toThrow(
        WebhookPayloadError,
      );
    }
  });

  it("GivenABadShape_WhenParsed_ThenItThrows", () => {
    expect(() => toRunGateDelivery(null)).toThrow(WebhookPayloadError);
    expect(() => toRunGateDelivery(payload({ environment: "" }))).toThrow(WebhookPayloadError);
  });
});

describe("GitHubCodeHost.answerRunGate (AI-1113)", () => {
  const ROUTE = `POST /repos/${REPO}/actions/runs/77/deployment_protection_rule`;

  it("GivenAnApproval_WhenAnswered_ThenItPostsTheStateEnvironmentAndComment", async () => {
    const bodies: unknown[] = [];
    const fetch = fakeGitHub({
      ...installed,
      [ROUTE]: (init) => {
        bodies.push(JSON.parse(init?.body as string));
        return new Response(null, { status: 204 });
      },
    });
    expect(await host(fetch).answerRunGate(REPO, "77", "review", true, "ok")).toBe(true);
    expect(await host(fetch).answerRunGate(REPO, "77", "review", false, "x".repeat(2000))).toBe(
      true,
    );
    expect(bodies[0]).toEqual({ environment_name: "review", state: "approved", comment: "ok" });
    expect(bodies[1]).toMatchObject({ state: "rejected", comment: "x".repeat(1024) });
  });

  it("GivenAnAnsweredOrUnknownRun_WhenAnswered_ThenFalse", async () => {
    const answered = fakeGitHub({ ...installed, [ROUTE]: () => json(422, { message: "done" }) });
    expect(await host(answered).answerRunGate(REPO, "77", "review", true, "ok")).toBe(false);
    expect(await host(answered).answerRunGate(REPO, "7x", "review", true, "ok")).toBe(false);
  });

  it("GivenAServerError_WhenAnswered_ThenItThrows", async () => {
    const broken = fakeGitHub({ ...installed, [ROUTE]: () => json(502, { message: "down" }) });
    await expect(host(broken).answerRunGate(REPO, "77", "review", true, "ok")).rejects.toThrow();
  });
});
