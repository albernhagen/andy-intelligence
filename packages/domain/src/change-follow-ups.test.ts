import {
  InMemoryAutopilotLog,
  InMemoryChangeRecordStore,
  type ChangeRecord,
  type ConfigChange,
  type SignalWindow,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  ChangeFollowUps,
  followUpFor,
  type ChangeFollowUpDeps,
  type FollowUpCodeHost,
} from "./change-follow-ups";
import { removeRule } from "./config-proposals-pr";

const DAY = 86_400_000;
const MERGED = "2026-11-01T00:00:00.000Z";
const at = (days: number) => new Date(Date.parse(MERGED) + days * DAY).toISOString();
const RULE = "Add a test for each new branch.";

const win = (count: number, total: number, from = 0): SignalWindow => ({
  from: at(from),
  to: at(from + 14),
  count,
  total,
  complete: true,
});

function record(id: string, over: Partial<ChangeRecord> = {}): ChangeRecord {
  return {
    id,
    projectId: "web",
    sourceProjectId: "web",
    source: "config_proposal",
    configChangeId: "c1",
    ticketId: null,
    ticketKey: null,
    pullRequest: { repo: "o/r", number: 9 },
    signal: { kind: "finding_kind", findingKind: "missing-test" },
    mergedAt: MERGED,
    before: win(4, 20, -14),
    after: win(8, 20, 0),
    dueAt: null,
    extended: false,
    verdict: "worse",
    decidedAt: at(14),
    ...over,
  };
}

const change = {
  id: "c1",
  projectId: "web",
  diff: {
    source: "review_findings",
    file: "AGENTS.md",
    kind: "missing-test",
    proposedText: RULE,
    pulls: [{ repo: "o/r", number: 1 }],
    examples: [],
  },
} as unknown as ConfigChange;

function setup(input: { autopilot?: boolean; second?: SignalWindow; now?: string } = {}) {
  const store = new InMemoryChangeRecordStore();
  const log = new InMemoryAutopilotLog();
  const clock = { now: new Date(input.now ?? at(20)) };
  let opened = 100;
  const host = {
    getRepo: vi.fn(async () => ({
      fullName: "o/r",
      defaultBranch: "main",
      url: "https://github.com/o/r",
    })),
    readFile: vi.fn(async () => `# Rules\n\nKeep it short.\n\n${RULE}\n`),
    proposeFile: vi.fn(async (_r: string, p: { branch: string }) => ({
      number: ++opened,
      url: `https://github.com/o/r/pull/${opened}`,
      branch: p.branch,
    })),
    revertPullRequest: vi.fn(async () => ({
      number: ++opened,
      url: `https://github.com/o/r/pull/${opened}`,
      branch: "revert-9",
    })),
    getPullRequest: vi.fn(async () => ({ state: "open", headSha: "a".repeat(40) })),
    closeProposal: vi.fn(async () => true),
  };
  const measure = vi.fn(async () => input.second ?? win(4, 20, 14));
  const deps: ChangeFollowUpDeps = {
    store,
    measure,
    tracker: {
      listProjects: async () =>
        [{ id: "web", autopilot: input.autopilot ?? true, paused: false, repos: ["o/r"] }] as never,
      getProject: async () => ({ id: "web", repos: ["o/r"] }) as never,
    },
    configChanges: { get: async (id) => (id === "c1" ? change : null) },
    host: host as unknown as FollowUpCodeHost,
    log,
    now: () => clock.now,
  };
  return { followUps: new ChangeFollowUps(deps), store, log, host, measure, clock };
}

describe("removeRule", () => {
  it("GivenARuleAppendedAfterOthers_WhenRemoved_ThenTheFileIsAsBefore", () => {
    expect(removeRule(`# Rules\n\nKeep it short.\n\n${RULE}\n`, RULE)).toBe(
      "# Rules\n\nKeep it short.\n",
    );
    expect(removeRule(`A\n\n${RULE}\n\nB\n`, RULE)).toBe("A\n\nB\n");
  });
  it("GivenARuleNotInTheFile_ThenNull", () => {
    expect(removeRule("A\n", RULE)).toBeNull();
  });
  it("GivenTheRuleIsAPrefixOfAnotherRule_WhenRemoved_ThenOnlyItsOwnBlockGoes", () => {
    const short = "Keep tests fast.";
    const file = `# Rules\n\nKeep tests fast. Never mock the database.\n\n${short}\n`;
    expect(removeRule(file, short)).toBe("# Rules\n\nKeep tests fast. Never mock the database.\n");
    expect(removeRule("# Rules\n\nKeep tests fast. Never mock the database.\n", short)).toBeNull();
    expect(removeRule(`Say: ${short} Always.\n`, short)).toBeNull();
  });
  it("GivenTheRuleTwice_WhenRemoved_ThenTheLastGoes", () => {
    expect(removeRule(`${RULE}\n\nA\n\n${RULE}\n`, RULE)).toBe(`${RULE}\n\nA\n`);
  });
});

