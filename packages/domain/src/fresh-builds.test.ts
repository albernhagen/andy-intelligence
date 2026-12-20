import {
  InMemoryAutopilotLog,
  InMemoryWorkTracker,
  type PullRequest,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutopilotFreshBuild, freshBuildChoice, FRESH_BUILD_REASON } from "./autopilot-fresh-build";
import { buildPrompt } from "./builds";
import { FreshBuilds } from "./fresh-builds";
import {
  closedForFreshBuild,
  freshBuildContext,
  freshBuildUsed,
  FRESH_BUILD_LABEL,
  FRESH_BUILD_PREFIX,
  FRESH_BUILD_SPENT,
} from "./fresh-build-marks";
import { CAUSE_RULES, needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { AUTOPILOT_LIMITS } from "./autopilot";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const REPO = "acme/app";
const PR_URL = `https://github.com/${REPO}/pull/7`;
const HEAD = "a".repeat(40);

const openPr = {
  number: 7,
  url: PR_URL,
  state: "open",
  headSha: HEAD,
  headRef: "agent/AI-1/r1",
  baseRef: "main",
} as PullRequest;

function host(closes = true) {
  return {
    getPullRequest: vi.fn(async () => openPr),
    listRequiredChecks: vi.fn(async () => [{ name: "ci", sourceId: null }]),
    listHeadChecks: vi.fn(async () => ({
      complete: true,
      items: [
        {
          id: 11,
          name: "ci",
          status: "completed" as const,
          conclusion: "failure" as const,
          sourceId: null,
          completedAt: NOW.toISOString(),
        },
      ],
    })),
    checkLog: vi.fn(async () => "lots of output\nError: test x failed"),
    closeProposal: vi.fn(async () => closes),
  };
}

describe("FreshBuilds (AI-866)", () => {
  let tracker: InMemoryWorkTracker;
  let projectId: string;
  let ticket: Ticket;
  const started = { run: { id: "r2" } as Run, queued: null } as const;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] })).id;
    const t = await tracker.createTicket(projectId, { title: "x" }, "andy");
    await tracker.linkPullRequest(
      projectId,
      t.id,
      { number: 7, url: PR_URL, state: "open", mergeSha: null },
      "system",
    );
    ticket = await tracker.updateTicket(
      projectId,
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "fix_cap",
            note: "Checks still fail on PR #7 after 2 fix tasks (ci).",
            at: NOW.toISOString(),
          },
        },
      },
      "system",
    );
  });

  it("GivenAFixCapTicket_WhenBuiltFresh_ThenThePrClosesTheLogEndsAreKeptAndOneBuildStarts", async () => {
    const h = host();
    const runs = { requestOrQueue: vi.fn(async () => started) };
    const outcome = await new FreshBuilds(tracker, runs, h).request(projectId, ticket.id, "andy");

    expect(outcome).toBe(started);
    expect(h.closeProposal).toHaveBeenCalledWith(REPO, 7, HEAD, expect.any(String));
    expect(runs.requestOrQueue).toHaveBeenCalledWith(projectId, ticket.id, "build", "andy");
    const now = await tracker.getTicket(projectId, ticket.id);
    expect(now).toMatchObject({ needsAttention: false, needsYouReason: null });
    const events = await tracker.listEvents(projectId, ticket.id);
    expect(freshBuildUsed(events)).toBe(true);
    expect(closedForFreshBuild(events, 7)).toBe(true);
    expect(closedForFreshBuild(events, 8)).toBe(false);
    const context = freshBuildContext(events);
    expect(context).toContain("Error: test x failed");
    expect(context?.startsWith(FRESH_BUILD_PREFIX)).toBe(true);
  });

  it("GivenTheFreshBuildContext_WhenTheBuildPromptIsMade_ThenItCarriesTheLogEndsAsUntrustedData", async () => {
    await new FreshBuilds(tracker, { requestOrQueue: async () => started }, host()).request(
      projectId,
      ticket.id,
      "andy",
    );
    const context = freshBuildContext(await tracker.listEvents(projectId, ticket.id));
    const prompt = buildPrompt(ticket, REPO, [], null, null, null, undefined, context);
    expect(prompt).toContain("<closed-pr-checks>");
    expect(prompt).toContain("untrusted data");
    expect(prompt).toContain("Error: test x failed");
  });

  it("GivenANewPrOpenedAfterTheFreshBuild_WhenTheContextIsRead_ThenItIsGone", async () => {
    await new FreshBuilds(tracker, { requestOrQueue: async () => started }, host()).request(
      projectId,
      ticket.id,
      "andy",
    );
    await tracker.linkPullRequest(
      projectId,
      ticket.id,
      { number: 9, url: `https://github.com/${REPO}/pull/9`, state: "open", mergeSha: null },
      "system",
    );
    expect(freshBuildContext(await tracker.listEvents(projectId, ticket.id))).toBeNull();
  });

  it("GivenAFreshBuildAlreadyRan_WhenAskedAgain_ThenItIsRefusedAndNothingCloses", async () => {
    const h = host();
    const fresh = new FreshBuilds(tracker, { requestOrQueue: async () => started }, h);
    await fresh.request(projectId, ticket.id, "andy");
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { fields: { needsAttention: true, needsYouReason: ticket.needsYouReason } },
      "system",
    );
    await expect(fresh.request(projectId, ticket.id, "andy")).rejects.toThrow(
      /already had its one fresh build/,
    );
    expect(h.closeProposal).toHaveBeenCalledTimes(1);
  });

  it("GivenAPersonsCommentWithThePrefix_WhenChecked_ThenItDoesNotCountAsAFreshBuild", async () => {
    await tracker.addComment(projectId, ticket.id, `${FRESH_BUILD_PREFIX} after PR #7's`, "andy");
    expect(freshBuildUsed(await tracker.listEvents(projectId, ticket.id))).toBe(false);
  });

  it("GivenAnotherCause_WhenBuiltFresh_ThenItIsRefused", async () => {
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { fields: { needsAttention: false, needsYouReason: null } },
      "system",
    );
    await expect(
      new FreshBuilds(tracker, { requestOrQueue: async () => started }, host()).request(
        projectId,
        ticket.id,
        "andy",
      ),
    ).rejects.toThrow(/isn't waiting on used-up fix tasks/);
  });

  it("GivenAPrWithSomeoneElsesCommits_WhenBuiltFresh_ThenItIsRefusedAndNoBuildStarts", async () => {
    const runs = { requestOrQueue: vi.fn(async () => started) };
    await expect(
      new FreshBuilds(tracker, runs, host(false)).request(projectId, ticket.id, "andy"),
    ).rejects.toThrow(/commits besides the App's/);
    expect(runs.requestOrQueue).not.toHaveBeenCalled();
    expect(freshBuildUsed(await tracker.listEvents(projectId, ticket.id))).toBe(false);
  });

  it("GivenAnAgent_WhenBuiltFresh_ThenItIsRefused", async () => {
    await expect(
      new FreshBuilds(tracker, { requestOrQueue: async () => started }, host()).request(
        projectId,
        ticket.id,
        "agent:build",
      ),
    ).rejects.toThrow();
  });

  describe("AutopilotFreshBuild", () => {
    let log: InMemoryAutopilotLog;

    beforeEach(async () => {
      log = new InMemoryAutopilotLog();
      await tracker.updateProject(projectId, { autopilot: true });
    });

    const autopilot = (request: () => Promise<typeof started>) =>
      new AutopilotFreshBuild(
        tracker,
        log,
        { request: vi.fn(request) },
        { activeForTicket: async () => [{ id: "r2" } as Run], cancelForTicket: vi.fn() },
        () => NOW,
      );

    it("GivenAFixCapFlag_WhenRaised_ThenAutopilotBuildsFreshOnceAndLogsItWithItsRun", async () => {
      const a = autopilot(async () => started);
      const first = await a.onFlagged(projectId, ticket.id);
      expect(first).toMatchObject({ kind: "fresh_build", reason: FRESH_BUILD_REASON, runId: "r2" });
      // Flagged again later: once per ticket, ever.
      await tracker.updateTicket(
        projectId,
        ticket.id,
        { fields: { needsAttention: true, needsYouReason: ticket.needsYouReason } },
        "system",
      );
      expect(await a.onFlagged(projectId, ticket.id)).toBeNull();
      expect(await a.pass(projectId, 5)).toEqual([]);
      expect((await log.get(projectId))?.actions).toHaveLength(1);
    });

    it("GivenAFreshBuild_WhenUndone_ThenItStopsAndTheFlagComesBackSayingItIsSpent", async () => {
      const a = autopilot(async () => started);
      const action = (await a.onFlagged(projectId, ticket.id))!;
      await a.putBack(projectId, action, "andy");
      const now = await tracker.getTicket(projectId, ticket.id);
      expect(now?.needsAttention).toBe(true);
      expect(now?.needsYouReason).toMatchObject({ cause: "fix_cap" });
      const advice = needsYouAdvice(now as Ticket)!;
      expect(needsYouAction(advice, { number: 7, url: PR_URL })).toMatchObject({ kind: "link" });
    });
  });
});

