import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryReviewDispatchLedger,
  InMemoryRunStore,
  InMemoryWorkTracker,
  MAX_REVIEW_FIX_RUNS_PER_PR,
  type HeadCheck,
  type NewTicket,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFixRuns } from "./ci-fix-runs";
import { DEFERRAL_WAIT_MS } from "./review-deferral-filer";
import { DEFERRED_FINDING_PREFIX } from "./review-deferrals";
import { ReviewDispatches } from "./review-dispatch";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-982 (ADR-0481): leftover should-fix findings after the review fix tasks become tickets.

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const check = (name: string, conclusion: HeadCheck["conclusion"], id: number | null = null) =>
  ({ name, status: "completed", conclusion, sourceId: "15368", id }) as HeadCheck;
const green = [
  check("ci", "success"),
  check("e2e", "success"),
  check("security-review", "success"),
];

const verdict = (headSha: string, severities: readonly string[]) =>
  [
    "<!-- adversarial-review -->",
    `<!-- reviewed-sha: ${headSha} -->`,
    "### ❌ Adversarial review: 1 blocker or should-fix — fix or ask Andy for `review-accepted`",
    "",
    "| Severity | Finding | Where | Failing scenario | Fix |",
    "|---|---|---|---|---|",
    ...severities.map((s, i) => `| ${s} | Finding ${i} | \`a.ts:${i}\` | it breaks | test it |`),
  ].join("\n");
const security = (severity = "low") =>
  [
    "<!-- security-review -->",
    "### ✅ Security review: no high/critical findings",
    "",
    "| Severity | Finding | Where | Why | Fix |",
    "|---|---|---|---|---|",
    `| ${severity} | Log noise | \`a.ts:1\` | why | trim |`,
  ].join("\n");

