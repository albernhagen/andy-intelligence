import {
  InMemoryWorkTracker,
  PR_FIX_EMPTY,
  type HeadCheck,
  type PrFixState,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferLeftovers } from "./review-deferral-filer";

// AI-1414: a deferred finding whose subject matches an open ticket names that ticket instead of
// filing a duplicate (MEDI-409, 410 and 411 were three tickets for one ADR-0139 sentence).

const NOW = new Date("2026-12-10T12:00:00.000Z");
const sha = (c: string) => c.repeat(40);
const SENTENCE = "ADR-0139 says reviews run on every push, but the workflow skips drafts";

const verdict = (headSha: string, titles: readonly string[]) =>
  [
    "<!-- adversarial-review -->",
    `<!-- reviewed-sha: ${headSha} -->`,
    "### ❌ Adversarial review: should-fix findings",
    "",
    "| Severity | Finding | Where | Failing scenario | Fix |",
    "|---|---|---|---|---|",
    ...titles.map((t, i) => `| should-fix | ${t} | \`a.ts:${i}\` | it breaks | fix it |`),
  ].join("\n");
const security = [
  "<!-- security-review -->",
  "### ✅ Security review: no high/critical findings",
].join("\n");
const failed = [
  { name: "adversarial-review", status: "completed", conclusion: "failure" } as HeadCheck,
];

describe("deferLeftovers duplicate subjects (AI-1414)", () => {
  let tracker: InMemoryWorkTracker;
  let source: Ticket;
  let labelled: { number: number; comment: string }[];

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["o/r"] });
    source = await tracker.createTicket("medi", { title: "Build the thing" }, "andy");
    labelled = [];
  });

  /** Runs one PR's deferral on head `c` with `titles` as its should-fix findings. */
  async function defer(
    number: number,
    titles: readonly string[],
    moved?: (tickets: string[]) => Promise<boolean>,
  ) {
    let state: PrFixState = { ...PR_FIX_EMPTY };
    const headSha = sha(String(number % 10));
    const result = await deferLeftovers({
      ...(moved ? { moved } : {}),
      create: (pid, input) => tracker.createTicket(pid, input, "system"),
      origin: null,
      host: {
        markReviewDeferred: async (_repo, n, comment) => {
          labelled.push({ number: n, comment });
          return true;
        },
      },
      tracker,
      now: () => NOW,
      repo: "o/r",
      pr: { number, headSha, url: `https://github.com/o/r/pull/${number}` },
      ticket: source,
      reviewFailed: failed,
      state,
      readReview: async (check) =>
        check === "adversarial-review" ? verdict(headSha, titles) : security,
      stored: async () => state,
      setState: async (patch) => {
        state = { ...state, ...patch };
      },
    });
    return { result, state };
  }
  const followUps = async () =>
    (await tracker.listTickets("medi")).filter((t) => t.title.startsWith("Review follow-up:"));

  it("GivenThreePrsDeferTheSameAdr0139Sentence_WhenEachDefers_ThenOneTicketIsFiledAndTheOthersNameIt", async () => {
    const first = await defer(409, [SENTENCE]);
    const second = await defer(410, [`${SENTENCE.toUpperCase()}.`]);
    const third = await defer(411, [`  ${SENTENCE}  `]);

    const tickets = await followUps();
    expect(tickets).toHaveLength(1);
    const key = tickets[0]!.key;
    for (const r of [first, second, third]) {
      expect(r.result).toBe(true);
      expect(r.state.deferral?.tickets).toEqual([key]);
    }
    expect(labelled.map((l) => l.number)).toEqual([409, 410, 411]);
    expect(labelled[1]!.comment).toContain(`- ${key}: `);
    expect(labelled[1]!.comment).toContain("already open");
    const logs = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
    expect(logs.filter((l) => l.includes("open ticket has its subject"))).toHaveLength(2);
    expect(logs.some((l) => l.includes(`"match":"${key}"`))).toBe(true);
  });

  it.each([
    ["is refused", async () => false],
    ["throws", async () => Promise.reject(new Error("store down"))],
  ])(
    "GivenRecordingTheMove_%s_WhenDeferred_ThenAndyIsToldAndNothingSaysItPasses",
    async (_, moved) => {
      const { result, state } = await defer(40, [SENTENCE], moved);
      const [made] = await followUps();
      expect(result).toContain(`filed ${made!.key} but couldn't record the move`);
      expect(labelled).toEqual([]);
      expect(state.deferral?.tickets).toEqual([]);
      const said = (await tracker.listEvents("medi", source.id)).filter(
        (e) => e.kind === "comment",
      );
      expect(said).toEqual([]);
    },
  );

  it("GivenTwoFindingsWithOneSubject_WhenDeferred_ThenOnlyTheFirstIsFiled", async () => {
    const { result, state } = await defer(40, [SENTENCE, SENTENCE.toLowerCase()]);
    expect(result).toBe(true);
    const tickets = await followUps();
    expect(tickets).toHaveLength(1);
    expect(state.deferral?.tickets).toEqual([tickets[0]!.key]);
  });

  it("GivenAWeeklyReviewTicketWithTheSubjectInUpNext_WhenDeferred_ThenItIsNamedInstead", async () => {
    const created = await tracker.createTicket(
      "medi",
      { title: `Design review: ${SENTENCE}` },
      "andy",
    );
    const open = await tracker.updateTicket(
      "medi",
      created.id,
      { fields: { upNextRank: "m" } },
      "andy",
    );
    const { result, state } = await defer(40, [SENTENCE]);
    expect(result).toBe(true);
    expect(await followUps()).toHaveLength(0);
    expect(state.deferral?.tickets).toEqual([open.key]);
  });

  it.each([[`Design review: ${SENTENCE}`], [SENTENCE]])(
    "GivenAnOpenTicket%sInIdeasOrBacklog_WhenDeferred_ThenTheFindingIsStillFiled",
    async (title) => {
      const idea = await tracker.createTicket("medi", { title }, "andy");
      const { result, state } = await defer(40, [SENTENCE]);
      expect(result).toBe(true);
      const tickets = await followUps();
      expect(tickets).toHaveLength(1);
      expect(state.deferral?.tickets).toEqual([tickets[0]!.key]);
      expect(state.deferral?.tickets).not.toContain(idea.key);
    },
  );

  it("GivenAFindingWithThePrTicketsOwnSubject_WhenDeferred_ThenItIsFiled", async () => {
    await defer(40, [source.title]);
    expect(await followUps()).toHaveLength(1);
  });

  it.each([["done"], ["cancelled"]] as const)(
    "GivenOnlyA%sTicketWithTheSubject_WhenDeferred_ThenANewTicketIsFiled",
    async (stage) => {
      const old = await tracker.createTicket(
        "medi",
        { title: `Review follow-up: ${SENTENCE}` },
        "andy",
      );
      await tracker.updateTicket(
        "medi",
        old.id,
        { stage: { to: stage, forced: true, reason: null } },
        "andy",
      );
      await defer(40, [SENTENCE]);
      expect((await followUps()).filter((t) => t.stage === "backlog")).toHaveLength(1);
    },
  );
});
