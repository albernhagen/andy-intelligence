import {
  InMemoryChangeRecordStore,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryOAuthGrantStore,
  InMemoryReviewFindingSource,
  ReviewFinding,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { parseAllowList, type TokenVerifier } from "../auth";
import { ClientMetadataResolver } from "./client-metadata";
import { hashToken, newToken } from "./tokens";
import { ownerOnlyAccess, type ProjectAccess } from "../project-access";

const PUBLIC_URL = "https://control-plane.example.run.app";
const RESOURCE = `${PUBLIC_URL}/mcp`;

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

async function setup(projectAccess: ProjectAccess = ownerOnlyAccess()) {
  const tracker = new InMemoryWorkTracker();
  const findings = new InMemoryReviewFindingSource();
  const grants = new InMemoryOAuthGrantStore();
  const runs = new InMemoryRunStore();
  const changeRecords = new InMemoryChangeRecordStore();
  const repo = "albernhagen/andy-intelligence";
  const host = new InMemoryCodeHost([
    { fullName: repo, defaultBranch: "main", private: false, url: `https://github.com/${repo}` },
  ]);
  host.files.set("AGENTS.md", "# Agent rules\n");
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
    projectAccess,
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    // AI-1118: these tests decide Inbox proposals, which the sweep made before AI-1118.
    configChanges: new InMemoryConfigChangeStore({ pendingInsteadOfImprove: true }),
    reviewFindings: findings,
    changeRecords,
    github: {
      publicUrl: PUBLIC_URL,
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
    },
  });
  const token = newToken();
  await grants.put(hashToken(token), {
    kind: "access",
    clientId: "https://claude.ai/oauth/mcp-client-metadata",
    email: "andy@example.com",
    uid: "andy",
    resource: RESOURCE,
    scope: "",
    redirectUri: null,
    codeChallenge: null,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) =>
        app.fetch(input instanceof Request ? input : new Request(input, init)),
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { isError: result.isError === true, text, data: result.structuredContent as any };
  };
  // Autopilot off (AI-717): these tests decide proposals by hand.
  await tracker.updateProject(
    (await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [repo] })).id,
    { autopilot: false },
  );
  return { call, findings, tracker, runs, host, changeRecords };
}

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

