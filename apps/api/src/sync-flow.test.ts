import { InMemoryWatchdogQueue } from "@andy/contracts";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY } from "@andy/domain";
import { CLAUDE_EXECUTOR_REF } from "@andy/github";
import { sign } from "@octokit/webhooks-methods";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { TOKEN_PATH, type ActionsClaims } from "./github/token";
import { WEBHOOK_PATH } from "./github/webhooks";

/**
 * AI-72: Sync runs, end to end in-process (ADR-0083): the real API, domain, dispatchers, gate and
 * webhooks, with only GitHub faked. Two agent PRs are open; main moves (a signed `push`
 * delivery); the stale PR gets one sync run, the current one none; the run fetches its context,
 * claims its push token and reports; the gate never merges a head a sync is about to replace.
 */

const verify = async (jwt: string) => JSON.parse(jwt) as ActionsClaims;
const sha = (c: string) => c.repeat(40);

const buildOutput = {
  summary: "Adds the thing.",
  plan: {
    files: ["apps/web/src/a.ts"],
    steps: ["Write it"],
    tests: ["GivenX_WhenY_ThenZ"],
    riskiestStep: "none",
    rejectedAlternatives: [],
  },
  deviations: [],
  verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
  failingTestFiles: [],
};

const syncOutput = (outcome: "synced" | "conflict_unresolved") => ({
  outcome,
  summary: outcome === "synced" ? "Resolved a.ts." : "Both sides reorder the gate.",
  conflictFiles: ["apps/web/src/a.ts"],
  reason: outcome === "synced" ? "" : "The PR and main reorder the gate's vetoes differently.",
  verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
});

const REQUIRED = ["ci", "adversarial-review", "security-review"];
const passed = REQUIRED.map((name) => ({
  name,
  status: "completed" as const,
  conclusion: "success" as const,
  sourceId: "15368",
}));

interface RunBody {
  id: string;
  step: string;
  status: string;
  gateReasons: string[];
  wouldAutoMerge: boolean | null;
  syncRun: { number: number; outcome: string | null; pushedSha: string | null } | null;
  prSync: { pendingSince: string | null; waiting: string | null; stoppedHeadSha: string | null };
}

