import {
  PR_FIX_EMPTY,
  WorkTrackerError,
  InMemoryCodeHost,
  InMemoryFileLeaseStore,
  InMemoryMergeQueueStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type CodeHost,
  type CodeHostEvent,
  type HeadCheck,
  type PullRequest,
  type Repo,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileLeases } from "./file-leases";
import { PullRequestGate } from "./gate-service";
import { MergeQueue } from "./merge-queue";
import { TicketService } from "./tickets";

/**
 * AI-891: a build agent's PR only Andy merges (a protected path) is in his Needs-you inbox only
 * while he can merge it: green and not conflicting with main. While a fix or an update from main
 * works on it, the flag is cleared; it comes back once a head is clean.
 */

const REPO: Repo = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const REQUIRED = ["check", "adversarial-review", "security-review"];
const check = (name: string, conclusion: "success" | "failure" | null = "success"): HeadCheck => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  sourceId: "15368",
});
const green = () => REQUIRED.map((n) => check(n));

describe("PullRequestGate merge_hold flag (AI-891)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let tickets: TicketService;
  let projectId: string;
  const now = () => new Date("2026-12-13T16:00:00.000Z");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    runs = new InMemoryRunStore(now);
    host = new InMemoryCodeHost([REPO], now);
    host.requiredChecks = REQUIRED.map((name) => ({ name, sourceId: "15368" }));
    host.branches.set(`${REPO.fullName.toLowerCase()}#main`, "e".repeat(40));
    tickets = new TicketService(tracker, null, null, now);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { mergeMode: "all-clean" });
  });

  const gate = () =>
    new PullRequestGate(
      host,
      tracker,
      runs,
      tickets,
      now,
      null,
      new MergeQueue(new InMemoryMergeQueueStore(), host, now),
      async () => true,
    );
  const project = async () => (await tracker.getProject(projectId))!;
  const ticketNow = async (t: Ticket) => (await tracker.getTicket(projectId, t.id))!;

  /** A ticket in review with a build agent's open PR that changes a core script. */
  async function heldPr(
    checks: HeadCheck[],
  ): Promise<{ ticket: Ticket; pr: PullRequest; runId: string }> {
    const created = await tracker.createTicket(projectId, { type: "chore", title: "Bump" }, "andy");
    const ticket = await tracker.updateTicket(
      projectId,
      created.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const run = await runs.create({
      projectId,
      ticketId: ticket.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
    });
    const branch = `agent/${ticket.key}/${run.id}`;
    const url = `${REPO.url}/pull/744`;
    await runs.update(run.id, { status: "running" }, ["queued"]);
    await runs.update(
      run.id,
      {
        status: "succeeded",
        branch,
        links: { pullRequest: url },
        verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
      },
      ["running"],
    );
    const pr: PullRequest = {
      number: 744,
      state: "open",
      draft: false,
      title: ticket.title,
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: branch,
      headSha: "head1",
      baseRef: "main",
      url,
      labels: [],
    };
    host.pullRequests.set(744, {
      pullRequest: pr,
      files: {
        items: [{ path: "scripts/executor-publish.mjs", previousPath: null }],
        complete: true,
      },
      checks: { items: checks, complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, pr, runId: run.id };
  }

  const pushed = (pr: PullRequest, sha: string, checks: HeadCheck[]): CodeHostEvent => {
    const fake = host.pullRequests.get(pr.number)!;
    fake.pullRequest.headSha = sha;
    fake.checks = { items: checks, complete: true };
    return {
      kind: "pull_request",
      deliveryId: `d-${sha}`,
      projectId,
      repo: REPO.fullName,
      action: "synchronize",
      receivedAt: now().toISOString(),
      pullRequest: fake.pullRequest,
    };
  };

  it("GivenAProtectedPathPrWithAFailedCheck_WhenAssessed_ThenItIsNotInNeedsYou", async () => {
    const { ticket, pr } = await heldPr([...green().slice(1), check("check", "failure")]);

    await gate().apply(
      pushed(pr, "head1", host.pullRequests.get(744)!.checks.items),
      await project(),
    );

    expect((await ticketNow(ticket)).needsAttention).toBe(false);
    expect(host.merges).toEqual([]);
  });

  it("GivenAProtectedPathPrWithRunningChecks_WhenAssessed_ThenItIsNotInNeedsYou", async () => {
    const { ticket, pr } = await heldPr([...green().slice(1), check("check", null)]);

    await gate().apply(
      pushed(pr, "head1", host.pullRequests.get(744)!.checks.items),
      await project(),
    );

    expect((await ticketNow(ticket)).needsAttention).toBe(false);
  });

  it("GivenAProtectedPathPrThatConflictsWithMain_WhenAssessed_ThenItIsNotInNeedsYou", async () => {
    const { ticket, pr } = await heldPr(green());
    host.conflictsWithDefault.add("head1");

    await gate().apply(pushed(pr, "head1", green()), await project());

    expect((await ticketNow(ticket)).needsAttention).toBe(false);
  });

  it("GivenAGreenProtectedPathPr_WhenAssessed_ThenItIsInNeedsYouNamingThePr", async () => {
    const { ticket, pr } = await heldPr(green());

    await gate().apply(pushed(pr, "head1", green()), await project());

    const after = await ticketNow(ticket);
    expect(after.needsAttention).toBe(true);
    expect(after.needsYouReason).toMatchObject({ kind: "system", cause: "merge_hold" });
    expect(after.needsYouReason?.kind === "system" && after.needsYouReason.note).toMatch(
      /^PR #744 is green and only you merge it \(protected_path\): scripts\/executor-publish\.mjs\./,
    );
    expect(host.merges).toEqual([]);
  });

  // AI-1372: a package.json waits for Andy only when it changes more than dependency versions.
  describe("a package.json change", () => {
    const manifest = async (head: object, autopilot = true) => {
      const { ticket, pr } = await heldPr(green());
      await tracker.updateProject(projectId, { autopilot });
      host.pullRequests.get(744)!.files.items = [{ path: "package.json", previousPath: null }];
      const base = { scripts: { test: "vitest run" }, dependencies: { react: "^19.0.0" } };
      const read = vi
        .spyOn(host as CodeHost, "readFile")
        .mockImplementation(async (_repo, path, ref) =>
          path === "package.json"
            ? JSON.stringify(ref === "main" ? base : { ...base, ...head })
            : null,
        );
      await gate().apply(pushed(pr, "head1", green()), await project());
      return { after: await ticketNow(ticket), read };
    };

    it("GivenOnlyAVersionBump_WhenAssessedOnAutopilot_ThenItDoesNotWaitForAndy", async () => {
      const { after } = await manifest({ dependencies: { react: "^19.1.0" } });
      expect(after.needsAttention).toBe(false);
    });

    it("GivenAChangedScript_WhenAssessedOnAutopilot_ThenItWaitsNamingTheField", async () => {
      const { after } = await manifest({ scripts: { test: "true" } });
      const reason = after.needsYouReason;
      expect(reason?.kind === "system" && reason.note).toContain(
        "`package.json`: it changes `scripts`. Review it, then merge it yourself",
      );
    });

    it("GivenANewPackageNoReviewLookedUp_WhenAssessedOnAutopilot_ThenItWaitsNamingIt", async () => {
      const { after } = await manifest({ dependencies: { react: "^19.0.0", maplibre: "^5.0.0" } });
      const reason = after.needsYouReason;
      expect(reason?.kind === "system" && reason.note).toContain("it adds `maplibre`");
    });

    it("GivenAVersionBump_WhenAssessedOffAutopilot_ThenItWaitsAndNoContentIsRead", async () => {
      const { after, read } = await manifest({ dependencies: { react: "^19.1.0" } }, false);
      expect(after.needsAttention).toBe(true);
      expect(read.mock.calls.filter(([, path]) => path === "package.json")).toEqual([]);
    });
  });

  // AI-1235: a review that failed before its findings moved to follow-up tickets stops counting.
  describe("a review that failed before its findings moved to follow-up tickets", () => {
    const at = "2026-12-13T15:30:00.000Z";
    const head = "a".repeat(40);
    const review = (completedAt: string, conclusion: "success" | "failure"): HeadCheck => ({
      ...check("adversarial-review", conclusion),
      completedAt,
    });
    const checks = () => [
      check("check"),
      check("security-review"),
      review("2026-12-13T15:20:00.000Z", "failure"),
      review("2026-12-13T15:35:00.000Z", "success"),
    ];

    it("GivenTheMoveIsRecordedOnThisHead_WhenAssessed_ThenThePrIsGreen", async () => {
      const { ticket, pr, runId } = await heldPr(checks());
      const deferral = { headSha: head, at, token: "t", tickets: ["AI-9"] };
      await runs.update(runId, { prFix: { ...PR_FIX_EMPTY, deferral } }, ["succeeded"]);

      await gate().apply(pushed(pr, head, checks()), await project());

      expect((await ticketNow(ticket)).needsYouReason).toMatchObject({ cause: "merge_hold" });
    });

    it("GivenNoMoveRecorded_WhenAssessed_ThenTheFailedRunStillHoldsThePr", async () => {
      const { ticket, pr } = await heldPr(checks());

      await gate().apply(pushed(pr, head, checks()), await project());

      expect((await ticketNow(ticket)).needsAttention).toBe(false);
    });
  });

  it("GivenAFlaggedPr_WhenANewHeadFailsThenGoesGreen_ThenTheFlagLeavesAndComesBack", async () => {
    const { ticket, pr } = await heldPr(green());
    await gate().apply(pushed(pr, "head1", green()), await project());

    await gate().apply(
      pushed(pr, "head2", [...green().slice(1), check("check", "failure")]),
      await project(),
    );
    expect((await ticketNow(ticket)).needsAttention).toBe(false);
    const events = await tracker.listEvents(projectId, ticket.id);
    expect(events.map((e) => e.body)).toContainEqual(
      expect.stringMatching(
        /^PR #744 left Needs-you: its checks failed\. The platform is fixing it/,
      ),
    );

    await gate().apply(pushed(pr, "head3", green()), await project());
    expect((await ticketNow(ticket)).needsYouReason).toMatchObject({ cause: "merge_hold" });
  });

  it("GivenAClearLostToAConflict_WhenTheNextHeadIsStillRed_ThenTheClearIsTriedAgain", async () => {
    const { ticket, pr } = await heldPr(green());
    await gate().apply(pushed(pr, "head1", green()), await project());
    const red = () => [...green().slice(1), check("check", "failure")];
    vi.spyOn(tracker, "updateTicket").mockRejectedValueOnce(
      new WorkTrackerError("conflict", "changed"),
    );

    await gate().apply(pushed(pr, "head2", red()), await project());
    expect((await ticketNow(ticket)).needsAttention).toBe(true);

    await gate().apply(pushed(pr, "head3", red()), await project());
    expect((await ticketNow(ticket)).needsAttention).toBe(false);
  });

  it("GivenAFixCapFlag_WhenANewHeadFails_ThenTheGaveUpFlagStays", async () => {
    const { ticket, pr } = await heldPr(green());
    await gate().apply(pushed(pr, "head1", green()), await project());
    await tickets.flag(projectId, ticket.id, "system", {
      cause: "fix_cap",
      note: "Fix tasks are used up for PR #744.",
    });

    await gate().apply(
      pushed(pr, "head2", [...green().slice(1), check("check", "failure")]),
      await project(),
    );

    expect((await ticketNow(ticket)).needsYouReason).toMatchObject({ cause: "fix_cap" });
  });
  // AI-1479: the sweep judges a PR held under the old rule again, with no push.
  it("GivenAPrHeldForASilentPassingCheck_WhenRechecked_ThenItMergesAndLeavesNeedsYou", async () => {
    const { ticket, runId } = await heldPr(green());
    host.pullRequests.get(744)!.files.items = [{ path: "docs/notes.md", previousPath: null }];
    await runs.update(
      runId,
      {
        verification: [
          { command: "go vet ./...", passed: true, output: "" },
          { command: "go test ./...", passed: true, output: "ok" },
        ],
        gateReasons: ["no_verification_output"],
        gateFlaggedAt: now().toISOString(),
      },
      ["succeeded"],
    );
    await tickets.flag(projectId, ticket.id, "system", {
      cause: "merge_hold",
      note: "PR #744 is green and only you merge it (no_verification_output).",
    });

    await gate().recheck(REPO.fullName, 744, await project());

    expect(host.merges).toHaveLength(1);
    expect((await ticketNow(ticket)).needsAttention).toBe(false);
    const bodies = (await tracker.listEvents(projectId, ticket.id)).map((e) => e.body);
    expect(bodies).toContain("PR #744 left Needs-you: the merge check no longer vetoes it.");
  });

  describe("file lease (AI-1182)", () => {
    const leased = async (ticket: Ticket) => {
      const leases = new FileLeases(new InMemoryFileLeaseStore(), now);
      await leases.acquire(projectId, {
        ticketId: ticket.id,
        ticketKey: ticket.key,
        paths: ["scripts/executor-publish.mjs"],
      });
      const g = gate();
      g.leases = leases;
      return { g, held: async () => (await leases.held(projectId)).map((l) => l.ticketKey) };
    };

    it("GivenAGreenProtectedPathPr_WhenAssessed_ThenItsLeaseIsReleased", async () => {
      const { ticket, pr } = await heldPr(green());
      const { g, held } = await leased(ticket);

      await g.apply(pushed(pr, "head1", green()), await project());

      expect(await held()).toEqual([]);
    });

    it("GivenAGreenPrInManualMode_WhenAssessed_ThenItsLeaseIsReleased", async () => {
      await tracker.updateProject(projectId, { mergeMode: "manual" });
      const { ticket, pr } = await heldPr(green());
      host.pullRequests.get(744)!.files.items = [{ path: "apps/web/src/a.ts", previousPath: null }];
      const { g, held } = await leased(ticket);

      await g.apply(pushed(pr, "head1", green()), await project());

      expect(await held()).toEqual([]);
    });

    it("GivenAProtectedPathPrWithAFailedCheck_WhenAssessed_ThenItKeepsItsLease", async () => {
      const { ticket, pr } = await heldPr(green());
      const { g, held } = await leased(ticket);

      await g.apply(
        pushed(pr, "head1", [...green().slice(1), check("check", "failure")]),
        await project(),
      );

      expect(await held()).toEqual([ticket.key]);
    });

    it("GivenALeaseReleased_WhenAssessed_ThenTheProjectsBuildQueueIsWokenOnce (AI-1232)", async () => {
      const { ticket, pr } = await heldPr(green());
      const { g } = await leased(ticket);
      const wakes: string[] = [];
      g.wake = async (id) => {
        wakes.push(id);
      };

      await g.apply(pushed(pr, "head1", green()), await project());
      // A second judgement finds no lease left to release: no second wake.
      await g.apply(pushed(pr, "head1", green()), await project());

      expect(wakes).toEqual([projectId]);
    });

    it("GivenAPrWithAFailedCheck_WhenAssessed_ThenNoWake (AI-1232)", async () => {
      const { ticket, pr } = await heldPr(green());
      const { g } = await leased(ticket);
      const wakes: string[] = [];
      g.wake = async (id) => {
        wakes.push(id);
      };

      await g.apply(
        pushed(pr, "head1", [...green().slice(1), check("check", "failure")]),
        await project(),
      );

      expect(wakes).toEqual([]);
    });

    it("GivenAWakeThatFails_WhenAssessed_ThenTheLeaseStaysReleasedAndThePrIsFlagged (AI-1232)", async () => {
      const { ticket, pr } = await heldPr(green());
      const { g, held } = await leased(ticket);
      g.wake = () => Promise.reject(new Error("queue down"));

      await g.apply(pushed(pr, "head1", green()), await project());

      expect(await held()).toEqual([]);
      expect((await ticketNow(ticket)).needsYouReason).toMatchObject({ cause: "merge_hold" });
    });

    it("GivenAReleaseThatFails_WhenAssessed_ThenTheGateStillFlagsThePr", async () => {
      const { ticket, pr } = await heldPr(green());
      const g = gate();
      g.leases = { release: () => Promise.reject(new Error("store down")) };

      await g.apply(pushed(pr, "head1", green()), await project());

      expect((await ticketNow(ticket)).needsYouReason).toMatchObject({ cause: "merge_hold" });
    });
  });
});