/** ADR-0097 (AI-100): the config tools use the same ConfigProposals rules as REST and the UI. */
describe("config change tools", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenRepeatedFindings_WhenSweptListedAndAccepted_ThenAcceptedWithTheAppsPrAndNotApplied", async () => {
    const ctx = await setup();
    ctx.findings.add(finding(1), finding(2), finding(3));

    const sweep = await ctx.call("sweep_config_proposals", { project: "ai" });
    const listed = await ctx.call("list_config_changes", { project: "AI" });
    const id = listed.data.changes[0].id;
    const accepted = await ctx.call("accept_config_change", { id });
    const again = await ctx.call("reject_config_change", { id });

    expect(sweep.data.created).toHaveLength(1);
    expect(listed.data.changes).toMatchObject([
      {
        status: "pending",
        entityId: "AGENTS.md",
        change: expect.stringMatching(
          /^Adds a rule to AGENTS\.md: .*Accepting opens a PR in albernhagen\/andy-intelligence with that text/,
        ) as unknown,
      },
    ]);
    expect(ctx.host.proposals).toHaveLength(1);
    const pr = ctx.host.proposals[0]!.opened;
    expect(accepted.data).toMatchObject({
      pullRequest: { number: pr.number, url: pr.url },
      changes: [{ status: "accepted", appliedAt: null, decidedBy: "user:andy" }],
    });
    expect(again.isError).toBe(true);
    expect((await ctx.call("list_config_changes")).data.changes).toEqual([]);
  });

  it("GivenACallerWhoCantReadItsProject_WhenAChangeIsReadById_ThenItReadsAsUnknown", async () => {
    let readable = true;
    const ctx = await setup({ canRead: () => Promise.resolve(readable) });
    ctx.findings.add(finding(1), finding(2), finding(3));
    const { data } = await ctx.call("sweep_config_proposals", { project: "ai" });
    const id = data.created[0] as string;
    const allowed = await ctx.call("list_config_changes", { id });

    readable = false;
    const refused = await ctx.call("list_config_changes", { id });
    const unknown = await ctx.call("list_config_changes", { id: "no-such-change" });

    expect(allowed.data.changes).toMatchObject([{ id }]);
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain("AGENTS.md");
    expect(refused.text).toBe(unknown.text.replace("no-such-change", id));
  });

  it("GivenACallerWhoCantReadTheSourceProject_WhenMeasuredIsListed_ThenItReadsAsUnknown", async () => {
    let readable = new Set(["ai", "web"]);
    const ctx = await setup({ canRead: (_actor, p) => Promise.resolve(readable.has(p)) });
    const window = {
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-11-15T00:00:00.000Z",
      count: 1,
      total: 5,
      complete: true,
    };
    await ctx.changeRecords.create({
      id: "fix-t1",
      projectId: "web",
      sourceProjectId: "ai",
      source: "platform_fix",
      configChangeId: null,
      ticketId: "t1",
      ticketKey: "AI-1",
      pullRequest: { repo: "albernhagen/andy-intelligence", number: 1 },
      signal: { kind: "failure_signature", signature: "sandbox-0123abcd" },
      mergedAt: window.to,
      before: window,
      after: null,
      dueAt: "2026-11-29T00:00:00.000Z",
      extended: false,
      verdict: null,
      decidedAt: null,
    });
    const args = { status: "measured", project: "ai" };
    const allowed = await ctx.call("list_config_changes", args);

    readable = new Set(["web"]);
    const refused = await ctx.call("list_config_changes", args);

    expect(allowed.data.records).toMatchObject([{ id: "fix-t1" }]);
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain("fix-t1");
  });

  it("GivenAPendingChange_WhenRejected_ThenRejected", async () => {
    const ctx = await setup();
    ctx.findings.add(finding(1), finding(2), finding(3));
    const { data } = await ctx.call("sweep_config_proposals", { project: "ai" });

    const rejected = await ctx.call("reject_config_change", { id: data.created[0] });

    expect(rejected.data).toMatchObject({
      pullRequest: null,
      changes: [{ status: "rejected", decidedBy: "user:andy" }],
    });
  });

  it("GivenThreeFailedAgentTasks_WhenSweptAndListed_ThenTheProposalIsMarkedAsFromAgentTasks", async () => {
    const ctx = await setup();
    for (let i = 0; i < 3; i++) {
      const ticket = await ctx.tracker.createTicket("ai", { title: `t${i}` }, "andy");
      const run = await ctx.runs.create({
        projectId: "ai",
        ticketId: ticket.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
      await ctx.runs.update(
        run.id,
        { status: "failed", endedAt: new Date().toISOString(), error: "timed out" },
        ["queued"],
      );
    }

    const sweep = await ctx.call("sweep_config_proposals", { project: "ai" });
    const listed = await ctx.call("list_config_changes", { project: "AI" });

    expect(sweep.data).toMatchObject({ tasksRead: 3, findingsRead: 0 });
    expect(sweep.data.created).toHaveLength(1);
    expect(listed.data.changes).toHaveLength(1);
    expect(listed.data.changes[0]).toMatchObject({ status: "pending", appliedAt: null });
    expect(listed.data.changes[0].diff).toMatchObject({
      source: "agent_tasks",
      kind: "build-timed-out",
    });
    expect(
      listed.data.changes[0].diff.tasks.map((t: { ticketKey: string }) => t.ticketKey),
    ).toEqual(expect.arrayContaining(["AI-1", "AI-2", "AI-3"]));
  });

  it("GivenAutopilotTurnedOnOverMcp_WhenASweepRuns_ThenItsActionIsListedAndUndone", async () => {
    const ctx = await setup();
    const set = await ctx.call("set_setting", { project: "ai", setting: "autopilot", value: true });
    const generic = (n: number) => ReviewFinding.parse({ ...finding(n), kind: "edge-case" });
    ctx.findings.add(generic(1), generic(2), generic(3));

    await ctx.call("sweep_config_proposals", { project: "ai" });
    const listed = await ctx.call("list_autopilot_actions", { project: "AI" });
    const id = listed.data.actions[0].id;
    const undone = await ctx.call("undo_autopilot_action", { project: "ai", id });
    const again = await ctx.call("undo_autopilot_action", { project: "ai", id });

    expect(set.data).toEqual({ project: "AI", autopilot: true });
    expect(listed.data).toMatchObject({
      enabled: true,
      lastDay: 1,
      actions: [{ kind: "reject_config_change", undoneAt: null }],
    });
    expect(undone.data).toMatchObject({ id, undoneBy: "user:andy" });
    expect(again.isError).toBe(true);
    expect((await ctx.call("list_config_changes", { project: "AI" })).data.changes).toMatchObject([
      { status: "pending" },
    ]);
    // AI-721: the proposal back in Needs-you says why it is Andy's, and the digest lists the
    // choice with where its Undo is.
    const needs = await ctx.call("list_needs_me");
    expect(needs.data.configProposals).toMatchObject([
      { whyYou: { reason: "undone", text: expect.stringContaining("You undid") as unknown } },
    ]);
    const digest = await ctx.call("digest", { project: "AI" });
    expect(digest.data.autopilot).toMatchObject([
      {
        what: "Rejected config proposal",
        undone: true,
        undoHref: "/p/ai/settings#automation",
      },
    ]);
    expect(digest.text).toContain("Autopilot (1)");
  });

  it("GivenAutopilotOff_WhenActOnGroupPreviewsThenRuns_ThenOnlyThePreviewedRowsRunAsAndys", async () => {
    const ctx = await setup();
    const generic = (n: number) => ReviewFinding.parse({ ...finding(n), kind: "edge-case" });
    ctx.findings.add(generic(1), generic(2), generic(3));
    await ctx.call("sweep_config_proposals", { project: "ai" });

    const preview = await ctx.call("act_on_group", { group: "config_proposals" });
    expect(preview.data).toMatchObject({ label: "Take recommendations", more: 0 });
    expect(preview.data.rows).toHaveLength(1);
    const id = preview.data.rows[0].subject.id;
    expect((await ctx.call("list_autopilot_actions", { project: "AI" })).data.actions).toEqual([]);

    const ran = await ctx.call("act_on_group", {
      group: "config_proposals",
      project: "ai",
      ids: [id],
    });
    expect(ran.data.results).toMatchObject([{ outcome: "done", subject: { id } }]);
    const listed = await ctx.call("list_autopilot_actions", { project: "AI" });
    expect(listed.data).toMatchObject({
      enabled: false,
      lastDay: 0,
      actions: [{ kind: "reject_config_change", askedBy: "user:andy" }],
    });
    expect((await ctx.call("act_on_group", { group: "merge_failed" })).isError).toBe(true);
  });

  // AI-979: Merge all is the web app's; MCP sessions use Andy's sign-in, so they only preview.
  it("GivenTheMergeGroup_WhenActOnGroupIsCalledOverMcp_ThenItListsAndPointsToTheWebAppAndMergesNothing", async () => {
    const ctx = await setup();
    const preview = await ctx.call("act_on_group", { group: "merge" });
    expect(preview.isError).toBeFalsy();
    expect(preview.data).toMatchObject({
      cluster: "merge",
      label: "Merge all",
      rows: [],
      webApp: expect.stringContaining("web app only") as unknown,
    });
    const run = await ctx.call("act_on_group", { group: "merge", ids: ["AI-1"] });
    expect(run.isError).toBe(true);
    expect(run.text).toContain("web app only");
  });

  // AI-1222: a section run over MCP previews merges but merges none.
  it("GivenTheMergeSection_WhenRunOverMcp_ThenItMergesNothing", async () => {
    const ctx = await setup();
    const preview = await ctx.call("act_on_group", { section: "merge" });
    expect(preview.isError).toBeFalsy();
    expect(preview.data).toMatchObject({ cluster: null, section: "merge", rows: [] });
    const run = await ctx.call("act_on_group", {
      section: "merge",
      ids: ["AI-1"],
      clusters: { "AI-1": "merge" },
    });
    expect(run.data.results).toMatchObject([
      { outcome: "skipped", text: expect.stringContaining("web app only") as unknown },
    ]);
    expect((await ctx.call("act_on_group", {})).isError).toBe(true);
  });

  // AI-1223: the whole inbox over MCP previews merges but merges none.
  it("GivenTheWholeInbox_WhenRunOverMcp_ThenItMergesNothing", async () => {
    const ctx = await setup();
    const preview = await ctx.call("act_on_group", { inbox: true });
    expect(preview.isError).toBeFalsy();
    expect(preview.data).toMatchObject({ cluster: null, inbox: true });
    const run = await ctx.call("act_on_group", {
      inbox: true,
      ids: ["AI-1"],
      clusters: { "AI-1": "merge" },
    });
    expect(run.data.results).toMatchObject([
      { outcome: "skipped", text: expect.stringContaining("web app only") as unknown },
    ]);
    expect((await ctx.call("act_on_group", { inbox: true, section: "act" })).isError).toBe(true);
  });

  it("GivenAutopilotOff_WhenNeedsYouIsListed_ThenNoItemCarriesAWhyYou", async () => {
    const ctx = await setup();
    ctx.findings.add(finding(1), finding(2), finding(3));
    await ctx.call("sweep_config_proposals", { project: "ai" });

    const needs = await ctx.call("list_needs_me");

    expect(needs.data.configProposals).toHaveLength(1);
    expect(needs.data.configProposals[0]).not.toHaveProperty("whyYou");
  });
});
