import {
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryReviewFindingSource,
  InMemoryRunStore,
  InMemoryWorkTracker,
  ReviewFinding,
  type ConfigChange,
  type ConfigProposalSweep,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { ownerOnlyAccess } from "./project-access";

/** ADR-0097 (AI-100): sweep → pending ConfigChange → list → Andy rejects; nothing applied. */

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "uid-1", email: "andy@example.com", emailVerified: true };
  },
};

const finding = (pullNumber: number): ReviewFinding =>
  ReviewFinding.parse({
    projectId: "ai",
    repo: "albernhagen/andy-intelligence",
    pullNumber,
    reviewer: "adversarial",
    severity: "should-fix",
    kind: "missing-test",
    title: "No test for the error path",
    file: null,
    headSha: "abc1234",
    recordedAt: `2026-11-12T10:0${pullNumber}:00.000Z`,
  });

async function setup(options: { store?: boolean; findings?: boolean } = {}) {
  const tracker = new InMemoryWorkTracker();
  const repo = "albernhagen/andy-intelligence";
  // Autopilot off (AI-717): these tests decide proposals by hand.
  await tracker.updateProject(
    (await tracker.createProject({ name: "AI", key: "AI", repos: [repo] })).id,
    { autopilot: false },
  );
  // AI-1118: these tests decide Inbox proposals, which the sweep made before AI-1118.
  const changes = new InMemoryConfigChangeStore({ pendingInsteadOfImprove: true });
  const findings = new InMemoryReviewFindingSource();
  const host = new InMemoryCodeHost([
    { fullName: repo, defaultBranch: "main", private: false, url: `https://github.com/${repo}` },
  ]);
  const connections = new InMemoryCodeHostConnectionStore();
  await connections.save({
    appId: "1",
    slug: "andy-intelligence",
    clientId: "Iv1",
    owner: "albernhagen",
    privateKey: "PEM",
    webhookSecret: "whs",
    connectedAt: "2026-11-03T00:00:00.000Z",
  });
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    ...(options.store === false ? {} : { configChanges: changes }),
    ...(options.findings === false ? {} : { reviewFindings: findings }),
    github: {
      publicUrl: "https://control-plane.example.run.app",
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
    },
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { authorization: "Bearer andy", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      json: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as unknown,
    };
  };
  return { call, changes, findings, host, tracker };
}