describe("followUpFor", () => {
  const now = new Date(at(30));
  it("GivenWorse_ThenRevert", () => {
    expect(followUpFor(record("a"), now)).toEqual({ kind: "revert" });
  });
  it("GivenAFollowUpAlready_ThenNothing", () => {
    const done = record("a", { followUp: { kind: "revert", at: at(20), pullRequest: null } });
    expect(followUpFor(done, now)).toBeNull();
  });
  it("GivenNoEffectOnARule_WhenTheSecondWindowClosed_ThenReadIt", () => {
    expect(followUpFor(record("a", { verdict: "no_effect" }), now)).toEqual({
      kind: "second",
      from: at(14),
      to: at(28),
    });
    expect(followUpFor(record("a", { verdict: "no_effect" }), new Date(at(27)))).toBeNull();
  });
  it("GivenNoEffectTwice_ThenRetire", () => {
    const r = record("a", { verdict: "no_effect", secondVerdict: "no_effect" });
    expect(followUpFor(r, now)).toEqual({ kind: "retire" });
    expect(followUpFor({ ...r, secondVerdict: "helped" }, now)).toBeNull();
  });
  it("GivenNoEffectOnAPlatformFix_ThenNothing", () => {
    expect(
      followUpFor(record("a", { verdict: "no_effect", source: "platform_fix" }), now),
    ).toBeNull();
  });
  it.each([["helped"], ["not_enough_data"]] as const)("Given%s_ThenNothing", (verdict) => {
    expect(followUpFor(record("a", { verdict }), now)).toBeNull();
  });
});

