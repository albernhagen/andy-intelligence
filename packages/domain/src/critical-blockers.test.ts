import { describe, expect, it } from "vitest";
import type { LadderRung, QuotaStatus, Stall, Ticket } from "@andy/contracts";
import {
  criticalBlockers,
  HALTING_CAUSES,
  haltingCauseOf,
  isHaltingMerge,
  projectStalls,
  repoOfPrUrl,
  withoutCovered,
} from "./critical-blockers";
import type { MergeHold } from "./merge-holds";

const hold = (over: Partial<MergeHold> = {}): MergeHold => ({
  repo: "Acme/App",
  since: "2026-12-13T10:00:00.000Z",
  checks: ["ci"],
  waiting: 2,
  raised: true,
  sha: "abc1234",
  ...over,
});
const held = (h: MergeHold, projectId = "ai") => ({
  projectId,
  hold: h,
  checksUrl: `https://github.com/${h.repo}/commit/${h.sha}`,
});
const quota = (
  level: QuotaStatus["level"],
): Pick<QuotaStatus, "level" | "pausePct" | "windows"> => ({
  level,
  pausePct: 80,
  windows: [
    {
      window: "weekly",
      freshness: "fresh",
      level,
      usedPct: 85,
      resetsAt: "2026-12-14T00:00:00.000Z",
      takenAt: null,
      source: null,
    },
  ],
});

