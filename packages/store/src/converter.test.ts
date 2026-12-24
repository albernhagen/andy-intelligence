import type { QueryDocumentSnapshot } from "@google-cloud/firestore";
import type { Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, collections, zodConverter } from "./firestore";
import { upgrade } from "./upgrade";

const ticket: Ticket = {
  id: "t1",
  projectId: "p1",
  key: "AI-1",
  type: "feature",
  parentId: null,
  title: "Add board",
  body: "",
  acceptanceCriteria: ["WHEN a card is dropped THE SYSTEM SHALL persist its stage"],
  assumptions: [],
  stage: "backlog",
  rank: "a0",
  size: null,
  sizeReason: null,
  overrides: {},
  needsAttention: false,
  needsYouReason: null,
  dorStatus: "not_met",
  blockedBy: [],
  archived: false,
  upNextRank: null,
  upNextAt: null,
  queuedStep: null,
  queuedAt: null,
  sentBackReason: null,
  refineAssumptions: [],
  outcome: null,
  milestoneId: null,
  needsCheck: false,
  urgent: false,
  sourceTicketId: null,
  verification: null,
  postDeployCriteria: null,
  risk: null,
  riskReason: null,
  confidence: null,
  confidenceReason: null,
  productImpact: null,
  productImpactReason: null,
  architectureImpact: null,
  architectureImpactReason: null,
  outOfScope: [],
  touches: [],
  createdAt: "2026-10-21T00:00:00Z",
  updatedAt: "2026-10-21T00:00:00Z",
};

const snap = (data: Record<string, unknown>) =>
  ({ data: () => data }) as unknown as QueryDocumentSnapshot;

/** A ticket as stored before ticket model v2 (ADR-0058). */
const v1 = (fields: Record<string, unknown> = {}) => {
  const old: Record<string, unknown> = { ...ticket, type: "story", tier: "strong" };
  old.needsYou = old.needsAttention;
  for (const added of [
    "needsAttention",
    "outOfScope",
    "touches",
    "archived",
    "upNextRank",
    "upNextAt",
    "sentBackReason",
    "refineAssumptions",
  ])
    delete old[added];
  return { ...old, ...fields, _v: 1 };
};