describe("config proposals API", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAKindOnThreePulls_WhenSweptTwiceAndListed_ThenOnePendingChangeAndASecondSweepIsThrottled", async () => {
    const { call, findings } = await setup();
    findings.add(finding(1), finding(2), finding(3));

    const first = await call("POST", "/api/projects/ai/config-proposals/sweep");
    const second = await call("POST", "/api/projects/ai/config-proposals/sweep");
    const listed = await call("GET", "/api/config-changes?projectId=ai");

    expect(first.status).toBe(200);
    expect((first.json as ConfigProposalSweep).created).toHaveLength(1);
    expect((second.json as ConfigProposalSweep).created).toEqual([]);
    expect(listed.json as ConfigChange[]).toMatchObject([
      { status: "pending", entityId: "AGENTS.md", projectId: "ai", appliedAt: null },
    ]);
  });

  for (const [action, status] of [
    ["accept", "accepted"],
    ["reject", "rejected"],
  ] as const) {
    it(`GivenAPendingChange_WhenAndyCalls_${action}_ThenDecidedAsHisActorAndNoLongerPending`, async () => {
      const { call, findings } = await setup();
      findings.add(finding(1), finding(2), finding(3));
      const sweep = (await call("POST", "/api/projects/ai/config-proposals/sweep"))
        .json as ConfigProposalSweep;

      const decided = await call("POST", `/api/config-changes/${sweep.created[0]}/${action}`);
      const again = await call("POST", `/api/config-changes/${sweep.created[0]}/${action}`);

      expect(decided.status).toBe(200);
      expect(decided.json).toMatchObject({ status, decidedBy: "user:uid-1", appliedAt: null });
      expect(again.status).toBe(409);
      expect((await call("GET", "/api/config-changes")).json).toEqual([]);
    });
  }

  it("GivenTwoPendingChanges_WhenAndyAcceptsAll_ThenOneAppPrAndBothAcceptedWithIt", async () => {
    const { call, findings, host } = await setup();
    const of = (n: number, kind: string) => ({ ...finding(n), kind });
    findings.add(...[1, 2, 3].flatMap((n) => [of(n, "a-kind"), of(n, "b-kind")]));
    const sweep = (await call("POST", "/api/projects/ai/config-proposals/sweep"))
      .json as ConfigProposalSweep;

    const decided = await call("POST", "/api/config-changes/decide", {
      ids: sweep.created,
      decision: "accept",
    });

    expect(decided.status).toBe(200);
    expect(host.proposals).toHaveLength(1);
    expect(decided.json).toMatchObject({
      pullRequest: { number: host.proposals[0]!.opened.number },
      changes: [{ status: "accepted" }, { status: "accepted" }],
    });
  });

  it("GivenABadDecisionBody_WhenPosted_Then400", async () => {
    const { call } = await setup();
    expect(
      (await call("POST", "/api/config-changes/decide", { ids: [], decision: "accept" })).status,
    ).toBe(400);
  });

  it("GivenASweepJustRan_WhenSweptAgain_ThenThrottled", async () => {
    const { call } = await setup();
    await call("POST", "/api/projects/ai/config-proposals/sweep");
    const { json } = await call("POST", "/api/projects/ai/config-proposals/sweep");
    expect(json).toMatchObject({ throttled: true });
  });

  it("GivenNoFindingSource_WhenSwept_ThenNothingIsProposed", async () => {
    const { call } = await setup({ findings: false });
    const { status, json } = await call("POST", "/api/projects/ai/config-proposals/sweep");
    expect(status).toBe(200);
    expect(json).toMatchObject({ findingsRead: 0, created: [] });
  });

  it("GivenAnUnknownProjectOrChange_WhenCalled_Then422", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/projects/zz/config-proposals/sweep")).status).toBe(422);
    expect((await call("POST", "/api/config-changes/nope/reject")).status).toBe(422);
    expect((await call("GET", "/api/config-changes?projectId=zz")).status).toBe(422);
  });

  it("GivenNoConfigChangeStore_WhenListed_ThenTheRouteIsAbsent", async () => {
    const { call } = await setup({ store: false });
    expect((await call("GET", "/api/config-changes")).status).toBe(404);
  });

  it("GivenAutopilotOn_WhenASweepFindsAGenericKind_ThenAutopilotRejectsItAndAndyCanUndoOnce", async () => {
    const { call, findings, tracker } = await setup();
    await tracker.updateProject("ai", { autopilot: true });
    const generic = (n: number) => ReviewFinding.parse({ ...finding(n), kind: "edge-case" });
    findings.add(generic(1), generic(2), generic(3));

    const sweep = (await call("POST", "/api/projects/ai/config-proposals/sweep"))
      .json as ConfigProposalSweep;
    const view = await call("GET", "/api/projects/ai/autopilot");

    expect(view.status).toBe(200);
    const actions = (view.json as { actions: { id: string; kind: string }[] }).actions;
    expect(actions).toMatchObject([{ kind: "reject_config_change" }]);
    expect((await call("GET", "/api/config-changes")).json).toEqual([]);

    const undone = await call("POST", `/api/projects/ai/autopilot/actions/${actions[0]!.id}/undo`);
    const again = await call("POST", `/api/projects/ai/autopilot/actions/${actions[0]!.id}/undo`);
    const missing = await call("POST", "/api/projects/ai/autopilot/actions/nope/undo");

    expect(undone.status).toBe(200);
    expect(undone.json).toMatchObject({ undoneBy: "user:uid-1" });
    expect(again.status).toBe(409);
    expect(missing.status).toBe(422);
    expect((await call("GET", "/api/config-changes")).json).toMatchObject([
      { id: sweep.created[0], status: "pending" },
    ]);
  });

  it("GivenAutopilotOff_WhenAndyRunsDoAllOnProposals_ThenThePreviewedOnesFollowTheRuleWithUndo", async () => {
    const { call, findings } = await setup();
    const generic = (n: number) => ReviewFinding.parse({ ...finding(n), kind: "edge-case" });
    findings.add(generic(1), generic(2), generic(3));
    const sweep = (await call("POST", "/api/projects/ai/config-proposals/sweep"))
      .json as ConfigProposalSweep;
    const id = sweep.created[0]!;

    const preview = await call("POST", "/api/needs-you/do-all/preview", {
      cluster: "config_proposals",
      projectId: "ai",
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      label: "Take recommendations",
      rows: [{ subject: { id }, act: true }],
      more: 0,
    });
    // Nothing runs on a preview.
    expect((await call("GET", "/api/config-changes")).json).toMatchObject([{ id }]);

    const run = await call("POST", "/api/needs-you/do-all/run", {
      cluster: "config_proposals",
      projectId: "ai",
      ids: [id],
    });
    expect(run.status).toBe(200);
    const [result] = (run.json as { results: { outcome: string; actionId: string }[] }).results;
    expect(result).toMatchObject({ outcome: "done" });
    expect((await call("GET", "/api/config-changes")).json).toEqual([]);
    const view = (await call("GET", "/api/projects/ai/autopilot")).json as {
      lastDay: number;
      actions: { askedBy?: string }[];
    };
    expect(view.lastDay).toBe(0);
    expect(view.actions[0]?.askedBy).toBe("user:uid-1");
    const undone = await call(
      "POST",
      `/api/projects/ai/autopilot/actions/${result!.actionId}/undo`,
    );
    expect(undone.status).toBe(200);
    expect((await call("GET", "/api/config-changes")).json).toMatchObject([
      { id, status: "pending" },
    ]);
  });

  // AI-1222: Take recommended actions on the Answer and approve section takes its proposals too.
  it("GivenAProposal_WhenAndyRunsTheDecideSection_ThenItRunsThroughItsGroupWithUndo", async () => {
    const { call, findings } = await setup();
    const generic = (n: number) => ReviewFinding.parse({ ...finding(n), kind: "edge-case" });
    findings.add(generic(1), generic(2), generic(3));
    const sweep = (await call("POST", "/api/projects/ai/config-proposals/sweep"))
      .json as ConfigProposalSweep;
    const id = sweep.created[0]!;

    const preview = await call("POST", "/api/needs-you/do-all/preview", {
      section: "decide",
      projectId: "ai",
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      cluster: null,
      section: "decide",
      label: "Take recommended actions",
      rows: [{ subject: { id }, act: true, cluster: "config_proposals" }],
    });

    const run = await call("POST", "/api/needs-you/do-all/run", {
      section: "decide",
      projectId: "ai",
      ids: [id],
      clusters: { [id]: "config_proposals" },
    });
    expect(run.status).toBe(200);
    expect(run.json).toMatchObject({
      section: "decide",
      results: [{ outcome: "done", subject: { id } }],
    });
    expect((await call("GET", "/api/config-changes")).json).toEqual([]);
  });

  // AI-1223: the whole inbox lists the same proposal under its section and runs it the same way.
  it("GivenAProposal_WhenAndyRunsTheWholeInbox_ThenItRunsWithItsSection", async () => {
    const { call, findings } = await setup();
    const generic = (n: number) => ReviewFinding.parse({ ...finding(n), kind: "edge-case" });
    findings.add(generic(1), generic(2), generic(3));
    const sweep = (await call("POST", "/api/projects/ai/config-proposals/sweep"))
      .json as ConfigProposalSweep;
    const id = sweep.created[0]!;

    const preview = await call("POST", "/api/needs-you/do-all/preview", { inbox: true });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      cluster: null,
      inbox: true,
      rows: [{ subject: { id }, act: true, cluster: "config_proposals", section: "decide" }],
    });

    const run = await call("POST", "/api/needs-you/do-all/run", {
      inbox: true,
      ids: [id],
      clusters: { [id]: "config_proposals" },
    });
    expect(run.status).toBe(200);
    expect(run.json).toMatchObject({
      inbox: true,
      results: [{ outcome: "done", subject: { id } }],
    });
    expect((await call("GET", "/api/config-changes")).json).toEqual([]);
  });

  it("GivenNeitherOrBothScopes_WhenDoAllIsCalled_Then422", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/needs-you/do-all/preview", {})).status).toBe(422);
    expect(
      (
        await call("POST", "/api/needs-you/do-all/preview", {
          cluster: "to_done",
          section: "act",
        })
      ).status,
    ).toBe(422);
    expect(
      (await call("POST", "/api/needs-you/do-all/preview", { section: "act", inbox: true })).status,
    ).toBe(422);
  });

  it("GivenABadGroupOrNoIds_WhenDoAllIsCalled_Then400", async () => {
    const { call } = await setup();
    expect(
      (await call("POST", "/api/needs-you/do-all/preview", { cluster: "merge_failed" })).status,
    ).toBe(400);
    expect(
      (await call("POST", "/api/needs-you/do-all/run", { cluster: "not_ready", ids: [] })).status,
    ).toBe(400);
  });
});