// AI-901: blockers that stop all work, from one list of causes.
describe("critical blockers", () => {
  it("GivenEveryCause_WhenRead_ThenEachSaysWhyItStopsAllWork", () => {
    for (const rule of Object.values(HALTING_CAUSES)) {
      expect(rule.title.length).toBeGreaterThan(0);
      expect(rule.why).toMatch(/\.$/);
    }
  });

  it("GivenARepoHeldPastTheCap_WhenRead_ThenOneRowLinkingItsChecks", () => {
    const rows = criticalBlockers({ holds: [held(hold())], merges: [], quota: quota("ok") });
    expect(rows).toEqual([
      expect.objectContaining({
        id: "main_red:acme/app",
        cause: "main_red",
        projectId: "ai",
        title: "Default branch is red: Acme/App",
        why: HALTING_CAUSES.main_red.why,
        detail: "Failing: ci. 2 PRs wait to merge.",
        href: "https://github.com/Acme/App/commit/abc1234",
        since: "2026-12-13T10:00:00.000Z",
      }),
    ]);
  });

  it("GivenAHoldNotYetPastTheCap_WhenRead_ThenNoRow", () => {
    const rows = criticalBlockers({
      holds: [held(hold({ raised: false }))],
      merges: [],
      quota: null,
    });
    expect(rows).toEqual([]);
  });

  it("GivenTheFixPrWaitsForAndy_WhenRead_ThenThePrIsTheRowNotTheRepo", () => {
    const merges = [
      { ticketTitle: "Fix main: ci is red", prUrl: "https://github.com/acme/app/pull/12" },
    ];
    expect(criticalBlockers({ holds: [held(hold())], merges, quota: null })).toEqual([]);
  });

  it("GivenTheSameRepoInTwoProjects_WhenRead_ThenOneRow", () => {
    const rows = criticalBlockers({
      holds: [held(hold()), held(hold(), "ops")],
      merges: [],
      quota: null,
    });
    expect(rows).toHaveLength(1);
  });

  it("GivenQuotaAtPause_WhenRead_ThenAGlobalRowWithItsReset", () => {
    const [row] = criticalBlockers({ holds: [], merges: [], quota: quota("pause") });
    expect(row).toMatchObject({ id: "quota_paused", projectId: null, cause: "quota_paused" });
    expect(row!.detail).toMatch(/resets at 2026-12-14T00:00:00.000Z/);
    expect(criticalBlockers({ holds: [], merges: [], quota: quota("warn") })).toEqual([]);
  });

  it("GivenGitHubsLimitUsedUp_WhenRead_ThenAGlobalRowFirstWithItsReset", () => {
    const rows = criticalBlockers({
      holds: [],
      merges: [],
      quota: quota("pause"),
      gitHubLimitedUntil: "2026-12-13T17:00:26.000Z",
    });
    expect(rows.map((r) => r.cause)).toEqual(["github_limited", "quota_paused"]);
    expect(rows[0]).toMatchObject({ id: "github_limited", projectId: null });
    expect(rows[0]!.detail).toMatch(/resets at 17:00 UTC/);
    expect(rows[0]!.href).toMatch(/^https:\/\/docs\.github\.com\//);
    expect(
      criticalBlockers({ holds: [], merges: [], quota: null, gitHubLimitedUntil: null }),
    ).toEqual([]);
  });

  it("GivenTicketsAndMerges_WhenAsked_ThenOnlyFixesAndHaltingCausesHalt", () => {
    const t = (over: Partial<Ticket>) =>
      ({ needsAttention: true, needsYouReason: null, stage: "ready", ...over }) as Ticket;
    const system = (cause: "main_red_fix" | "merge_hold") =>
      ({ kind: "system", cause, note: "", at: "x" }) as const;
    expect(haltingCauseOf(t({ needsYouReason: system("main_red_fix") }))).toBe("main_red_fix");
    expect(haltingCauseOf(t({ needsYouReason: system("merge_hold") }))).toBeNull();
    expect(haltingCauseOf(t({ title: "Fix deploy: build failed" }))).toBe("fix_ticket");
    expect(haltingCauseOf(t({ title: "Fix deploy: x", needsAttention: false }))).toBeNull();
    expect(haltingCauseOf(t({ title: "Fix deploy: x", archived: true }))).toBeNull();
    // AI-1460: a platform fix one ticket waits on is an ordinary row; a wide one halts.
    const platform = {
      ...system("merge_hold"),
      cause: "platform_fix",
    } as unknown as Ticket["needsYouReason"];
    const wide = "Fix platform: several tickets wait: usage limit stopped AI-2's build";
    expect(haltingCauseOf(t({ title: "Fix platform: x", needsYouReason: platform }))).toBeNull();
    expect(haltingCauseOf(t({ title: "Fix platform: x" }))).toBeNull();
    expect(haltingCauseOf(t({ title: wide, needsYouReason: platform }))).toBe("platform_fix");
    expect(haltingCauseOf(t({ title: wide }))).toBe("fix_ticket");
    expect(isHaltingMerge({ ticketTitle: "Fix platform: x" })).toBe(false);
    expect(isHaltingMerge({ ticketTitle: wide })).toBe(true);
    expect(isHaltingMerge({ ticketTitle: "Fix main: ci is red" })).toBe(true);
    expect(isHaltingMerge({ ticketTitle: "Fix the main menu" })).toBe(false);
    expect(repoOfPrUrl("https://github.com/Acme/App/pull/3")).toBe("acme/app");
    expect(repoOfPrUrl("https://example.com/x")).toBeNull();
  });
});

// AI-1066: one project stalled row once the repair ladder ran every step without moving work.
describe("project stalled row", () => {
  const at = "2026-12-23T10:00:00.000Z";
  const rung = (step: LadderRung["step"], outcome: LadderRung["outcome"]): LadderRung => ({
    step,
    outcome,
    note: "n",
    at,
  });
  const fullLadder: LadderRung[] = [
    rung("update_from_main", "skipped"),
    rung("fix", "skipped"),
    rung("fresh_build", "failed"),
    rung("release_lease", "skipped"),
  ];
  const stall = (over: Partial<Stall> = {}): Stall => ({
    projectId: "ai",
    ticketId: "t1",
    ticketKey: "AI-1",
    stage: "ready_for_review",
    prNumber: 7,
    idleSince: "2026-12-23T06:00:00.000Z",
    firstSeenAt: "2026-12-23T08:00:00.000Z",
    lastSeenAt: at,
    blocked: [],
    open: true,
    closedAt: null,
    action: null,
    ladder: { stallSince: "2026-12-23T08:00:00.000Z", rungs: fullLadder },
    ...over,
  });
  const flagged = (id: string, cause: "fix_cap" | "stalled" | "build_cap"): Ticket =>
    ({
      id,
      projectId: "ai",
      needsAttention: true,
      needsYouReason: { kind: "system", cause, note: "Needs you: x", at },
    }) as unknown as Ticket;

  it("GivenALadderThatEndedWithoutRestartingWork_WhenRead_ThenOneRowForTheProjectWithStepsAndAction", () => {
    const rows = criticalBlockers({
      holds: [],
      merges: [],
      quota: null,
      stalls: [stall(), stall({ ticketId: "t2", ticketKey: "AI-2", ladder: null })],
    });
    expect(rows).toEqual([
      expect.objectContaining({
        id: "project_stalled:ai",
        cause: "project_stalled",
        projectId: "ai",
        why: HALTING_CAUSES.project_stalled.why,
        detail:
          "Stalled: AI-1. Tried on AI-1 (PR #7): update from main skipped, fix task skipped, fresh build failed, file lease release skipped.",
        href: "/p/ai/t/AI-1",
        linkLabel: "Open the oldest stalled ticket",
        since: at,
        covers: ["t1"],
      }),
    ]);
  });

  it("GivenALadderStillClimbingOrAStallWithNoPr_WhenRead_ThenNoRow", () => {
    const partway = stall({
      ladder: { stallSince: "2026-12-23T08:00:00.000Z", rungs: fullLadder.slice(0, 2) },
    });
    const noPr = stall({ ticketId: "t3", prNumber: null });
    const earlier = stall({
      ticketId: "t4",
      ladder: { stallSince: "2026-12-01T00:00:00.000Z", rungs: fullLadder },
    });
    expect(projectStalls([partway, noPr, earlier])).toEqual([]);
  });

  it("GivenTheStallClosed_WhenWorkRestarts_ThenTheRowClears", () => {
    expect(projectStalls([stall({ open: false, closedAt: at })])).toEqual([]);
  });

  it("GivenACoveringRow_WhenTheInboxIsRead_ThenItsFixCapAndStalledRowsHideAndOthersStay", () => {
    const [row] = projectStalls([stall(), stall({ ticketId: "t2", ticketKey: "AI-2" })]);
    const inbox = {
      questions: [],
      tickets: [flagged("t1", "fix_cap"), flagged("t2", "build_cap"), flagged("t9", "fix_cap")],
    };
    expect(withoutCovered(inbox, [row!]).tickets.map((t) => t.id)).toEqual(["t2", "t9"]);
    // Cleared: every row shows again.
    expect(withoutCovered(inbox, []).tickets).toHaveLength(3);
    expect(
      withoutCovered({ questions: [], tickets: [flagged("t1", "stalled")] }, [row!]).tickets,
    ).toEqual([]);
  });
  it("GivenAPartwayAndANoPrStallBesideAFinishedOne_WhenTheInboxIsRead_ThenTheirRowsStay", () => {
    const partway = stall({
      ticketId: "t2",
      ticketKey: "AI-2",
      ladder: { stallSince: "2026-12-23T08:00:00.000Z", rungs: fullLadder.slice(0, 2) },
    });
    const noPr = stall({ ticketId: "t3", ticketKey: "AI-3", prNumber: null });
    const [row] = projectStalls([stall(), partway, noPr]);
    expect(row).toMatchObject({ covers: ["t1"] });
    expect(row!.detail).toMatch(/^Stalled: AI-1\. /);
    const inbox = {
      questions: [],
      tickets: [flagged("t1", "stalled"), flagged("t2", "fix_cap"), flagged("t3", "stalled")],
    };
    expect(withoutCovered(inbox, [row!]).tickets.map((t) => t.id)).toEqual(["t2", "t3"]);
  });

  it("GivenMoreStalledProjectsThanTheCap_WhenRead_ThenTheQuotaRowIsKept", () => {
    const stalls = Array.from({ length: 30 }, (_, i) =>
      stall({ projectId: `p${i}`, ticketId: `t${i}`, ticketKey: `P${i}-1` }),
    );
    const rows = criticalBlockers({
      holds: [],
      merges: [],
      quota: quota("pause"),
      stalls,
      gitHubLimitedUntil: "2026-12-23T18:00:00.000Z",
    });
    expect(rows).toHaveLength(25);
    expect(rows.slice(0, 2).map((r) => r.id)).toEqual(["github_limited", "quota_paused"]);
  });
});