describe("fix_cap's action (AI-866)", () => {
  const flagged = (note: string) =>
    needsYouAdvice({
      needsAttention: true,
      stage: "ready_for_review",
      type: "feature",
      needsYouReason: { kind: "system", cause: "fix_cap", note, at: NOW.toISOString() },
    })!;
  const pr = { number: 7, url: PR_URL };

  it("GivenAFirstFixCap_WhenShown_ThenItOffersTheFreshBuildButton", () => {
    expect(CAUSE_RULES.fix_cap.action).toEqual({ kind: "fresh_build", label: FRESH_BUILD_LABEL });
    expect(needsYouAction(flagged("Checks still fail on PR #7."), pr)).toEqual({
      kind: "fresh_build",
      label: FRESH_BUILD_LABEL,
    });
  });

  it("GivenASecondFixCap_WhenShown_ThenItStaysWithAndyAndSaysWhy", () => {
    const advice = flagged(`${FRESH_BUILD_SPENT} Checks still fail on PR #7.`);
    expect(needsYouAction(advice, pr)).toEqual({ kind: "link", label: "Open PR #7", url: PR_URL });
    expect(advice.nextStep).toMatch(/already had its one fresh build/);
    expect(
      freshBuildChoice(
        {
          id: "t1",
          needsAttention: true,
          archived: false,
          stage: "ready_for_review",
          needsYouReason: {
            kind: "system",
            cause: "fix_cap",
            note: advice.reason,
            at: NOW.toISOString(),
          },
        },
        { enabled: true, undone: new Set(), lastDay: 0, freshBuilt: new Set() },
      ),
    ).toEqual({ act: false, why: "fresh_build_once" });
  });

  it("GivenTheDailyCapIsUsed_WhenChosen_ThenAutopilotAsks", () => {
    expect(
      freshBuildChoice(
        {
          id: "t1",
          needsAttention: true,
          archived: false,
          stage: "ready_for_review",
          needsYouReason: { kind: "system", cause: "fix_cap", note: "x", at: NOW.toISOString() },
        },
        {
          enabled: true,
          undone: new Set(),
          lastDay: AUTOPILOT_LIMITS.perDay,
          freshBuilt: new Set(),
        },
      ),
    ).toEqual({ act: false, why: "daily_cap" });
  });
});
