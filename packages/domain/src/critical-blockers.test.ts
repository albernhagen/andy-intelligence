import { describe, expect, it } from "vitest";
import type { QuotaStatus, Ticket } from "@andy/contracts";
import {
  criticalBlockers,
  HALTING_CAUSES,
  haltingCauseOf,
  isHaltingMerge,
  repoOfPrUrl,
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
    expect(isHaltingMerge({ ticketTitle: "Fix main: ci is red" })).toBe(true);
    expect(isHaltingMerge({ ticketTitle: "Fix the main menu" })).toBe(false);
    expect(repoOfPrUrl("https://github.com/Acme/App/pull/3")).toBe("acme/app");
    expect(repoOfPrUrl("https://example.com/x")).toBeNull();
  });
});
