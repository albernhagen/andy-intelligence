import {
  InMemoryAutopilotLog,
  InMemoryCodeHost,
  InMemoryWorkTracker,
  fakeReopen,
  type AutopilotAction,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_LIMITS } from "./autopilot";
import {
  AutopilotUnownedClose,
  UNOWNED_CLOSE_COMMENT,
  UNOWNED_REOPEN_COMMENT,
  unownedCloseChoice,
} from "./autopilot-unowned";
import { whyContext, whyYouReason } from "./autopilot-why";
import { systemReasonOf } from "./needs-you-reason";
import { ownerTicket } from "./unowned-prs";
import { unownedNote, type UnownedRecommendation } from "./unowned-recommend";

const NOW = new Date("2026-12-30T12:00:00.000Z");
const REPO = "acme/app";
const HEAD = "a".repeat(40);
const ANDY = "user:andy-uid";

const flagOf = (r: UnownedRecommendation) =>
  systemReasonOf(
    "pr_unowned",
    unownedNote(
      "Needs you: PR #12 in acme/app, opened by the App, has been open over a day and no ticket owns it. It conflicts with main; the App opens a fresh one from the latest main.",
      r,
    ),
    NOW,
  );

describe("AutopilotUnownedClose (AI-1413)", () => {
  let tracker: InMemoryWorkTracker;
  let log: InMemoryAutopilotLog;
  let host: InMemoryCodeHost;
  let projectId: string;
  let ticket: Ticket;
  let a: AutopilotUnownedClose;

  const flag = async (r: UnownedRecommendation) =>
    (ticket = await tracker.updateTicket(
      projectId,
      ticket.id,
      { fields: { needsAttention: true, needsYouReason: flagOf(r) } },
      "system",
    ));

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    log = new InMemoryAutopilotLog();
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.pullRequests.set(12, {
      pullRequest: {
        number: 12,
        state: "open",
        draft: false,
        title: "x",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "agent-rules/x",
        headSha: HEAD,
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/12`,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    projectId = (await tracker.createProject({ name: "App", key: "APP", repos: [REPO] })).id;
    await tracker.updateProject(projectId, { autopilot: true });
    const owner = ownerTicket(
      REPO,
      {
        number: 12,
        url: `https://github.com/${REPO}/pull/12`,
        headRef: "agent-rules/x",
        headSha: HEAD,
        draft: false,
        fromFork: false,
        bodyFirstLine: "",
        title: "x",
        author: "andy-intelligence[bot]",
        authorKind: "app",
        createdAt: NOW.toISOString(),
      },
      "app",
    );
    const t = await tracker.createTicket(projectId, owner, "system");
    ticket = await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "system",
    );
    await flag("close");
    a = new AutopilotUnownedClose(tracker, log, host, () => NOW);
  });

  it("GivenANoteRecommendingClose_WhenAPassRuns_ThenThePrClosesTheTicketCancelsAndTheActionIsLoggedWithItsLink", async () => {
    const [action] = await a.pass(projectId, 5);
    expect(action).toMatchObject({
      kind: "close_unowned_pr",
      subject: { type: "ticket", id: ticket.id },
      pullRequest: { number: 12, url: `https://github.com/${REPO}/pull/12` },
      restore: { stage: "ready_for_review" },
    });
    expect((await host.getPullRequest(REPO, 12))?.state).toBe("closed");
    expect(host.closedWithComment).toEqual([
      { fullName: REPO, number: 12, comment: UNOWNED_CLOSE_COMMENT },
    ]);
    const after = await tracker.getTicket(projectId, ticket.id);
    expect(after).toMatchObject({ stage: "cancelled", needsAttention: false });
    expect((await log.get(projectId))?.actions).toHaveLength(1);
    // Nothing left to act on: a second pass takes nothing.
    expect(await a.pass(projectId, 5)).toEqual([]);
  });

  it.each(["merge", "review_merge", "rebase", "merge_main", "rerun", "fix"] as const)(
    "GivenANoteRecommending%s_WhenAPassRuns_ThenItStaysAndys",
    async (r) => {
      await flag(r);
      expect(await a.pass(projectId, 5)).toEqual([]);
      expect((await host.getPullRequest(REPO, 12))?.state).toBe("open");
      expect((await tracker.getTicket(projectId, ticket.id))?.stage).toBe("ready_for_review");
    },
  );

  it("GivenTheDailyCapIsUsed_WhenAPassRuns_ThenTheRowStaysWithTheDailyCapReason", async () => {
    const at = new Date(NOW.getTime() - 60_000).toISOString();
    await log.update(projectId, () => ({
      state: {
        actions: Array.from({ length: AUTOPILOT_LIMITS.perDay }, (_, i) => ({
          id: `x${i}`,
          projectId,
          kind: "restart_task" as const,
          subject: { type: "ticket" as const, id: `t${i}`, title: "T" },
          reason: "r",
          at,
          pullRequest: null,
          undoneAt: null,
          undoneBy: null,
        })),
      },
      result: null,
    }));
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect((await host.getPullRequest(REPO, 12))?.state).toBe("open");
    const ctx = whyContext(true, await log.get(projectId), NOW);
    expect(whyYouReason({ type: "ticket", ticket, openQuestions: 0 }, ctx)).toBe("daily_cap");
  });

  it("GivenTheHostRefusesTheClose_WhenAPassRuns_ThenTheSlotIsGivenBack", async () => {
    host.failClose = new Error("502");
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect((await log.get(projectId))?.actions ?? []).toEqual([]);
    expect((await tracker.getTicket(projectId, ticket.id))?.stage).toBe("ready_for_review");
  });

  it("GivenAutopilotIsOff_WhenAPassRuns_ThenNothingCloses", async () => {
    await tracker.updateProject(projectId, { autopilot: false });
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect((await host.getPullRequest(REPO, 12))?.state).toBe("open");
  });

  describe("Undo", () => {
    let action: AutopilotAction;
    beforeEach(async () => {
      [action] = (await a.pass(projectId, 5)) as [AutopilotAction];
    });

    it("GivenAClosedPr_WhenUndone_ThenThePrReopensAndTheTicketIsBackWithItsFlag", async () => {
      await a.putBack(projectId, action, ANDY);
      expect((await host.getPullRequest(REPO, 12))?.state).toBe("open");
      expect(fakeReopen(host).reopened).toEqual([
        { fullName: REPO, number: 12, comment: UNOWNED_REOPEN_COMMENT },
      ]);
      const back = await tracker.getTicket(projectId, ticket.id);
      expect(back).toMatchObject({
        stage: "ready_for_review",
        needsAttention: true,
        needsYouReason: { cause: "pr_unowned" },
      });
    });

    it("GivenTheBranchWasDeleted_WhenUndone_ThenRefusedWithTheReason", async () => {
      fakeReopen(host).branchGone.add(12);
      await expect(a.putBack(projectId, action, ANDY)).rejects.toThrow(/branch was deleted/);
      expect((await tracker.getTicket(projectId, ticket.id))?.stage).toBe("cancelled");
    });

    it("GivenThePrMergedSince_WhenUndone_ThenRefusedWithTheReason", async () => {
      host.pullRequests.get(12)!.pullRequest.state = "merged";
      await expect(a.putBack(projectId, action, ANDY)).rejects.toThrow(/merged/);
    });

    it("GivenAnUndoneTicketFlaggedAgain_WhenAPassRuns_ThenItIsLeftForAndy", async () => {
      await a.putBack(projectId, action, ANDY);
      await log.update(projectId, (s) => ({
        state: {
          actions: (s?.actions ?? []).map((x) => ({
            ...x,
            undoneAt: NOW.toISOString(),
            undoneBy: ANDY,
          })),
        },
        result: null,
      }));
      expect(await a.pass(projectId, 5)).toEqual([]);
      expect((await host.getPullRequest(REPO, 12))?.state).toBe("open");
    });
  });
});

describe("unownedCloseChoice (AI-1413)", () => {
  const ctx = { enabled: true, undone: new Set<string>(), lastDay: 0 };
  const t = (r: UnownedRecommendation) => ({
    id: "t1",
    needsAttention: true,
    archived: false,
    needsYouReason: flagOf(r),
  });

  it("GivenEachRecommendation_WhenChosen_ThenOnlyCloseActs", () => {
    expect(unownedCloseChoice(t("close"), ctx)).toMatchObject({
      act: true,
      kind: "close_unowned_pr",
    });
    expect(unownedCloseChoice(t("merge"), ctx)).toEqual({ act: false, why: "merge_mode" });
    expect(unownedCloseChoice(t("review_merge"), ctx)).toEqual({ act: false, why: "kept_path" });
    expect(unownedCloseChoice(t("rebase"), ctx)).toEqual({ act: false, why: "no_rule" });
    expect(unownedCloseChoice(t("close"), { ...ctx, enabled: false })).toEqual({
      act: false,
      why: "off",
    });
    expect(unownedCloseChoice({ ...t("close"), needsYouReason: null }, ctx)).toBeNull();
  });
});
