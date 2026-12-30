import type { Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { nextUp } from "./next-up";
import { rankReady } from "./ready-list";
import { isUrgent, urgentFirst } from "./urgent";

const NOW = new Date("2026-12-23T12:00:00.000Z");

const ticket = (n: number, over: Partial<Ticket> = {}): Ticket =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    body: "Andy can't see it.",
    acceptanceCriteria: ["The system shall show it."],
    assumptions: [],
    size: "S",
    sizeReason: "one screen",
    stage: "ready",
    rank: String(n).padStart(10, "0"),
    archived: false,
    needsAttention: false,
    blockedBy: [],
    touches: [`areas/${n}/x*.ts`],
    overrides: {},
    parentId: null,
    milestoneId: null,
    urgent: false,
    risk: null,
    riskReason: null,
    confidence: null,
    confidenceReason: null,
    productImpact: null,
    productImpactReason: null,
    architectureImpact: null,
    architectureImpactReason: null,
    updatedAt: NOW.toISOString(),
    ...over,
  }) as Ticket;

const project = {
  id: "ai",
  key: "AI",
  autoBuild: true,
  buildEnabled: true,
  paused: false,
  runsAtOnce: 1,
  defaultWorker: "agent" as const,
  autoBuildMaxSize: null,
};

const dryRun = (tickets: Ticket[]) =>
  nextUp({
    project,
    tickets,
    openQuestions: new Map(),
    activeRuns: [],
    ticketRuns: new Map(),
    milestoneHolds: new Map(),
    facts: { canDispatch: true, globalActive: 0, quotaLevel: "ok" },
    now: NOW,
  });

describe("urgentFirst (AI-1151)", () => {
  it("GivenMixedTickets_WhenOrdered_ThenUrgentOnesComeFirstAndEachGroupKeepsItsOrder", () => {
    const items = [
      { key: "a", urgent: false },
      { key: "b", urgent: true },
      { key: "c" },
      { key: "d", urgent: true },
    ];
    expect(urgentFirst(items, (i) => i).map((i) => i.key)).toEqual(["b", "d", "a", "c"]);
  });

  it("GivenAnOlderDocumentWithoutTheField_WhenAsked_ThenItIsNotUrgent", () => {
    expect(isUrgent({})).toBe(false);
  });
});

describe("the Ready list and the dispatcher's dry run (AI-1151)", () => {
  it("GivenAnUrgentTicketBelowOthers_WhenTheReadyListIsRead_ThenItIsFirstAndMarked", () => {
    const list = rankReady([ticket(1), ticket(2, { urgent: true })], {});
    expect(list.tickets.map((t) => [t.key, t.urgent])).toEqual([
      ["AI-2", true],
      ["AI-1", false],
    ]);
  });

  it("GivenAnUrgentTicketThatCanStart_WhenDryRun_ThenItStartsBeforeTheTopTicket", () => {
    const r = dryRun([ticket(1), ticket(2, { urgent: true })]);
    expect(r.items.map((i) => [i.ticketKey, i.status, i.urgent ?? false])).toEqual([
      ["AI-2", "starts_now", true],
      ["AI-1", "next", false],
    ]);
  });

  it("GivenAnUrgentTicketWithAnOpenBlocker_WhenDryRun_ThenItSaysWhatItWaitsOn", () => {
    const blocker = ticket(9, { stage: "in_progress" });
    const r = dryRun([ticket(1), ticket(2, { urgent: true, blockedBy: ["t9"] }), blocker]);
    expect(r.items[0]).toMatchObject({ ticketKey: "AI-2", status: "skipped", urgent: true });
    expect(r.items[0]!.reason).toContain("Blocked by AI-9: Ticket 9");
    expect(r.items[1]).toMatchObject({ ticketKey: "AI-1", status: "starts_now" });
  });

  it("GivenAnUrgentTicketWhoseFilesOverlapARunningBuild_WhenDryRun_ThenItSaysSo", () => {
    const busy = ticket(3, { stage: "in_progress", touches: ["areas/2/x*.ts"] });
    const r = nextUp({
      project: { ...project, runsAtOnce: 3 },
      tickets: [ticket(1), ticket(2, { urgent: true }), busy],
      openQuestions: new Map(),
      activeRuns: [
        {
          id: "r3",
          ticketId: "t3",
          step: "build",
          status: "running",
          touches: ["areas/2/x*.ts"],
          deadline: null,
          createdAt: NOW.toISOString(),
        } as never,
      ],
      ticketRuns: new Map(),
      milestoneHolds: new Map(),
      facts: { canDispatch: true, globalActive: 0, quotaLevel: "ok" },
      now: NOW,
    });
    expect(r.items[0]).toMatchObject({ ticketKey: "AI-2", status: "skipped", urgent: true });
    expect(r.items[0]!.reason).toContain("Its files overlap AI-3");
  });

  it("GivenTheDialIsFull_WhenDryRun_ThenTheUrgentTicketIsNextAndTheIdleLineNamesTheCap", () => {
    const r = nextUp({
      project,
      tickets: [ticket(1), ticket(2, { urgent: true })],
      openQuestions: new Map(),
      activeRuns: [
        {
          id: "r9",
          ticketId: "t9",
          step: "build",
          status: "running",
          touches: ["areas/9/x*.ts"],
          deadline: null,
          createdAt: NOW.toISOString(),
        } as never,
      ],
      ticketRuns: new Map(),
      milestoneHolds: new Map(),
      facts: { canDispatch: true, globalActive: 1, quotaLevel: "ok" },
      now: NOW,
    });
    expect(r.items[0]).toMatchObject({ ticketKey: "AI-2", status: "next", urgent: true });
    expect(r.idle).toContain("at the project's dial");
  });
});
