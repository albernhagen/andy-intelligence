import {
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryCodeEventLog,
  InMemoryMergeQueueStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type HeadCheck,
} from "@andy/contracts";
import { sign } from "@octokit/webhooks-methods";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { ownerOnlyAccess } from "../project-access";
import { WEBHOOK_PATH } from "./webhooks";

/** AI-1566: signed deliveries about main's checks run its re-run round with no PR queued. */

const SECRET = "test-webhook-secret";
const REPO = "albernhagen/andy-intelligence";
const repository = { full_name: REPO, default_branch: "main" };
const TIP = "d".repeat(40);
const NEXT = "e".repeat(40);
const PR_HEAD = "a".repeat(40);

describe("a check finishes on main", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let queues: InMemoryMergeQueueStore;
  let app: ReturnType<typeof createApp>;
  let n: number;

  const check = (conclusion: HeadCheck["conclusion"], id: number): HeadCheck => ({
    name: "check",
    status: conclusion ? "completed" : "in_progress",
    conclusion,
    sourceId: null,
    id,
  });
  const onMain = (sha: string, ...items: HeadCheck[]) =>
    host.commitChecks.set(sha, { items, complete: true });
  const tip = (sha: string) => void host.branches.set(`${REPO}#main`, sha);
  const round = async () => (await queues.get(REPO)).mainRerun;
  const titles = async () => (await tracker.listTickets("ai")).map((t) => t.title);

  async function deliver(event: string, payload: unknown) {
    const body = JSON.stringify(payload);
    const res = await app.request(WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": `72d3162e-cc78-11e3-81ab-${String(++n).padStart(12, "0")}`,
        "x-hub-signature-256": await sign(SECRET, body),
      },
      body,
    });
    expect(res.status).toBe(200);
  }
  const finished = (
    conclusion: string,
    id: number,
    { sha = TIP, name = "check", branch = "main" } = {},
  ) =>
    deliver("check_run", {
      action: "completed",
      repository,
      check_run: {
        id,
        html_url: `https://github.com/${REPO}/runs/${id}`,
        name,
        status: "completed",
        conclusion,
        head_sha: sha,
        pull_requests: [],
        check_suite: { head_branch: branch },
      },
    });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    n = 0;
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    await tracker.updateProject("ai", { buildEnabled: true });
    runs = new InMemoryRunStore();
    queues = new InMemoryMergeQueueStore();
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.requiredChecks = [{ name: "check", sourceId: null }];
    tip(TIP);
    onMain(TIP, check("failure", 1));
    const connections = new InMemoryCodeHostConnectionStore();
    await connections.save({
      appId: "1",
      slug: "andy-intelligence",
      clientId: "Iv1",
      owner: "albernhagen",
      privateKey: "PEM",
      webhookSecret: SECRET,
      connectedAt: "2026-11-03T00:00:00.000Z",
    });
    app = createApp({
      projectAccess: ownerOnlyAccess(),
      verifier: { verify: () => Promise.reject(new Error("unused")) },
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs,
      mergeQueues: queues,
      github: {
        publicUrl: "https://cp.example",
        connections,
        codeHostFor: () => host,
        events: new InMemoryCodeEventLog(),
      },
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("GivenNoPrQueued_WhenARequiredCheckFailsTwice_ThenOneFixMainTicketIsBuilt", async () => {
    await finished("failure", 1);
    expect(host.reruns).toEqual([1]);
    expect(await titles()).toEqual([]);

    onMain(TIP, check("failure", 2));
    await finished("failure", 2);
    await finished("failure", 2);
    expect(await titles()).toEqual(["Fix main: check is red"]);
    const [fix] = await tracker.listTickets("ai");
    const builds = await runs.listForTicket("ai", fix!.id, "build");
    expect(builds).toHaveLength(1);
    expect(host.reruns).toEqual([1]);
  });

  it("GivenTheReRunPasses_WhenItsEventComes_ThenTheFlakyTicketAloneIsFiledEvenIfMainMovedOn", async () => {
    await finished("failure", 1);
    onMain(TIP, check("success", 2));
    tip(NEXT);
    await finished("success", 2);
    expect(await titles()).toEqual(["Make the check check deterministic"]);
    expect(await round()).toMatchObject({ sha: TIP, outcome: "passed" });
  });

  it("GivenGitHubRefusedTheReRunWhileTheWorkflowRan_WhenTheWorkflowEndsRed_ThenItIsReRun", async () => {
    host.refuseRerun.add(1);
    await finished("failure", 1);
    expect(await round()).toBeNull();
    host.refuseRerun.clear();
    await deliver("workflow_run", {
      action: "completed",
      repository,
      workflow_run: {
        id: 8,
        event: "push",
        html_url: `https://github.com/${REPO}/actions/runs/8`,
        name: "CI",
        status: "completed",
        conclusion: "failure",
        head_branch: "main",
        head_sha: TIP,
      },
    });
    expect(host.reruns).toEqual([1]);
  });

  it.each([
    ["an optional check", { name: "coverage" }],
    ["a check on another branch", { branch: "claude/x" }],
    ["a check on an older commit", { sha: NEXT }],
  ])("Given_%s_WhenItFails_ThenNoRoundStarts", async (_, over) => {
    await finished("failure", 1, over);
    expect(host.reruns).toEqual([]);
    expect(await round()).toBeNull();
  });

  it("GivenAnAgentPrThatWaitsForMain_WhenMainsFixPasses_ThenMainIsMergedIntoItAndNoFixStarts", async () => {
    const t = await tracker.createTicket("ai", { title: "Story", type: "chore" }, "andy");
    const stage = { to: "ready_for_review" as const, forced: true, reason: null };
    await tracker.updateTicket("ai", t.id, { stage }, "andy");
    const build = await runs.create({
      projectId: "ai",
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
    });
    const branch = `agent/${t.key}/${build.id}`;
    const url = `https://github.com/${REPO}/pull/31`;
    await runs.update(build.id, { status: "succeeded", branch, links: { pullRequest: url } }, [
      "queued",
    ]);
    host.pullRequests.set(31, {
      pullRequest: {
        number: 31,
        state: "open",
        draft: false,
        title: "Story",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: PR_HEAD,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [check("failure", 9)], complete: true },
      commits: { items: [], complete: true },
    });
    host.behindDefault.add(PR_HEAD);
    await deliver("check_run", {
      action: "completed",
      repository,
      check_run: {
        id: 9,
        html_url: `https://github.com/${REPO}/runs/9`,
        name: "check",
        status: "completed",
        conclusion: "failure",
        head_sha: PR_HEAD,
        pull_requests: [{ number: 31 }],
        check_suite: { head_branch: branch },
      },
    });
    expect((await runs.get(build.id))?.prFix).toMatchObject({ waiting: "main_red" });

    tip(NEXT);
    onMain(NEXT, check("success", 12));
    await finished("success", 12, { sha: NEXT });
    expect(host.branchUpdates).toEqual([{ fullName: REPO, number: 31, sha: PR_HEAD }]);
    expect((await runs.get(build.id))?.prFix).toMatchObject({ waiting: null });
    expect(await runs.listForTicket("ai", t.id, "fix")).toEqual([]);
  });
});
