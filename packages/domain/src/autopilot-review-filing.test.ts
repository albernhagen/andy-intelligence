import {
  InMemoryAutopilotLog,
  InMemorySystemReviewStore,
  InMemoryWorkTracker,
  type SystemReviewFinding,
  type SystemReviewRun,
  type Ticket,
} from "@andy/contracts";
import { systemReviewRun, systemReviewSummary } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AutopilotReviewFiling,
  REVIEW_FILINGS_PER_WEEK,
  fileableFindings,
} from "./autopilot-review-filing";
import { openTicketWithSubject } from "./review-deferrals";
import { SystemReviewsPage } from "./system-reviews-page";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const finding = (id: string, severity: SystemReviewFinding["severity"], title = `Title ${id}`) =>
  ({ id, severity, title, evidence: "", status: "open", ticketKey: null, reason: null }) as const;
const weekly = (findings: SystemReviewFinding[], over: Partial<SystemReviewRun> = {}) =>
  systemReviewRun({
    id: "weekly-design-2026-12-07",
    projectId: "ai",
    type: "design",
    source: { kind: "weekly_review", week: "2026-12-07", runId: null },
    findings,
    findingsTotal: findings.length,
    ...over,
  });

describe("fileableFindings", () => {
  it("GivenMixedSeverities_WhenListed_ThenOnlyOpenHighAndCriticalCriticalFirst", () => {
    const run = weekly([
      finding("a", "high"),
      finding("b", "medium"),
      finding("c", "critical"),
      { ...finding("d", "high"), status: "dismissed" },
    ]);
    expect(fileableFindings(run).map((f) => f.id)).toEqual(["c", "a"]);
  });

  it("GivenANonWeeklyRun_WhenListed_ThenNothing", () => {
    expect(fileableFindings(systemReviewRun({ findings: [finding("a", "high")] }))).toEqual([]);
  });
});

describe("openTicketWithSubject", () => {
  const t = (title: string, stage: Ticket["stage"] = "backlog", archived = false) => ({
    key: "AI-1",
    title,
    stage,
    archived,
  });
  it("GivenTheSameTitleOpen_WhenMatched_ThenItIsFoundIgnoringCase", () => {
    expect(openTicketWithSubject("Fix  the Thing.", [t("fix the thing")])?.key).toBe("AI-1");
  });
  it("GivenAReviewPrefix_WhenMatched_ThenOnlyTheSubjectCounts", () => {
    expect(
      openTicketWithSubject("Design review: Fix the thing", [t("Review follow-up: fix the thing")]),
    ).toBeTruthy();
  });
  it("GivenACutTitle_WhenTheFullTitleStartsWithIt_ThenItMatches", () => {
    const long = "A finding title long enough that the follow-up filer had to cut it short here";
    expect(
      openTicketWithSubject(long, [t(`Review follow-up: ${long.slice(0, 50)}…`)]),
    ).toBeTruthy();
    expect(openTicketWithSubject("Fix the thing", [t("Review follow-up: Fix…")])).toBeNull();
  });
  it.each([["done"], ["cancelled"]] as const)("GivenA%sTicket_WhenMatched_ThenNull", (stage) => {
    expect(openTicketWithSubject("x", [t("x", stage)])).toBeNull();
  });
  it("GivenAnArchivedTicket_WhenMatched_ThenNull", () => {
    expect(openTicketWithSubject("x", [t("x", "backlog", true)])).toBeNull();
  });
});