describe("CiFixRuns review deferral", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let fixer: CiFixRuns;
  let projectId: string;
  let created: NewTicket[];
  const clock = () => now;

  async function agentPr(n: number, headSha: string, body = "Andy can't see it.") {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: `Ticket ${n}`,
        body,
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
        headSha,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, build: (await store.get(run.id))! };
  }

  function head(n: number, headSha: string, checks: HeadCheck[]) {
    const pr = host.pullRequests.get(n)!;
    pr.pullRequest.headSha = headSha;
    pr.checks = { items: checks, complete: true };
  }
  const reviews = (n: number, adversarial: string, sec: string | null = security()) =>
    host.prComments.set(n, [
      { author: "github-actions[bot]", body: adversarial },
      ...(sec ? [{ author: "github-actions[bot]", body: sec }] : []),
    ]);
  const completed = async (n: number, headSha: string) =>
    fixer.checkCompleted((await tracker.getProject(projectId))!, {
      headSha,
      pullRequestNumbers: [n],
    });
  const fixRunsOf = async (ticketId: string) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === "fix");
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
  const fixed = (branch: string, next: string) => ({
    output: {
      outcome: "fixed" as const,
      summary: "Fixed it.",
      reason: "",
      verification: [{ command: "pnpm test", passed: true, output: "ok" }],
      replies: [],
    },
    branch,
    headSha: next,
  });

  /** Spends the PR's review fix tasks (a → b → c) and leaves `severities` open on head c. */
  async function spent(
    severities: readonly string[],
    sec: string | null = security(),
    body?: string,
  ) {
    const pr = await agentPr(40, sha("a"), body);
    for (const [at, next] of [
      ["a", "b"],
      ["b", "c"],
    ] as const) {
      head(40, sha(at), [...green, check("adversarial-review", "failure", 9)]);
      reviews(40, verdict(sha(at), ["should-fix"]));
      await completed(40, sha(at));
      const run = (await fixRunsOf(pr.ticket.id)).find((r) => r.fixRun!.headSha === sha(at))!;
      await reportFix(run, fixed(pr.build.branch!, sha(next)));
    }
    head(40, sha("c"), [...green, check("adversarial-review", "failure", 9)]);
    reviews(40, verdict(sha("c"), severities), sec);
    await completed(40, sha("c"));
    expect(await fixRunsOf(pr.ticket.id)).toHaveLength(MAX_REVIEW_FIX_RUNS_PER_PR);
    return pr;
  }
  const flagged = async (ticketId: string) =>
    (await tracker.getTicket(projectId, ticketId))!.needsAttention;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-01T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.files.set(".github/workflows/review-dispatch.yml", "name: Review from main\n");
    host.requiredChecks = [
      { name: "ci", sourceId: null },
      { name: "e2e", sourceId: null },
    ];
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
    created = [];
    fixer.deferrals = {
      create: async (pid, input) => {
        created.push(input);
        return tracker.createTicket(pid, input, "system");
      },
      origin: "https://ai.example",
    };
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  it("GivenOnlyShouldFixAndQuestionLeft_WhenTheFixTasksAreSpent_ThenEachBecomesATicketAndThePrIsLabelled", async () => {
    const pr = await spent(["should-fix", "question"]);

    expect(created.map((t) => t.title)).toEqual([
      "Review follow-up: Finding 0",
      "Review follow-up: Finding 1",
    ]);
    expect(created.every((t) => t.body!.startsWith(DEFERRED_FINDING_PREFIX))).toBe(true);
    expect(host.deferredPrs).toEqual([40]);
    const appComment = host.prComments.get(40)!.at(-1)!;
    expect(appComment.body).toContain(`<!-- deferred-sha: ${sha("c")} -->`);
    expect(appComment.body).toMatch(/- \[AI-\d+\]\(https:\/\/ai\.example\/p\//);
    const state = (await store.get(pr.build.id))!.prFix!;
    expect(state.deferral).toMatchObject({ headSha: sha("c") });
    expect(state.deferral!.tickets).toHaveLength(2);
    expect(await flagged(pr.ticket.id)).toBe(false);
    expect((await comments(pr.ticket.id)).at(-1)).toContain(
      "moved to follow-up tickets in Up next",
    );

    // The old red verdict is seen again before the labelled run ends: it waits, files nothing.
    await completed(40, sha("c"));
    expect(created).toHaveLength(2);
    expect(await flagged(pr.ticket.id)).toBe(false);

    // The labelled run never came: past the wait, Andy hears of it once.
    now = new Date(now.getTime() + DEFERRAL_WAIT_MS + 1);
    await completed(40, sha("c"));
    await completed(40, sha("c"));
    expect(await flagged(pr.ticket.id)).toBe(true);
    const notes = (await comments(pr.ticket.id)).filter((c) => c.includes("didn't run again"));
    expect(notes).toHaveLength(1);
    expect(host.deferredPrs).toEqual([40]);
  });

  it("GivenAPrReviewedFromMain_WhenItsReviewFails_ThenAFixGetsTheKeptFindingsAndAnswersGoToAndy", async () => {
    // AI-1518 (ADR-0762): the review bot's comment is the PR's own workflow's.
    const pr = await agentPr(40, sha("a"));
    const ledger = new InMemoryReviewDispatchLedger();
    const main = new ReviewDispatches({ ledger, codeHost: host, now: clock });
    fixer.reviewsFromMain = main;
    host.pullRequests.get(40)!.files.items = [
      { path: ".github/workflows/ci.yml", previousPath: null },
    ];
    head(40, sha("a"), [...green, check("adversarial-review", "failure", 9)]);
    reviews(40, verdict(sha("a"), ["blocker"]));
    await completed(40, sha("a")); // no review of it yet
    await main.pullRequestUpdated({ id: projectId }, REPO.fullName, 40);
    await completed(40, sha("a")); // still running
    expect(await fixRunsOf(pr.ticket.id)).toEqual([]);

    const record = (await ledger.get(projectId))!.dispatches[0]!;
    await main.report(projectId, REPO.fullName, record.id, record.runId!, {
      headSha: sha("a"),
      results: [
        { role: "security", verdict: "passed", body: security() },
        { role: "adversarial", verdict: "failed", body: verdict(sha("a"), ["should-fix"]) },
      ],
    });
    await completed(40, sha("a"));
    const [run] = await fixRunsOf(pr.ticket.id);
    expect(run!.fixRun).toMatchObject({ checks: ["adversarial-review"], headSha: sha("a") });
    const { prompt } = await runs.context(run!.id, run!.executor!);
    expect(prompt).toContain("| should-fix |");
    expect(prompt).not.toContain("| blocker |");

    // That review can't run again on this commit, and its leftovers don't become tickets.
    const replies = [
      { finding: "Finding 0", answer: "not_a_problem" as const, evidence: "a.ts line 9" },
    ];
    const { output } = fixed("", "");
    await reportFix(run!, { output: { ...output, outcome: "answered", replies } });
    await fixer.next(projectId);
    expect(host.reruns).toEqual([]);
    expect(created).toEqual([]);
    expect(await flagged(pr.ticket.id)).toBe(true);
    expect((await comments(pr.ticket.id)).at(-1)).toContain("Open findings: Finding 0.");
  });

  it("GivenTheLabelledRunStillFailed_WhenSeen_ThenAndyIsToldWithTheTickets", async () => {
    const pr = await spent(["should-fix"]);
    const { tickets } = (await store.get(pr.build.id))!.prFix!.deferral!;
    now = new Date(now.getTime() + 60_000);
    head(40, sha("c"), [
      ...green,
      { ...check("adversarial-review", "failure", 10), completedAt: now.toISOString() },
    ]);
    await completed(40, sha("c"));
    expect(await flagged(pr.ticket.id)).toBe(true);
    expect((await comments(pr.ticket.id)).at(-1)).toContain(
      `The review still failed after its findings moved to ${tickets[0]}.`,
    );
  });

  it.each([
    ["a blocker", ["blocker", "should-fix"], security(), "a blocker is open"],
    [
      "four findings",
      ["should-fix", "should-fix", "question", "question"],
      security(),
      "more than 3",
    ],
    [
      "a medium security finding",
      ["should-fix"],
      security("medium"),
      "the security review has a finding above low",
    ],
    ["no security verdict", ["should-fix"], null, "the security review's verdict couldn't be read"],
  ])(
    "GivenLeftoversWith%s_WhenTheFixTasksAreSpent_ThenAndyIsToldWhyNothingMoved",
    async (_, severities, sec, why) => {
      const pr = await spent(severities, sec);
      expect(created).toEqual([]);
      expect(host.deferredPrs).toEqual([]);
      expect(await flagged(pr.ticket.id)).toBe(true);
      expect((await comments(pr.ticket.id)).at(-1)).toContain(
        `Not moved to follow-up tickets: ${why}`,
      );
    },
  );

  it("GivenAPrThatAlreadyDeferred_WhenALaterHeadRunsOutAgain_ThenAndyIsToldAndNothingMoreIsFiled", async () => {
    const pr = await spent(["should-fix"]);
    const { tickets } = (await store.get(pr.build.id))!.prFix!.deferral!;
    head(40, sha("d"), [...green, check("adversarial-review", "failure", 9)]);
    reviews(40, verdict(sha("d"), ["should-fix"]));
    await completed(40, sha("d"));
    expect(created).toHaveLength(1);
    expect(host.deferredPrs).toEqual([40]);
    expect((await comments(pr.ticket.id)).at(-1)).toContain(
      `Not moved to follow-up tickets: this PR already moved findings to ${tickets[0]}.`,
    );
  });

  it("GivenTheHostRefusesTheLabel_WhenDeferring_ThenAndyIsToldWhichTicketsWereFiled", async () => {
    host.acceptDeferral = false;
    const pr = await spent(["should-fix"]);
    expect(created).toHaveLength(1);
    expect(await flagged(pr.ticket.id)).toBe(true);
    expect((await comments(pr.ticket.id)).at(-1)).toMatch(/filed AI-\d+ but couldn't label the PR/);
  });

  it("GivenATicketFilingFails_WhenDeferring_ThenAndyIsToldAndThePrIsNotLabelled", async () => {
    fixer.deferrals = {
      create: () => Promise.reject(new Error("store down")),
      origin: null,
    };
    const pr = await spent(["should-fix"]);
    expect(host.deferredPrs).toEqual([]);
    expect((await comments(pr.ticket.id)).at(-1)).toContain(
      "couldn't file a ticket for every finding",
    );
  });

  it("GivenADeferredFindingsOwnPr_WhenItsFixTasksAreSpent_ThenItGoesToAndyInsteadOfChaining", async () => {
    const pr = await spent(["should-fix"], security(), `${DEFERRED_FINDING_PREFIX}: from PR #39`);
    expect(created).toEqual([]);
    expect(await flagged(pr.ticket.id)).toBe(true);
    expect((await comments(pr.ticket.id)).at(-1)).toContain("itself a deferred review finding");
  });

  // AI-1519 (ADR-0759): a PR reviewed from main passes its own review checks without an agent.
  async function reviewedFromMain(severities: readonly string[], fixTasks = "spent") {
    const ledger = new InMemoryReviewDispatchLedger();
    const main = new ReviewDispatches({ ledger, codeHost: host, now: clock });
    fixer.reviewsFromMain = main;
    const pr = fixTasks === "spent" ? await spent(["blocker"]) : await agentPr(40, sha("c"));
    created.length = 0;
    const at = fixTasks === "spent" ? "d" : "c";
    head(40, sha(at), [...green, check("adversarial-review", "success", 10)]);
    host.pullRequests.get(40)!.files.items = [
      { path: ".github/workflows/ci.yml", previousPath: null },
    ];
    // A forged comment names a harmless finding; nothing reads it.
    reviews(40, verdict(sha(at), ["should-fix"]));
    await main.pullRequestUpdated({ id: projectId }, REPO.fullName, 40);
    const d = (await ledger.get(projectId))!.dispatches.at(-1)!;
    await main.report(projectId, REPO.fullName, d.id, d.runId!, {
      headSha: sha(at),
      results: [
        { role: "security", verdict: "passed", body: security() },
        {
          role: "adversarial",
          verdict: "failed",
          body: verdict(sha(at), severities).replaceAll("Finding", "Stored"),
        },
      ],
    });
    await completed(40, sha(at));
    const posted = host.postedChecks.filter((c) => c.check.name === "adversarial-review-main");
    return { pr, title: posted.at(-1)!.check.title };
  }

  it("GivenLeftoversFromMainsReview_WhenTheFixTasksAreSpent_ThenTheStoredFindingsMoveAndItsCheckPasses", async () => {
    const { pr, title } = await reviewedFromMain(["should-fix", "question"]);
    expect(created.map((t) => t.title)).toEqual([
      "Review follow-up: Stored 0",
      "Review follow-up: Stored 1",
    ]);
    const { tickets } = (await store.get(pr.build.id))!.prFix!.deferral!;
    expect(title).toBe(`Findings moved to ${tickets.join(", ")}`);
    expect(host.deferredPrs).toEqual([40]);
    await completed(40, sha("d"));
    expect(created).toHaveLength(2);
  });

  it.each([
    ["a blocker", ["blocker", "should-fix"], "spent"],
    ["fix tasks left", ["should-fix"], "left"],
  ])("GivenMainsReviewWith %s_WhenLookedAt_ThenNothingMoves", async (_, severities, tasks) => {
    const { title } = await reviewedFromMain(severities, tasks);
    expect(created).toEqual([]);
    expect(host.deferredPrs).toEqual([]);
    expect(title).toBe("Failed: see the findings");
  });

  it("GivenTheSecondReviewFixOnlyAnswered_WhenTheReviewStillFails_ThenTheFindingsMove", async () => {
    const pr = await agentPr(40, sha("a"));
    head(40, sha("a"), [...green, check("adversarial-review", "failure", 9)]);
    reviews(40, verdict(sha("a"), ["should-fix"]));
    await completed(40, sha("a"));
    const [first] = await fixRunsOf(pr.ticket.id);
    await reportFix(first!, fixed(pr.build.branch!, sha("b")));

    head(40, sha("b"), [...green, check("adversarial-review", "failure", 9)]);
    reviews(40, verdict(sha("b"), ["should-fix"]));
    await completed(40, sha("b"));
    const second = (await fixRunsOf(pr.ticket.id)).find((r) => r.fixRun!.headSha === sha("b"))!;
    await reportFix(second, {
      output: {
        outcome: "answered",
        summary: "Not a problem.",
        reason: "",
        verification: [],
        replies: [{ finding: "Finding 0", answer: "not_a_problem", evidence: "line 9" }],
      },
    });
    await fixer.next(projectId); // re-runs the review once
    now = new Date(now.getTime() + 60_000);
    head(40, sha("b"), [
      ...green,
      { ...check("adversarial-review", "failure", 10), completedAt: now.toISOString() },
    ]);
    await completed(40, sha("b"));
    expect(created).toHaveLength(1);
    expect(host.deferredPrs).toEqual([40]);
    expect(await flagged(pr.ticket.id)).toBe(false);
  });

  it("GivenMainsReviewAndTheLastFixOnlyAnswered_WhenReported_ThenTheStoredFindingsMove", async () => {
    const ledger = new InMemoryReviewDispatchLedger();
    const main = new ReviewDispatches({ ledger, codeHost: host, now: clock });
    fixer.reviewsFromMain = main;
    const pr = await agentPr(40, sha("a"));
    const files = host.pullRequests.get(40)!.files;
    files.items = [{ path: ".github/workflows/ci.yml", previousPath: null }];
    const reviewedOn = async (at: string) => {
      head(40, sha(at), [...green, check("adversarial-review", "success", 10)]);
      await main.pullRequestUpdated({ id: projectId }, REPO.fullName, 40);
      const d = (await ledger.get(projectId))!.dispatches.at(-1)!;
      await main.report(projectId, REPO.fullName, d.id, d.runId!, {
        headSha: sha(at),
        results: [
          { role: "security", verdict: "passed", body: security() },
          { role: "adversarial", verdict: "failed", body: verdict(sha(at), ["should-fix"]) },
        ],
      });
      await completed(40, sha(at));
      return (await fixRunsOf(pr.ticket.id)).find((r) => r.fixRun!.headSha === sha(at))!;
    };
    await reportFix(await reviewedOn("a"), fixed(pr.build.branch!, sha("b")));
    created.length = 0;
    const { output } = fixed("", "");
    const replies = [
      { finding: "Finding 0", answer: "not_a_problem" as const, evidence: "a.ts line 9" },
    ];
    now = new Date(now.getTime() + 60_000); // so the second fix task is the newest
    const last = await reviewedOn("b");
    await reportFix(last, { output: { ...output, outcome: "answered", replies } });
    await fixer.next(projectId);
    expect(host.reruns).toEqual([]);
    expect(created.map((t) => t.title)).toEqual(["Review follow-up: Finding 0"]);
    expect(host.postedChecks.at(-1)!.check.title).toContain("Findings moved to");
    expect(await flagged(pr.ticket.id)).toBe(false);
    // The moved findings start no further fix task.
    await completed(40, sha("b"));
    expect(created).toHaveLength(1);
    expect(await fixRunsOf(pr.ticket.id)).toHaveLength(2);
  });
});
