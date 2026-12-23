import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  MAX_FIX_RUNS_PER_PR,
  type HeadCheck,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFixRuns } from "./ci-fix-runs";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-881: a failed preview check on an agent PR's head queues a fix under the shared cap.

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const check = (
  name: string,
  conclusion: HeadCheck["conclusion"],
  id: number | null = null,
  status: HeadCheck["status"] = "completed",
): HeadCheck => ({ name, status, conclusion, sourceId: "15368", id });

const fixOutput = (outcome: "fixed" | "not_fixed" | "answered") => ({
  outcome,
  summary: outcome === "fixed" ? "Fixed the type error in a.ts." : "The test needs a secret.",
  reason: outcome === "fixed" ? "" : "The failing test needs a credential the sandbox lacks.",
  verification: [{ command: "pnpm test", passed: outcome === "fixed", output: "ok" }],
});

describe("CiFixRuns preview-check failures", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let quota: InMemoryQuotaStore;
  let fixer: CiFixRuns;
  let projectId: string;
  const clock = () => now;

  /** A ticket whose build run opened PR #`n` on `agent/<KEY>/<run>`, head `head`. */
  async function agentPr(n: number, head: string) {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: `Ticket ${n}`,
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size: "S",
        sizeReason: "small",
      },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    const run = await runs.start(projectId, ticket.id, "build");
    await runs.context(run.id, run.executor!);
    const url = `${REPO.url}/pull/${n}`;
    const branch = `agent/${ticket.key}/${run.id}`;
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch,
      pullRequest: url,
    });
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft: false,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: head,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, build: (await store.get(run.id))! };
  }

  /** Sets PR #`n`'s head and the checks on it. */
  function head(n: number, headSha: string, checks: HeadCheck[]) {
    const pr = host.pullRequests.get(n)!;
    pr.pullRequest.headSha = headSha;
    pr.checks = { items: checks, complete: true };
  }

  const fixRunsOf = async (ticketId: string) =>
    (await store.listForTicket(projectId, ticketId))
      .filter((r) => r.step === "fix")
      .sort((a, b) => a.fixRun!.headSha.localeCompare(b.fixRun!.headSha));

  const completed = async (n: number, headSha: string) =>
    fixer.checkCompleted((await tracker.getProject(projectId))!, {
      headSha,
      pullRequestNumbers: [n],
    });

  async function reportFix(run: Run, result: Partial<RunResult>) {
    await runs.context(run.id, run.executor!);
    return runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
  }

  const comments = async (ticketId: string) =>
    (await tracker.listEvents(projectId, ticketId))
      .filter((e) => e.kind === "comment")
      .map((e) => e.body ?? "");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-01T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.requiredChecks = [
      { name: "ci", sourceId: null },
      { name: "e2e", sourceId: null },
      { name: "security-review", sourceId: null },
    ];
    quota = new InMemoryQuotaStore();
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, quota);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  /** AI-881: a finished preview check on PR #`pr`'s head `gitSha`, failing `criterion`. */
  async function previewFailed(ticketId: string, pr: number, gitSha: string, criterion: string) {
    const url = `https://pr-${pr}---web-preview-abc123-uc.a.run.app`;
    const run = await store.create({
      projectId,
      ticketId,
      step: "preview-check",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      previewCheck: { url, service: "web", pr, gitSha },
    });
    await store.update(
      run.id,
      {
        status: "succeeded",
        endedAt: now.toISOString(),
        previewVerdict: {
          summary: "The page shows an error.",
          verdict: "fail",
          tickets: [
            {
              key: "AI-1",
              verdict: "fail",
              criteria: [
                {
                  criterion,
                  result: "fail",
                  reason: "",
                  evidence: [{ kind: "request", detail: "GET / returned 500" }],
                  screenshots: [],
                },
              ],
            },
          ],
        },
      },
      ["queued"],
    );
  }

  it("GivenAFailedPreviewCheckOnTheHeadAndGreenCi_WhenChecked_ThenAFixStartsWithTheFailedCriteria", async () => {
    const pr = await agentPr(40, sha("a"));
    head(40, sha("a"), [check("ci", "success", 1), check("e2e", "success", 2)]);
    await completed(40, sha("a"));
    expect(await fixRunsOf(pr.ticket.id)).toEqual([]);

    await previewFailed(pr.ticket.id, 40, sha("a"), "WHEN Andy looks THE SYSTEM SHALL show it");
    await completed(40, sha("a"));
    const all = await fixRunsOf(pr.ticket.id);
    expect(all).toHaveLength(1);
    expect(all[0]!.fixRun).toMatchObject({ headSha: sha("a"), checks: ["preview-check"] });
    const context = await runs.context(all[0]!.id, all[0]!.executor!);
    expect(context.prompt).toContain("The preview check found acceptance criteria failing");
    expect(context.prompt).toContain("GET / returned 500");
    expect(context.prompt).not.toContain("Required CI checks failed");
  });

  it("GivenAFailedPreviewCheckAfterTwoFixes_WhenChecked_ThenTheSharedCapFlagsNeedsYouWithTheCriteria", async () => {
    const pr = await agentPr(40, sha("a"));
    const green = (id: number) => [check("ci", "success", id), check("e2e", "success")];
    head(40, sha("a"), [check("ci", "failure", 1), check("e2e", "success")]);
    await completed(40, sha("a"));
    const [first] = await fixRunsOf(pr.ticket.id);
    await reportFix(first!, {
      output: fixOutput("fixed"),
      branch: pr.build.branch,
      headSha: sha("b"),
    });

    // The CI fix and the preview fix share one count of MAX_FIX_RUNS_PER_PR.
    now = new Date(now.getTime() + 60_000);
    head(40, sha("b"), green(2));
    await previewFailed(pr.ticket.id, 40, sha("b"), "Criterion B");
    await completed(40, sha("b"));
    const [, second] = await fixRunsOf(pr.ticket.id);
    expect(second!.fixRun).toMatchObject({ headSha: sha("b"), checks: ["preview-check"] });
    await reportFix(second!, {
      output: fixOutput("fixed"),
      branch: pr.build.branch,
      headSha: sha("c"),
    });

    now = new Date(now.getTime() + 60_000);
    head(40, sha("c"), green(3));
    await previewFailed(pr.ticket.id, 40, sha("c"), "Criterion C");
    await completed(40, sha("c"));
    expect(await fixRunsOf(pr.ticket.id)).toHaveLength(MAX_FIX_RUNS_PER_PR);
    const flags = (await comments(pr.ticket.id)).filter((c) => c.includes("still fail"));
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatch(/after 2 fix tasks \(preview-check\)/);
    expect(flags[0]).toContain("Failed preview criteria: Criterion C.");
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(true);
  });
});
