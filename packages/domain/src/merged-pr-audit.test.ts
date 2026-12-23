import {
  InMemoryReleaseNoteStore,
  InMemoryWorkTracker,
  ReleaseNote,
  type Project,
} from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MERGED_PR_AUDIT_LIMITS,
  MERGED_PR_AUDIT_SAMPLE_MAX,
  NO_LINKED_PRS_REASON,
  NO_MERGED_PRS_REASON,
  mergedPrAuditKind,
  sampleUniform,
  type AuditedPr,
} from "./merged-pr-audit";

const NOW = new Date("2026-12-21T12:00:00.000Z");

const note = (pr: number, ticketKey: string | null, mergedAt = "2026-12-20T10:00:00.000Z") =>
  ReleaseNote.parse({
    id: `pr-${pr}`,
    projectId: "trl",
    prNumber: pr,
    prUrl: `https://github.com/o/r/pull/${pr}`,
    prTitle: `PR ${pr}`,
    ticketKey,
    ticketTitle: null,
    risk: null,
    mergedAt,
    mergedBy: null,
    source: "note",
    whatChanged: `Change ${pr}`,
    howItWorks: null,
    needsYou: null,
    links: [],
    recordedAt: mergedAt,
  });

/** A fixed sequence for `random`, repeating its last value. */
const seq =
  (...xs: number[]) =>
  () =>
    xs.length > 1 ? xs.shift()! : xs[0]!;

describe("sampleUniform (AI-1068)", () => {
  it("GivenMoreItemsThanTheCount_WhenSampled_ThenThatManyDistinctItemsFromTheRandomDraws", () => {
    const xs = [1, 2, 3, 4, 5];
    // Draws: the last of 5 (5), the first of the other 4 (2), the last of the other 3 (1).
    expect(sampleUniform(xs, 3, seq(0.99, 0, 0.99))).toEqual([5, 2, 1]);
    expect(xs).toEqual([1, 2, 3, 4, 5]);
  });

  it("GivenFewerItemsThanTheCount_WhenSampled_ThenEveryItemOnce", () => {
    expect(sampleUniform([1, 2], 3, () => 0).sort()).toEqual([1, 2]);
    expect(sampleUniform([], 3, () => 0)).toEqual([]);
  });

  it("GivenManyDraws_WhenSampledOneOfFour_ThenEachItemIsPickedAboutEquallyOften", () => {
    let state = 42;
    const lcg = () => {
      state = (state * 1_664_525 + 1_013_904_223) % 2 ** 32;
      return state / 2 ** 32;
    };
    const counts = new Map<number, number>();
    for (let i = 0; i < 4000; i++) {
      const [x] = sampleUniform([0, 1, 2, 3], 1, lcg);
      counts.set(x!, (counts.get(x!) ?? 0) + 1);
    }
    for (const n of counts.values()) expect(n).toBeGreaterThan(850);
    expect(counts.size).toBe(4);
  });
});

describe("mergedPrAuditKind (AI-1068)", () => {
  let tracker: InMemoryWorkTracker;
  let notes: InMemoryReleaseNoteStore;
  let project: Project;
  const prepare = (random: () => number = () => 0) =>
    mergedPrAuditKind({ notes, tickets: tracker, now: () => NOW, random }).prepare({
      project,
      repo: "o/r",
      lastRanAt: null,
      history: [],
      now: NOW,
      tracker,
    });

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker(() => NOW);
    notes = new InMemoryReleaseNoteStore();
    project = await tracker.createProject({ name: "Trail log", key: "TRL", repos: ["o/r"] });
  });

  it("GivenNoPrMergedThisWeek_WhenPrepared_ThenNotApplicableSoNoTaskStarts", async () => {
    await notes.put({ ...note(1, "TRL-1", "2026-12-10T10:00:00.000Z"), projectId: project.id });
    expect(await prepare()).toEqual({ applicable: false, reason: NO_MERGED_PRS_REASON });
  });

  it("GivenMergedPrsWithNoTicket_WhenPrepared_ThenNotApplicable", async () => {
    await notes.put({ ...note(1, null), projectId: project.id });
    expect(await prepare()).toEqual({ applicable: false, reason: NO_LINKED_PRS_REASON });
  });

  it("GivenNoReleaseNotesStore_WhenPrepared_ThenNotApplicable", async () => {
    const prep = await mergedPrAuditKind({ notes: null, tickets: tracker, now: () => NOW }).prepare(
      { project, repo: "o/r", lastRanAt: null, history: [], now: NOW, tracker },
    );
    expect(prep.applicable).toBe(false);
  });

  it("GivenMorePrsThanTheCap_WhenPrepared_ThenAtMostTheCapAreSampledWithTheirTickets", async () => {
    const ticket = await tracker.createTicket(
      project.id,
      {
        title: "Add trail search",
        body: "Search trails by name.",
        acceptanceCriteria: ["WHEN Andy types a name, the system shall list matching trails."],
        outOfScope: ["Map view"],
        touches: ["apps/web/src/Search.tsx"],
      },
      "system",
    );
    // PR 1 merged last, so it is first in the newest-first list a draw of 0 picks from.
    await notes.put({
      ...note(1, ticket.key, "2026-12-21T09:00:00.000Z"),
      projectId: project.id,
    });
    for (let pr = 2; pr <= 5; pr++) {
      await notes.put({ ...note(pr, `TRL-${900 + pr}`), projectId: project.id });
    }
    await notes.put({ ...note(6, null), projectId: project.id });

    const prep = await prepare(() => 0);
    if (!prep.applicable) throw new Error("expected applicable");
    const prs = prep.context.prs as AuditedPr[];
    expect(prs).toHaveLength(MERGED_PR_AUDIT_SAMPLE_MAX);
    expect(new Set(prs.map((p) => p.prNumber)).size).toBe(MERGED_PR_AUDIT_SAMPLE_MAX);
    // PR 6 has no ticket, so it is never sampled.
    expect(prs.map((p) => p.prNumber)).not.toContain(6);
    expect(prep.context).toMatchObject({ mergedLinked: 5, mergedTotal: 6 });
    const withTicket = prs.find((p) => p.ticketKey === ticket.key);
    expect(withTicket?.ticket).toMatchObject({
      key: ticket.key,
      acceptanceCriteria: ["WHEN Andy types a name, the system shall list matching trails."],
      outOfScope: ["Map view"],
      touches: ["apps/web/src/Search.tsx"],
    });
    // A key with no readable ticket still goes in, without the ticket.
    expect(prs.filter((p) => p.ticketKey !== ticket.key).every((p) => p.ticket === null)).toBe(
      true,
    );
  });

  it("GivenALongTicket_WhenPrepared_ThenItsTextIsCapped", async () => {
    const ticket = await tracker.createTicket(
      project.id,
      {
        title: "Long",
        body: "x".repeat(10_000),
        acceptanceCriteria: Array.from({ length: 40 }, () => "y".repeat(2000)),
      },
      "system",
    );
    await notes.put({ ...note(1, ticket.key), projectId: project.id });
    const prep = await prepare();
    if (!prep.applicable) throw new Error("expected applicable");
    const [pr] = prep.context.prs as AuditedPr[];
    expect(pr?.ticket?.body).toHaveLength(MERGED_PR_AUDIT_LIMITS.body);
    expect(pr?.ticket?.acceptanceCriteria).toHaveLength(MERGED_PR_AUDIT_LIMITS.criteria);
    expect(pr?.ticket?.acceptanceCriteria[0]).toHaveLength(MERGED_PR_AUDIT_LIMITS.criterion);
  });
});
