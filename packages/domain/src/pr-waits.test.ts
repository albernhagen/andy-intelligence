import { InMemoryRunStore, InMemoryWorkTracker, type RunPatch, type Ticket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { agentPrWait, prWaitOf } from "./pr-wait";
import {
  FAILURE_TTL_MS,
  JUDGE_TTL_MS,
  PR_WAITS_JUDGED_MAX,
  PrWaitReader,
  type SessionJudge,
} from "./pr-waits";

/** AI-549: what an in-review PR waits on, on its board card, status line and MCP `status`. */

const REPO_URL = "https://github.com/albernhagen/andy-intelligence";

describe("prWaitOf", () => {
  const judge = (
    gateReasons: string[],
    reasons: Parameters<typeof prWaitOf>[0]["reasons"],
    source: "agent" | "session" = "session",
  ) => prWaitOf({ verdict: reasons.length === 0 ? "merge" : "wait", reasons, gateReasons, source });

  it("GivenAFailedCheckAndAFinding_WhenJudged_ThenTheFailureLeads", () => {
    expect(judge(["checks_failed"], ["gate_not_clean", "open_review_findings"])).toEqual({
      kind: "checks_failed",
      text: "checks failed",
    });
  });

  it("GivenAFindingAndRunningChecks_WhenJudged_ThenTheFindingLeads", () => {
    expect(judge(["checks_pending"], ["gate_not_clean", "open_review_findings"]).kind).toBe(
      "review_finding",
    );
  });

  it("GivenChecksPendingOrASync_WhenJudged_ThenChecksAreRunning", () => {
    expect(judge(["checks_pending"], ["gate_not_clean"])).toEqual({
      kind: "checks_running",
      text: "checks running",
    });
    expect(judge(["sync_pending"], ["gate_not_clean"]).text).toBe("updating from main");
  });

  it("GivenOnlyAndysReasons_WhenJudged_ThenItWaitsForHisMergeAndSaysWhy", () => {
    expect(judge([], ["kept_path", "mode_manual"])).toEqual({
      kind: "your_merge",
      text: "waits for your merge (owner-merge file, manual mode)",
    });
  });

  it("GivenAGreenPrHeldOnlyForAProtectedPath_WhenJudged_ThenItWaitsForHisMerge", () => {
    // AI-891: not "touches a protected path" as if it couldn't be judged.
    expect(judge(["protected_path"], ["gate_not_clean", "kept_path"], "agent")).toEqual({
      kind: "your_merge",
      text: "waits for your merge (protected path, owner-merge file)",
    });
  });

  it("GivenAProtectedPathPrThatConflicts_WhenJudged_ThenTheSyncLeads", () => {
    expect(
      judge(["protected_path"], ["gate_not_clean", "conflicts_with_default_branch"], "agent").kind,
    ).toBe("sync");
  });

  it("GivenAndysReasonAndBehindMain_WhenJudged_ThenTheSyncLeads", () => {
    expect(judge([], ["behind_default_branch", "kept_path"]).kind).toBe("sync");
  });

  it("GivenAnUnreadFact_WhenJudged_ThenItIsUnknownNeverClean", () => {
    expect(judge(["checks_incomplete"], ["gate_not_clean"])).toEqual({
      kind: "unknown",
      text: "its checks couldn't all be read",
    });
    expect(judge([], ["review_findings_unknown", "kept_path"]).kind).toBe("unknown");
  });

  it("GivenAMainRedHold_WhenJudged_ThenItSaysItMergesOnceGreen", () => {
    expect(judge([], ["main_red"]).kind).toBe("main_red");
  });

  it("GivenACleanPr_WhenJudged_ThenWhoMergesItDependsOnItsSource", () => {
    expect(judge([], [], "agent").kind).toBe("merging");
    expect(judge([], [], "session")).toEqual({
      kind: "session_merge",
      text: "clean: its session merges it",
    });
  });

  it("GivenACleanSessionPrUnderAllClean_WhenJudged_ThenItMergesThroughTheQueue", () => {
    // ADR-0223 (AI-614): under all-clean the queue takes it with no merge_pr call.
    expect(
      prWaitOf({
        verdict: "merge",
        reasons: [],
        gateReasons: [],
        source: "session",
        mode: "all-clean",
      }),
    ).toEqual({ kind: "merging", text: "clean: merges through the merge queue" });
    expect(
      prWaitOf({
        verdict: "merge",
        reasons: [],
        gateReasons: [],
        source: "session",
        mode: "low-risk",
      }).kind,
    ).toBe("session_merge");
  });

  it("GivenNoOutputAndAProtectedPath_WhenJudged_ThenTheLineNamesTheProtectedPath", () => {
    // AI-1479: the protected path keeps it Andy's even once the report is fine.
    expect(
      judge(["no_verification_output", "protected_path"], ["gate_not_clean"], "agent").text,
    ).toBe("touches a protected path");
  });

  it("GivenADraft_WhenJudged_ThenItSaysDraft", () => {
    expect(judge(["draft"], ["gate_not_clean"]).kind).toBe("draft");
  });
});

describe("PrWaitReader", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let judgeSession: Mock<SessionJudge>;
  let reader: PrWaitReader;

  beforeEach(async () => {
    clock = Date.parse("2026-12-05T06:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    runs = new InMemoryRunStore(now);
    judgeSession = vi.fn<SessionJudge>(async () => ({
      verdict: "wait",
      reasons: ["gate_not_clean"],
      gateReasons: ["checks_pending"],
    }));
    reader = new PrWaitReader(tracker, runs, judgeSession, undefined, now);
    await tracker.createProject({ name: "AI", key: "AI", repos: [] });
  });

  /** A ticket in review with an open PR, numbered after the ticket. */
  async function inReview(title: string, state: "open" | "merged" = "open"): Promise<Ticket> {
    const t = await tracker.createTicket("ai", { title, type: "chore" }, "andy");
    await tracker.updateTicket(
      "ai",
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const number = Number(t.key.split("-")[1]);
    await tracker.linkPullRequest(
      "ai",
      t.id,
      { number, url: `${REPO_URL}/pull/${number}`, state },
      "system",
    );
    return (await tracker.getTicket("ai", t.id))!;
  }

  /** Makes the ticket's PR a build agent's, with what the gate recorded. */
  async function builtBy(t: Ticket, patch: RunPatch) {
    const run = await runs.create({
      projectId: "ai",
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    const number = Number(t.key.split("-")[1]);
    await runs.update(
      run.id,
      { status: "succeeded", links: { pullRequest: `${REPO_URL}/pull/${number}` }, ...patch },
      ["queued"],
    );
  }

  it("GivenASessionPr_WhenRead_ThenItIsJudgedOnTheHostAndCached", async () => {
    const t = await inReview("Board");

    const first = await reader.read("ai");
    await reader.read("ai");

    expect(first).toEqual({
      waits: [
        {
          projectId: "ai",
          ticketKey: t.key,
          prNumber: 1,
          prUrl: `${REPO_URL}/pull/1`,
          kind: "checks_running",
          text: "checks running",
          inInbox: false,
          judgedAt: "2026-12-05T06:00:00.000Z",
        },
      ],
      truncated: false,
    });
    expect(judgeSession).toHaveBeenCalledTimes(1);
    expect(judgeSession).toHaveBeenCalledWith("ai", "albernhagen/andy-intelligence", 1);
  });

  it("GivenOnePrLinkedFromTwoTickets_WhenRead_ThenEachGetsItsOwnKeyAndJudgement", async () => {
    const first = await inReview("First");
    const second = await tracker.createTicket("ai", { title: "Second", type: "chore" }, "andy");
    await tracker.updateTicket(
      "ai",
      second.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    await tracker.linkPullRequest(
      "ai",
      second.id,
      { number: 1, url: `${REPO_URL}/pull/1`, state: "open" },
      "system",
    );

    const { waits } = await reader.read("ai");

    expect(waits.map((w) => w.ticketKey)).toEqual([first.key, second.key]);
    expect(judgeSession).toHaveBeenCalledTimes(2);
  });

  it("GivenTheCacheExpired_WhenRead_ThenTheHostIsReadAgain", async () => {
    await inReview("Board");
    await reader.read("ai");
    clock += JUDGE_TTL_MS;

    await reader.read("ai");

    expect(judgeSession).toHaveBeenCalledTimes(2);
  });

  it("GivenAnAgentPrLeftForAndy_WhenRead_ThenItWaitsForHisMergeInTheInboxWithNoHostRead", async () => {
    const t = await inReview("Lanes");
    await builtBy(t, { mergeVerdict: "wait", verdictReasons: ["kept_path"] });

    const { waits } = await reader.read("ai");

    expect(waits[0]).toMatchObject({ kind: "your_merge", inInbox: true, judgedAt: null });
    expect(judgeSession).not.toHaveBeenCalled();
  });

  it("GivenAnAgentPrWithFailedChecks_WhenRead_ThenChecksFailedAndNotInTheInbox", async () => {
    const t = await inReview("Lanes");
    await builtBy(t, {
      mergeVerdict: "wait",
      verdictReasons: ["gate_not_clean"],
      gateReasons: ["checks_failed"],
    });

    expect((await reader.read("ai")).waits[0]).toMatchObject({
      kind: "checks_failed",
      inInbox: false,
    });
  });

  it("GivenAnAgentPrNotJudgedYet_WhenRead_ThenItSaysSo", async () => {
    const t = await inReview("Lanes");
    await builtBy(t, {});

    expect((await reader.read("ai")).waits[0]?.kind).toBe("not_judged");
  });

  it("GivenAMergedPrOrATicketNotInReview_WhenRead_ThenNoneIsListed", async () => {
    await inReview("Merged", "merged");
    await tracker.createTicket("ai", { title: "Idea", type: "chore" }, "andy");

    expect((await reader.read("ai")).waits).toEqual([]);
  });

  it("GivenMoreSessionPrsThanTheCap_WhenRead_ThenTheRestAreNotJudgedAndTruncated", async () => {
    for (let i = 0; i <= PR_WAITS_JUDGED_MAX; i++) await inReview(`T${i}`);

    const { waits, truncated } = await reader.read("ai");

    expect(truncated).toBe(true);
    expect(judgeSession).toHaveBeenCalledTimes(PR_WAITS_JUDGED_MAX);
    expect(waits.at(-1)?.kind).toBe("not_judged");
  });

  it("GivenTheHostFails_WhenRead_ThenItIsUnknownAndTriedAgainAfterThirtySeconds", async () => {
    await inReview("Board");
    judgeSession.mockRejectedValueOnce(new Error("boom"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await reader.read("ai")).waits[0]?.kind).toBe("unknown");
    expect((await reader.read("ai")).waits[0]?.kind).toBe("unknown");
    expect(judgeSession).toHaveBeenCalledOnce();
    clock += FAILURE_TTL_MS;
    expect((await reader.read("ai")).waits[0]?.kind).toBe("checks_running");
    expect(err).toHaveBeenCalledOnce();
  });

  it("GivenNoCodeHost_WhenRead_ThenSessionPrsAreNotJudged", async () => {
    await inReview("Board");
    const offline = new PrWaitReader(tracker, runs, null);

    expect((await offline.read("ai")).waits[0]?.kind).toBe("not_judged");
  });

  it("GivenATicket_WhenAskedForItsWait_ThenOnlyInReviewWithAnOpenPrAnswers", async () => {
    const t = await inReview("Board");
    const idea = await tracker.createTicket("ai", { title: "Idea", type: "chore" }, "andy");

    expect((await reader.forTicket(t))?.kind).toBe("checks_running");
    expect(await reader.forTicket(idea)).toBeNull();
  });

  it("GivenThePrIsNoSessionsOpenPr_WhenJudged_ThenItSaysNotJudgedAndCachesIt", async () => {
    await inReview("Board");
    judgeSession.mockResolvedValueOnce(null);

    expect((await reader.read("ai")).waits[0]?.kind).toBe("not_judged");
    expect((await reader.read("ai")).waits[0]?.kind).toBe("not_judged");
    expect(judgeSession).toHaveBeenCalledOnce();
  });

  it("GivenCachedAnswersAmongMoreSessionPrsThanTheCap_WhenRead_ThenOnlyHostReadsSpendTheCap", async () => {
    await inReview("Gone");
    judgeSession.mockResolvedValueOnce(null);
    await reader.read("ai");
    for (let i = 0; i < PR_WAITS_JUDGED_MAX; i++) await inReview(`T${i}`);

    const { waits, truncated } = await reader.read("ai");

    expect(truncated).toBe(false);
    expect(waits.filter((w) => w.kind === "checks_running")).toHaveLength(PR_WAITS_JUDGED_MAX);
  });
});

describe("agentPrWait", () => {
  it("GivenAGateVetoBeforeAnyVerdict_WhenRead_ThenTheGateReasonsSpeak", async () => {
    const runs = new InMemoryRunStore();
    const run = await runs.create({
      projectId: "ai",
      ticketId: "t",
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    const vetoed = await runs.update(run.id, { gateReasons: ["checks_pending"] }, ["queued"]);
    expect(agentPrWait(vetoed)?.kind).toBe("checks_running");
    expect(agentPrWait(run)).toBeNull();
  });
});