describe("ChangeFollowUps (AI-947)", () => {
  it("GivenAWorseRule_WhenRun_ThenAPrRemovesItNamingTheRecordAndNumbers_AndItIsLogged", async () => {
    const { followUps, store, log, host } = setup();
    await store.create(record("config-c1"));
    const [action] = await followUps.run();
    expect(host.proposeFile).toHaveBeenCalledTimes(1);
    const [, proposal] = host.proposeFile.mock.calls[0] as unknown as [
      string,
      { branch: string; path: string; content: string; title: string; body: string },
    ];
    expect(proposal.branch).toMatch(/^rules-retire\/config-c1-[0-9a-f]{8}$/);
    expect(proposal.path).toBe("AGENTS.md");
    expect(proposal.content).toBe("# Rules\n\nKeep it short.\n");
    expect(proposal.title).toContain("config-c1");
    expect(proposal.body).toContain("4 of 20 (20%)");
    expect(proposal.body).toContain("8 of 20 (40%)");
    expect(action).toMatchObject({
      kind: "revert_change",
      subject: { type: "change_record", id: "config-c1" },
      pullRequest: { number: 101 },
    });
    expect((await log.get("web"))?.actions).toHaveLength(1);
    expect((await store.get("web", "config-c1"))?.followUp).toMatchObject({
      kind: "revert",
      pullRequest: { number: 101 },
    });
    // One per record: the next run opens nothing.
    expect(await followUps.run()).toEqual([]);
    expect(host.proposeFile).toHaveBeenCalledTimes(1);
  });

  it("GivenAWorsePlatformFix_WhenRun_ThenGitHubRevertsItsPr", async () => {
    const { followUps, store, host } = setup();
    await store.create(
      record("fix-t1", {
        source: "platform_fix",
        configChangeId: null,
        ticketId: "t1",
        ticketKey: "AI-77",
        signal: { kind: "failure_signature", signature: "sandbox_blocked-0123abcd" },
      }),
    );
    const [action] = await followUps.run();
    expect(host.revertPullRequest).toHaveBeenCalledWith("o/r", 9, expect.any(Object));
    const [, , text] = host.revertPullRequest.mock.calls[0] as unknown as [
      string,
      number,
      { title: string; body: string },
    ];
    expect(text.title).toContain("AI-77");
    expect(text.body).toContain("fix-t1");
    expect(action?.kind).toBe("revert_change");
  });

  it("GivenNoEffectOnARule_WhenTheSecondWindowAlsoReadsNoEffect_ThenARetirePr", async () => {
    const { followUps, store, host, measure } = setup({ now: at(29) });
    await store.create(record("config-c1", { verdict: "no_effect", after: win(4, 20, 0) }));
    const [action] = await followUps.run();
    expect(measure).toHaveBeenCalledWith(
      "web",
      { kind: "finding_kind", findingKind: "missing-test" },
      at(14),
      at(28),
    );
    expect(action?.kind).toBe("retire_rule");
    expect(host.proposeFile).toHaveBeenCalledTimes(1);
    const stored = await store.get("web", "config-c1");
    expect(stored?.secondVerdict).toBe("no_effect");
    expect(stored?.followUp?.kind).toBe("retire");
  });

  it("GivenNoEffectThenHelped_WhenRun_ThenTheRuleStays", async () => {
    const { followUps, store, host } = setup({ now: at(29), second: win(1, 20, 14) });
    await store.create(record("config-c1", { verdict: "no_effect", after: win(4, 20, 0) }));
    expect(await followUps.run()).toEqual([]);
    expect(host.proposeFile).not.toHaveBeenCalled();
    expect((await store.get("web", "config-c1"))?.secondVerdict).toBe("helped");
  });

  it("GivenAutopilotOff_WhenRun_ThenNoPr", async () => {
    const { followUps, store, host } = setup({ autopilot: false });
    await store.create(record("config-c1"));
    expect(await followUps.run()).toEqual([]);
    expect(host.proposeFile).not.toHaveBeenCalled();
  });

  it("GivenThreeWorseRecords_WhenRun_ThenAtMostTwoPrsThisWeek_AndTheThirdNextWeek", async () => {
    const { followUps, store, host, clock } = setup();
    for (const id of ["a", "b", "c"]) await store.create(record(`config-${id}`));
    expect(await followUps.run()).toHaveLength(2);
    expect(host.proposeFile).toHaveBeenCalledTimes(2);
    clock.now = new Date(Date.parse(at(20)) + 7 * DAY);
    expect(await followUps.run()).toHaveLength(1);
  });

  it("GivenTheRuleIsGoneFromTheFile_WhenRun_ThenNoPrAndNoSlotSpent", async () => {
    const { followUps, store, log, host } = setup();
    host.readFile.mockResolvedValue("# Rules\n");
    await store.create(record("config-c1"));
    expect(await followUps.run()).toEqual([]);
    expect((await log.get("web"))?.actions ?? []).toHaveLength(0);
    expect((await store.get("web", "config-c1"))?.followUp?.pullRequest).toBeNull();
  });

  it("GivenAFailedOpen_WhenRun_ThenTheSlotIsGivenBack", async () => {
    const { followUps, store, log, host } = setup();
    host.proposeFile.mockRejectedValueOnce(new Error("refused"));
    await store.create(record("config-c1"));
    expect(await followUps.run()).toEqual([]);
    expect((await log.get("web"))?.actions ?? []).toHaveLength(0);
    expect((await store.get("web", "config-c1"))?.followUp).toBeUndefined();
  });

  it("GivenAPrThatKeepsFailing_WhenRunHourly_ThenRetriedOnlyDaily_AndAtMostThreeTimes", async () => {
    const { followUps, store, host, clock } = setup();
    host.proposeFile.mockRejectedValue(new Error("refused"));
    await store.create(record("config-c1"));
    const start = Date.parse(at(20));
    for (let hour = 0; hour < 24 * 5; hour++) {
      clock.now = new Date(start + hour * 3_600_000);
      await followUps.run();
    }
    expect(host.proposeFile).toHaveBeenCalledTimes(3);
    expect((await store.get("web", "config-c1"))?.followUpFailures?.count).toBe(3);
  });

  it("GivenASecondReadThatThrows_WhenRun_ThenOtherRecordsStillOpen_AndTheFailureCounts", async () => {
    const { followUps, store, host, measure } = setup({ now: at(29) });
    measure.mockRejectedValueOnce(new Error("read failed"));
    await store.create(record("config-a", { verdict: "no_effect", after: win(4, 20, 0) }));
    await store.create(record("config-b"));
    const opened = await followUps.run();
    expect(opened.map((a) => a.subject.id)).toEqual(["config-b"]);
    expect(host.proposeFile).toHaveBeenCalledTimes(1);
    expect((await store.get("web", "config-a"))?.followUpFailures?.count).toBe(1);
  });

  it("GivenAnOpenPr_WhenUndone_ThenItIsClosed_AndAMergedOneIsRefused", async () => {
    const { followUps, store, host } = setup();
    await store.create(record("config-c1"));
    const [action] = await followUps.run();
    await followUps.putBack("web", action!);
    expect(host.closeProposal).toHaveBeenCalledWith(
      "o/r",
      101,
      "a".repeat(40),
      expect.stringContaining("Undo"),
    );
    host.getPullRequest.mockResolvedValueOnce({ state: "merged", headSha: "a".repeat(40) });
    await expect(followUps.putBack("web", action!)).rejects.toThrow(/already merged/);
  });
});