describe("sync run flow", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function world(autoMerge = "none", extra: Parameters<typeof githubApp>[1] = {}) {
    const t = githubApp({ verifyActionsToken: verify }, extra);
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
    const send = (path: string, method: string, body: unknown) =>
      t.call(path, { method, body: JSON.stringify(body) });
    const project = await json<{ id: string }>(
      send("/api/projects", "POST", { name: "AI", key: "AI", repos: [REPO] }),
    );
    const projectPath = `/api/projects/${project.id}`;
    await send(projectPath, "PATCH", { autoRefine: false, buildEnabled: true, runsAtOnce: 4 });
    await send(projectPath, "PATCH", { autoMerge });
    // AI-741: the first fill also starts on a push to main; recorded here, so only syncs run.
    await t.tracker.updateProject(project.id, {
      firstFill: { runId: null, at: "2026-11-03T00:00:00Z" },
    });
    t.host.requiredChecks = REQUIRED.map((name) => ({ name, sourceId: "15368" }));
    let delivery = 0;

    const asExecutor = (path: string, init: RequestInit = {}) => {
      const claims: ActionsClaims = {
        repository: REPO,
        workflow_ref: `${REPO}/.github/workflows/agent-run.yml@refs/heads/main`,
        job_workflow_ref: CLAUDE_EXECUTOR_REF,
        run_id: [...t.host.workflowRuns.keys()].at(-1)!,
      };
      return t.call(path, init, JSON.stringify(claims));
    };
    const deliver = async (event: string, body: object) => {
      const payload = JSON.stringify(body);
      return t.app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": `d-${++delivery}`,
          "x-hub-signature-256": await sign(createdApp.webhookSecret, payload),
        },
        body: payload,
      });
    };
    const pushMain = (after: string) =>
      deliver("push", {
        ref: "refs/heads/main",
        after,
        repository: { full_name: REPO, default_branch: "main" },
      });

    /** A size-M ticket built to open PR #`n` with head `head` and green checks. */
    async function agentPr(n: number, head: string) {
      const ticket = await json<{ id: string; key: string }>(
        send(`${projectPath}/tickets`, "POST", {
          type: "feature",
          title: `Thing ${n}`,
          body: "Andy can't do it yet.",
          acceptanceCriteria: ["WHEN Andy asks THE SYSTEM SHALL do it"],
          size: "M",
          sizeReason: "one screen",
        }),
      );
      const ticketPath = `${projectPath}/tickets/${ticket.id}`;
      await send(`${ticketPath}/stage`, "POST", { to: "ready" });
      const run = await json<RunBody>(send(`${ticketPath}/runs`, "POST", { step: "build" }));
      const context = await json<{ branch: string }>(asExecutor(`/runs/${run.id}/context`));
      const url = `https://github.com/${REPO}/pull/${n}`;
      await asExecutor(`/runs/${run.id}/report`, {
        method: "POST",
        body: JSON.stringify({
          status: "succeeded",
          summary: "done",
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          output: buildOutput,
          branch: context.branch,
          pullRequest: url,
        }),
      });
      t.host.pullRequests.set(n, {
        pullRequest: {
          number: n,
          state: "open",
          draft: false,
          title: `${ticket.key}: Thing ${n}`,
          bodyFirstLine: `https://ai.andybernhagen.com/p/ai/t/${ticket.key}`,
          fromFork: false,
          intoDefaultBranch: true,
          headRef: context.branch,
          headSha: head,
          baseRef: "main",
          url,
        },
        files: { items: [{ path: "apps/web/src/a.ts", previousPath: null }], complete: true },
        checks: { items: passed, complete: true },
        commits: { items: [], complete: true },
      });
      const prHook = (action: string) => {
        const pr = t.host.pullRequests.get(n)!.pullRequest;
        return deliver("pull_request", {
          action,
          repository: { full_name: REPO, default_branch: "main" },
          pull_request: {
            number: n,
            state: "open",
            merged: false,
            draft: false,
            title: pr.title,
            head: { ref: pr.headRef, sha: pr.headSha, repo: { full_name: REPO } },
            base: { ref: "main" },
            html_url: url,
            body: `${pr.bodyFirstLine}\n\n## Summary`,
          },
        });
      };
      const runs = () => json<RunBody[]>(t.call(`${ticketPath}/runs`));
      const syncs = async () => (await runs()).filter((r) => r.step === "sync");
      const build = async () => (await runs()).find((r) => r.step === "build")!;
      const read = () =>
        json<{ needsAttention: boolean; statusLine?: unknown }>(t.call(ticketPath));
      return { ticket, ticketPath, url, branch: context.branch, prHook, syncs, build, read };
    }

    const reportSync = async (runId: string, body: object) => {
      await asExecutor(`/runs/${runId}/context`);
      return json<{ result: string }>(
        asExecutor(`/runs/${runId}/report`, {
          method: "POST",
          body: JSON.stringify({
            status: "succeeded",
            summary: null,
            tokensIn: 1,
            tokensOut: 1,
            costUsd: 0,
            ...body,
          }),
        }),
      );
    };
    return { t, json, send, projectPath, asExecutor, pushMain, agentPr, reportSync };
  }

  it("GivenTwoAgentPrs_WhenMainMoves_ThenOnlyTheStaleOneSyncsAndASecondPushCoalesces", async () => {
    const w = await world();
    const stale = await w.agentPr(40, sha("a"));
    const current = await w.agentPr(41, sha("b"));
    await stale.prHook("opened");
    await current.prHook("opened");
    w.t.host.conflictsWithDefault.add(sha("a"));

    expect((await w.pushMain(sha("1"))).status).toBe(200);
    const [run, ...more] = await stale.syncs();
    expect(more).toEqual([]);
    expect(run).toMatchObject({ step: "sync", status: "queued", syncRun: { number: 40 } });
    expect(await current.syncs()).toEqual([]);

    // A second push while it is queued starts nothing new for that PR.
    expect((await w.pushMain(sha("2"))).status).toBe(200);
    expect(await stale.syncs()).toHaveLength(1);

    // The executor: its context names the PR branch and head; one push token, as for a build.
    const context = await w.json<{ step: string; branch: string; sync: object }>(
      w.asExecutor(`/runs/${run!.id}/context`),
    );
    expect(context).toMatchObject({
      step: "sync",
      branch: stale.branch,
      sync: { pullRequest: 40, headSha: sha("a") },
    });
    const grant = { method: "POST", body: JSON.stringify({ runId: run!.id }) };
    expect((await w.asExecutor(TOKEN_PATH, grant)).status).toBe(200);
    expect((await w.asExecutor(TOKEN_PATH, grant)).status).toBe(403);

    // Synced: the merge is pushed; the gate then decides on the new head as usual.
    w.t.host.pullRequests.get(40)!.pullRequest.headSha = sha("c");
    const reported = await w.reportSync(run!.id, {
      output: syncOutput("synced"),
      branch: stale.branch,
      headSha: sha("c"),
    });
    expect(reported).toEqual({ result: "recorded" });
    expect((await stale.syncs())[0]).toMatchObject({
      status: "succeeded",
      syncRun: { outcome: "synced", pushedSha: sha("c") },
    });
    await stale.prHook("synchronize");
    expect(await stale.build()).toMatchObject({ wouldAutoMerge: true, gateReasons: [] });
    expect((await stale.read()).needsAttention).toBe(false);
  });

  it("GivenAnUnresolvableConflict_WhenReported_ThenNeedsYouAndNoSyncUntilTheHeadChanges", async () => {
    const w = await world();
    const pr = await w.agentPr(40, sha("a"));
    w.t.host.conflictsWithDefault.add(sha("a"));
    await w.pushMain(sha("1"));
    const [run] = await pr.syncs();
    await w.reportSync(run!.id, { output: syncOutput("conflict_unresolved") });

    expect((await pr.read()).needsAttention).toBe(true);
    expect((await pr.build()).prSync).toMatchObject({ stoppedHeadSha: sha("a") });

    await w.pushMain(sha("2"));
    expect(await pr.syncs()).toHaveLength(1);

    // Andy merges main by hand into a head that is still behind a newer main: syncing resumes.
    w.t.host.pullRequests.get(40)!.pullRequest.headSha = sha("d");
    w.t.host.conflictsWithDefault.add(sha("d"));
    await w.pushMain(sha("3"));
    expect(await pr.syncs()).toHaveLength(2);
  });

  it("GivenAutoMergeAllAndGreenChecks_WhenASyncIsQueuedForThePr_ThenTheGateRefusesToMerge", async () => {
    const w = await world("all");
    const pr = await w.agentPr(50, sha("a"));
    w.t.host.conflictsWithDefault.add(sha("a"));
    // Builds are busy elsewhere: the sync is queued (global cap), not running.
    await w.send(w.projectPath, "PATCH", { paused: true });
    await w.pushMain(sha("1"));
    expect(await pr.syncs()).toEqual([]);
    expect((await pr.build()).prSync).toMatchObject({ waiting: "paused" });

    await pr.prHook("opened");
    expect(w.t.host.merges).toEqual([]);
    expect(await pr.build()).toMatchObject({
      wouldAutoMerge: false,
      gateReasons: ["sync_pending"],
    });

    // Unpaused, the sync starts; still no merge while it runs.
    await w.send(w.projectPath, "PATCH", { paused: false });
    const [run] = await pr.syncs();
    expect(run).toMatchObject({ status: "queued" });
    await pr.prHook("synchronize");
    expect(w.t.host.merges).toEqual([]);
  });

  it("GivenASyncQueued_WhenAndyTurnsBuildsOff_ThenTheVetoDropsAndTheReasonIsRecorded", async () => {
    const w = await world("all");
    const pr = await w.agentPr(50, sha("a"));
    w.t.host.conflictsWithDefault.add(sha("a"));
    await w.send(w.projectPath, "PATCH", { paused: true });
    await w.pushMain(sha("1"));
    expect((await pr.build()).prSync).toMatchObject({ waiting: "paused" });

    await w.send(w.projectPath, "PATCH", { buildEnabled: false });
    expect((await pr.build()).prSync).toMatchObject({ waiting: "builds_off", pendingSince: null });
    await pr.prHook("opened");
    expect((await pr.build()).gateReasons).not.toContain("sync_pending");
  });

  it("GivenADaysUpdatesUsed_WhenMainMovesAgain_ThenNoMoreStartsAndItWaitsUnflagged", async () => {
    const w = await world();
    const pr = await w.agentPr(40, sha("a"));
    for (let i = 0; i < MAX_SYNC_RUNS_PER_PR_PER_DAY; i++) {
      const head = i.toString(16).padStart(40, "0");
      w.t.host.pullRequests.get(40)!.pullRequest.headSha = head;
      w.t.host.conflictsWithDefault.add(head);
      await w.pushMain(`f${head.slice(1)}`);
      const queued = (await pr.syncs()).find((r) => r.status === "queued")!;
      await w.reportSync(queued.id, { alreadyCurrent: true });
    }
    w.t.host.pullRequests.get(40)!.pullRequest.headSha = sha("e");
    w.t.host.conflictsWithDefault.add(sha("e"));
    await w.pushMain(sha("4"));
    expect(await pr.syncs()).toHaveLength(MAX_SYNC_RUNS_PER_PR_PER_DAY);
    expect((await pr.build()).prSync).toMatchObject({ waiting: "daily_cap" });
    // AI-1460: the first day at the cap starts again on its own, so Andy isn't asked.
    expect((await pr.read()).needsAttention).toBe(false);
  });

  it("GivenTheHostFailsWhileQueueing_WhenMainMoves_ThenTheWebhookFailsAndARedeliveryQueuesTheSync", async () => {
    const w = await world();
    const pr = await w.agentPr(40, sha("a"));
    w.t.host.conflictsWithDefault.add(sha("a"));
    const real = w.t.host.getPullRequest.bind(w.t.host);
    w.t.host.getPullRequest = async () => {
      throw new Error("GitHub 502");
    };
    const body = {
      ref: "refs/heads/main",
      after: sha("1"),
      repository: { full_name: REPO, default_branch: "main" },
    };
    const payload = JSON.stringify(body);
    const deliver = async () =>
      w.t.app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": "redeliver-1",
          "x-hub-signature-256": await sign(createdApp.webhookSecret, payload),
        },
        body: payload,
      });
    expect((await deliver()).status).toBe(500);
    expect(await pr.syncs()).toEqual([]);

    // GitHub's redelivery (same delivery ID) is a duplicate record, but the tick runs again.
    w.t.host.getPullRequest = real;
    const again = await deliver();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ result: "duplicate" });
    expect(await pr.syncs()).toHaveLength(1);
  });

  it("GivenAPushToAnotherBranchOrATag_WhenDelivered_ThenNothingIsRecordedOrSynced", async () => {
    const w = await world();
    const pr = await w.agentPr(40, sha("a"));
    w.t.host.conflictsWithDefault.add(sha("a"));
    const other = await w.t.app.request(WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": "p-1",
        "x-hub-signature-256": await sign(
          createdApp.webhookSecret,
          JSON.stringify({
            ref: "refs/heads/agent/AI-1/x",
            after: sha("9"),
            repository: { full_name: REPO, default_branch: "main" },
          }),
        ),
      },
      body: JSON.stringify({
        ref: "refs/heads/agent/AI-1/x",
        after: sha("9"),
        repository: { full_name: REPO, default_branch: "main" },
      }),
    });
    expect(await other.json()).toEqual({ result: "ignored", reason: "branch" });
    expect(await pr.syncs()).toEqual([]);
  });

  describe("with a watchdog queue: batches of merges (AI-1578)", () => {
    const MINUTE = 60_000;
    const start = Date.parse("2027-01-01T12:00:00.000Z");

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: start });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function batchWorld(autoMerge?: string) {
      const queue = new InMemoryWatchdogQueue();
      const w = await world(autoMerge, {
        watchdog: {
          queue,
          publicUrl: "https://app.example.com",
          invokerEmail: "invoker@example.com",
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      });
      const batchEnds = (token: string | null = "invoker", id = "ai") =>
        w.t.call(`/projects/${id}/merge-batch`, { method: "POST" }, token);
      const listed = async () => {
        const body = await w.json<{
          waitingMerges: { merges: { prNumber: number; state: string }[] };
        }>(w.t.call("/api/needs-you"));
        return body.waitingMerges.merges.map((m) => [m.prNumber, m.state]);
      };
      return { ...w, queue, batchEnds, listed };
    }

    it("GivenAPrWaitingForAndy_WhenTwoMergesMakeItConflict_ThenItIsUpdatedOnceAndReadyOnlyWhenClean", async () => {
      const w = await batchWorld();
      const pr = await w.agentPr(40, sha("a"));
      // Only Andy merges a PR with a finding he accepted.
      w.t.host.pullRequests.get(40)!.pullRequest.labels = ["review-accepted"];
      await pr.prHook("opened");
      expect(await w.listed()).toEqual([[40, "ready"]]);

      w.t.host.conflictsWithDefault.add(sha("a"));
      await w.pushMain(sha("1"));
      expect(await w.listed()).toEqual([[40, "updating"]]);
      vi.setSystemTime(start + 3 * MINUTE);
      await w.pushMain(sha("2"));
      // The gate judges the conflict too: the PR stays listed.
      await pr.prHook("synchronize");
      expect(await w.listed()).toEqual([[40, "updating"]]);

      vi.setSystemTime(start + 5 * MINUTE);
      expect(await (await w.batchEnds()).json()).toEqual({ outcome: "waiting" });
      expect(await pr.syncs()).toEqual([]);
      vi.setSystemTime(start + 8 * MINUTE);
      expect(await (await w.batchEnds()).json()).toEqual({ outcome: "checked" });
      const [run, ...more] = await pr.syncs();
      expect(more).toEqual([]);

      // The update is pushed; its checks run on the new commit, then pass.
      const open = w.t.host.pullRequests.get(40)!;
      open.pullRequest.headSha = sha("c");
      open.checks = {
        items: passed.map((c) => ({ ...c, status: "in_progress" as const, conclusion: null })),
        complete: true,
      };
      await w.reportSync(run!.id, {
        output: syncOutput("synced"),
        branch: pr.branch,
        headSha: sha("c"),
      });
      await pr.prHook("synchronize");
      expect(await w.listed()).toEqual([[40, "updating"]]);
      open.checks = { items: passed, complete: true };
      await pr.prHook("synchronize");
      expect(await w.listed()).toEqual([[40, "ready"]]);
      expect(await pr.syncs()).toHaveLength(1);
    });

    it("GivenAQueuedPrThatConflicts_WhenTheMergeQueueAsksForItsUpdate_ThenItWaitsAndTheBatchKeepsItsEnd", async () => {
      const w = await batchWorld("all");
      const pr = await w.agentPr(50, sha("a"));
      w.t.host.pullRequests.get(50)!.pullRequest.labels = [];
      await w.pushMain(sha("1"));
      const checks = () => [...w.queue.queued.keys()].filter((k) => k.startsWith("merge-batch-"));
      const before = checks();
      expect(before).toHaveLength(1);

      vi.setSystemTime(start + 2 * MINUTE);
      w.t.host.conflictsWithDefault.add(sha("a"));
      await pr.prHook("opened");
      await pr.prHook("synchronize");

      // No merge happened, so the request neither starts an update nor moves the batch's end.
      expect(await pr.syncs()).toEqual([]);
      expect(checks()).toEqual(before);
      expect((await pr.build()).prSync).toMatchObject({ waiting: "merge_batch" });
      vi.setSystemTime(start + 5 * MINUTE);
      await w.batchEnds();
      expect(await pr.syncs()).toHaveLength(1);
    });

    it("GivenNoTokenOrABadProject_WhenTheCheckIsCalled_ThenNothingRuns", async () => {
      const w = await batchWorld();
      expect((await w.batchEnds(null)).status).toBe(401);
      expect((await w.batchEnds("someone-else")).status).toBe(401);
      expect((await w.batchEnds("invoker", "a.b")).status).toBe(404);
    });

    it("GivenTheTickFails_WhenTheCheckIsDelivered_ThenTheQueueHearsItAndTriesAgain", async () => {
      const w = await batchWorld();
      await w.agentPr(40, sha("a"));
      vi.spyOn(w.t.host, "getPullRequest").mockRejectedValue(new Error("GitHub down"));
      const res = await w.batchEnds();
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ outcome: "failed" });
    });
  });
});