describe("AutopilotReviewFiling (AI-943)", () => {
  let tracker: InMemoryWorkTracker;
  let store: InMemoryAutopilotLog;
  let reviews: InMemorySystemReviewStore;
  let filing: AutopilotReviewFiling;
  let tickets: TicketService;
  let n: number;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    await tracker.updateProject("ai", { autopilot: true });
    store = new InMemoryAutopilotLog();
    reviews = new InMemorySystemReviewStore();
    tickets = new TicketService(tracker);
    n = 0;
    filing = new AutopilotReviewFiling({
      tracker,
      store,
      reviews,
      page: new SystemReviewsPage(reviews, tracker, tickets, () => NOW),
      tickets,
      now: () => NOW,
      newId: () => `a${++n}`,
    });
  });

  const logged = async () => (await store.get("ai"))?.actions ?? [];

  it("GivenAHighFinding_WhenTheRunLands_ThenAnIdeasTicketIsFiledAndTheFindingTicketed", async () => {
    const run = await reviews.put(weekly([finding("f1", "high"), finding("f2", "medium")]));
    const done = await filing.onRun(run);
    expect(done).toHaveLength(1);
    const [ticket] = await tracker.listTickets("ai");
    expect(ticket).toMatchObject({ title: "Design review: Title f1", stage: "backlog" });
    const stored = await reviews.get("ai", run.id);
    expect(stored?.findings.map((f) => [f.id, f.status, f.ticketKey])).toEqual([
      ["f1", "ticketed", ticket!.key],
      ["f2", "open", null],
    ]);
    expect((await logged())[0]).toMatchObject({
      kind: "file_review_ticket",
      subject: { type: "ticket", id: ticket!.id },
      restore: { finding: { runId: run.id, findingId: "f1" } },
    });
  });

  it("GivenAutopilotIsOff_WhenTheRunLands_ThenNothingIsFiled", async () => {
    await tracker.updateProject("ai", { autopilot: false });
    const run = await reviews.put(weekly([finding("f1", "critical")]));
    expect(await filing.onRun(run)).toEqual([]);
    expect(await tracker.listTickets("ai")).toHaveLength(0);
  });

  it("GivenASummary_WhenItLands_ThenItsNextTicketsAreFiledInIdeas", async () => {
    const done = await filing.onSummary(
      systemReviewSummary({
        projectId: "ai",
        nextTickets: [
          { title: "Fix the inbox contrast", why: "Closes the design finding." },
          { title: "Trim the bundle", why: "It grew." },
        ],
      }),
    );
    expect(done).toHaveLength(2);
    expect((await tracker.listTickets("ai")).map((t) => t.title).sort()).toEqual([
      "Fix the inbox contrast",
      "Trim the bundle",
    ]);
  });

  it("GivenAnOpenTicketWithTheTitle_WhenFiling_ThenItIsSkipped", async () => {
    await tracker.createTicket("ai", { title: "Fix the inbox contrast" }, "andy");
    const done = await filing.onSummary(
      systemReviewSummary({
        projectId: "ai",
        nextTickets: [{ title: "fix the inbox contrast", why: "x" }],
      }),
    );
    expect(done).toEqual([]);
    expect(await tracker.listTickets("ai")).toHaveLength(1);
  });

  describe("subjects (AI-1414)", () => {
    const SENTENCE =
      "ADR-0139 says reviews run on every push, but the review workflow skips draft pull requests";
    const logs = () => vi.mocked(console.log).mock.calls.map((c) => String(c[0]));

    it("GivenThreeFindingsForTheSameAdr0139Sentence_WhenTheRunLands_ThenOneTicketIsFiled", async () => {
      const run = await reviews.put(
        weekly([
          finding("f409", "high", SENTENCE),
          finding("f410", "high", `${SENTENCE.toUpperCase()}.`),
          finding("f411", "critical", `  ${SENTENCE}`),
        ]),
      );
      expect(await filing.onRun(run)).toHaveLength(1);
      const [ticket, ...rest] = await tracker.listTickets("ai");
      expect(rest).toEqual([]);
      expect(logs().filter((l) => l.includes(`"match":"${ticket!.key}"`))).toHaveLength(2);
    });

    it("GivenAnOpenReviewFollowUpWithTheSubject_WhenTheRunLands_ThenItIsSkippedAndLogged", async () => {
      // The deferral filer cuts its titles at 90 characters.
      const open = await tracker.createTicket(
        "ai",
        { title: `Review follow-up: ${SENTENCE}`.slice(0, 89) + "…" },
        "andy",
      );
      const run = await reviews.put(weekly([finding("f1", "high", SENTENCE)]));
      expect(await filing.onRun(run)).toEqual([]);
      expect(await tracker.listTickets("ai")).toHaveLength(1);
      expect(logs().some((l) => l.includes(`"match":"${open.key}"`))).toBe(true);
    });

    it("GivenTheFirstCandidatesTicketFailsToBeMade_WhenTheRunLands_ThenTheNextWithItsSubjectIsFiled", async () => {
      const create = tracker.createTicket.bind(tracker);
      vi.spyOn(tracker, "createTicket")
        .mockRejectedValueOnce(new Error("tracker down"))
        .mockImplementation(create);
      const run = await reviews.put(
        weekly([finding("f1", "high", SENTENCE), finding("f2", "high", `${SENTENCE}.`)]),
      );
      expect(await filing.onRun(run)).toHaveLength(1);
      expect(await tracker.listTickets("ai")).toHaveLength(1);
      expect(logs().some((l) => l.includes('"match":null'))).toBe(false);
    });

    it.each([["done"], ["cancelled"]] as const)(
      "GivenOnlyA%sTicketWithTheSubject_WhenTheRunLands_ThenItIsFiled",
      async (stage) => {
        const old = await tracker.createTicket(
          "ai",
          { title: `Review follow-up: ${SENTENCE}` },
          "andy",
        );
        await tracker.updateTicket(
          "ai",
          old.id,
          { stage: { to: stage, forced: true, reason: null } },
          "andy",
        );
        const run = await reviews.put(weekly([finding("f1", "high", SENTENCE)]));
        expect(await filing.onRun(run)).toHaveLength(1);
      },
    );
  });

  it("GivenMoreThanTheWeeklyCap_WhenFiling_ThenOnlyTheCapIsFiled", async () => {
    const many = Array.from({ length: 8 }, (_, i) => finding(`f${i}`, "high"));
    const run = await reviews.put(weekly(many));
    expect(await filing.onRun(run)).toHaveLength(REVIEW_FILINGS_PER_WEEK);
    const later = await filing.onSummary(
      systemReviewSummary({ projectId: "ai", nextTickets: [{ title: "More", why: "x" }] }),
    );
    expect(later).toEqual([]);
    expect(await tracker.listTickets("ai")).toHaveLength(5);
  });

  it("GivenAFiling_WhenUndone_ThenTheTicketIsCancelledAndTheFindingOpensAgain", async () => {
    const run = await reviews.put(weekly([finding("f1", "high")]));
    const [action] = await filing.onRun(run);
    await filing.putBack("ai", action!, "user:uid-1");
    const [ticket] = await tracker.listTickets("ai");
    expect(ticket!.stage).toBe("cancelled");
    const f = (await reviews.get("ai", run.id))!.findings[0]!;
    expect(f).toMatchObject({ status: "open", ticketKey: null, decidedAt: null });
    // Autopilot leaves the reopened finding to Andy.
    expect(await filing.onRun((await reviews.get("ai", run.id))!)).toEqual([]);
  });

  it("GivenASlotLoggedWithoutATicket_WhenUndone_ThenTheFindingOpensAgainAndNothingThrows", async () => {
    const run = await reviews.put(weekly([finding("f1", "high")]));
    const [action] = await filing.onRun(run);
    // As left by a crash after the slot was taken: the subject id is still the project id.
    const orphan = { ...action!, subject: { ...action!.subject, id: "ai" } };
    await filing.putBack("ai", orphan, "user:uid-1");
    const f = (await reviews.get("ai", run.id))!.findings[0]!;
    expect(f).toMatchObject({ status: "open", ticketKey: null });
  });

  it("GivenTheTicketLeftIdeas_WhenUndone_ThenRefused", async () => {
    const run = await reviews.put(weekly([finding("f1", "high")]));
    const [action] = await filing.onRun(run);
    const [ticket] = await tracker.listTickets("ai");
    await tracker.updateTicket(
      "ai",
      ticket!.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    await expect(filing.putBack("ai", action!, "user:uid-1")).rejects.toThrow(/left Ideas/);
  });
});