describe("zodConverter", () => {
  const conv = zodConverter(collections.tickets.schema, collections.tickets.upgraders);

  it("stamps the schema version on write", () => {
    expect(conv.toFirestore(ticket)).toMatchObject({ _v: SCHEMA_VERSION, key: "AI-1" });
  });

  it("rejects invalid documents on write", () => {
    expect(() => conv.toFirestore({ ...ticket, key: "not a key" } as Ticket)).toThrow();
  });

  it("strips the version and validates on read", () => {
    expect(conv.fromFirestore(snap({ ...ticket, _v: SCHEMA_VERSION }))).toEqual(ticket);
    expect(() => conv.fromFirestore(snap({ ...ticket, stage: "nope" }))).toThrow();
  });

  it("GivenATicketWrittenBeforeArchiving_WhenRead_ThenItIsNotArchived", () => {
    const older: Partial<Ticket> = { ...ticket };
    delete older.archived;
    expect(conv.fromFirestore(snap({ ...older, _v: SCHEMA_VERSION }))).toEqual(ticket);
  });

  it.each([
    ["story", "feature"],
    ["task", "chore"],
    ["bug", "bug"],
    ["epic", "epic"],
  ])("GivenAV1TicketOfType%s_WhenRead_ThenItIs%s", (stored, read) => {
    expect(conv.fromFirestore(snap(v1({ type: stored }))).type).toBe(read);
  });

  it.each([true, false])(
    "GivenAV1TicketWithNeedsYou%s_WhenRead_ThenNeedsAttentionIsTheSame",
    (flag) => {
      const read = conv.fromFirestore(snap(v1({ needsYou: flag })));
      expect(read.needsAttention).toBe(flag);
      expect(read).not.toHaveProperty("needsYou");
    },
  );

  it("GivenAV1Ticket_WhenRead_ThenTierIsDroppedAndScopeListsAreEmpty", () => {
    const read = conv.fromFirestore(snap(v1()));
    expect(read).toEqual(ticket);
    expect(read).not.toHaveProperty("tier");
  });

  it("GivenAV1TicketWithATierOverride_WhenRead_ThenTheOverrideStays", () => {
    const read = conv.fromFirestore(snap(v1({ overrides: { tier: "frontier" } })));
    expect(read.overrides).toEqual({ tier: "frontier" });
  });

  it("GivenATicketWithoutAVersion_WhenRead_ThenItIsUpgradedAsV1", () => {
    const { _v, ...unversioned } = v1();
    expect(_v).toBe(1);
    expect(conv.fromFirestore(snap(unversioned))).toEqual(ticket);
  });

  it("GivenAV1Ticket_WhenReadAndWrittenBack_ThenItIsStoredInTheCurrentShape", () => {
    const written = conv.toFirestore(conv.fromFirestore(snap(v1())));
    expect(written).toMatchObject({ _v: SCHEMA_VERSION, type: "feature", needsAttention: false });
    expect(written).not.toHaveProperty("needsYou");
    expect(written).not.toHaveProperty("tier");
  });

  it("GivenAV4Ticket_WhenUpgraded_ThenItIsUnchanged", () => {
    const stored = { ...ticket, type: "chore" };
    expect(upgrade(stored, 4, collections.tickets.upgraders)).toBe(stored);
  });

  it("GivenAV3TicketNamingARemovedToolAndProvider_WhenRead_ThenThoseOverridesAreDropped", () => {
    const pin = { harness: "claude-code", provider: "openrouter", model: "gpt-5" };
    const stored = { ...ticket, overrides: { assignee: "jules", tier: "fast", modelPin: pin } };
    expect(conv.fromFirestore(snap({ ...stored, _v: 3 })).overrides).toEqual({ tier: "fast" });
    const opencode = { ...ticket, overrides: { modelPin: { ...pin, harness: "opencode" } } };
    expect(conv.fromFirestore(snap({ ...opencode, _v: 3 })).overrides).toEqual({});
  });

  it("GivenAV3DocumentWithNoOverridesObject_WhenUpgraded_ThenItIsUnchanged", () => {
    const stored = { key: "AI-1", overrides: null };
    expect(upgrade(stored, 3, collections.tickets.upgraders)).toBe(stored);
  });

  it("GivenAV3TicketWithKeptOverrides_WhenRead_ThenTheyAreKept", () => {
    const pin = { harness: "claude-code", provider: "claude-sub", model: "claude-opus-5-5" };
    const overrides = { assignee: "agent", modelPin: pin };
    expect(conv.fromFirestore(snap({ ...ticket, overrides, _v: 3 })).overrides).toEqual(overrides);
  });

  it("GivenAStoredV2TicketInMonitoring_WhenRead_ThenItIsDone", () => {
    const read = conv.fromFirestore(snap({ ...ticket, stage: "monitoring", _v: 2 }));
    expect(read).toEqual({ ...ticket, stage: "done" });
  });

  it("GivenAStoredV1TicketInMonitoring_WhenRead_ThenItIsDone", () => {
    expect(conv.fromFirestore(snap(v1({ stage: "monitoring" })))).toMatchObject({ stage: "done" });
  });

  it("GivenAStoredV2TicketInAnotherStage_WhenRead_ThenTheStageIsKept", () => {
    expect(conv.fromFirestore(snap({ ...ticket, stage: "in_progress", _v: 2 }))).toEqual({
      ...ticket,
      stage: "in_progress",
    });
  });

  it("GivenMonitoringInACurrentTicket_WhenWritten_ThenRejected", () => {
    expect(() =>
      conv.toFirestore({ ...ticket, stage: "monitoring" } as unknown as Ticket),
    ).toThrow();
  });

  it("nests ticket history under the ticket", () => {
    expect(collections.ticketEvents.path("p1", "t1")).toBe("projects/p1/tickets/t1/events");
  });
});

describe("ticket event upgrade (ADR-0069)", () => {
  const conv = zodConverter(collections.ticketEvents.schema, collections.ticketEvents.upgraders);
  const event = {
    id: "e1",
    ticketId: "t1",
    kind: "stage_changed",
    actor: "system",
    runId: null,
    body: null,
    createdAt: "2026-11-05T00:00:00Z",
  };

  it("GivenAStoredV2StageEventWithMonitoring_WhenRead_ThenMonitoringReadsAsDone", () => {
    const stored = {
      ...event,
      data: { from: "ready_for_review", to: "monitoring", forced: false },
    };
    expect(conv.fromFirestore(snap({ ...stored, _v: 2 }))).toEqual({
      ...event,
      data: { from: "ready_for_review", to: "done", forced: false },
    });
    const next = { ...event, data: { from: "monitoring", to: "done", forced: false } };
    expect(conv.fromFirestore(snap({ ...next, _v: 2 })).data).toMatchObject({
      from: "done",
      to: "done",
    });
  });

  it("GivenAStoredV1StageEventWithMonitoring_WhenRead_ThenMonitoringReadsAsDone", () => {
    const stored = { ...event, data: { from: "monitoring", to: "in_progress" }, _v: 1 };
    expect(conv.fromFirestore(snap(stored)).data).toEqual({ from: "done", to: "in_progress" });
  });

  it("GivenAStoredV2EventOfAnotherKind_WhenRead_ThenItIsUnchanged", () => {
    const stored = { ...event, kind: "comment", body: "monitoring", data: { to: "monitoring" } };
    expect(conv.fromFirestore(snap({ ...stored, _v: 2 }))).toEqual(stored);
  });

  it("GivenAnEventRead_WhenWrittenBack_ThenItIsStampedCurrent", () => {
    const stored = { ...event, data: { from: "ready_for_review", to: "monitoring" }, _v: 2 };
    expect(conv.toFirestore(conv.fromFirestore(snap(stored)))).toMatchObject({
      _v: SCHEMA_VERSION,
      data: { to: "done" },
    });
  });
});
