import {
  InMemoryTaskEvalStore,
  TASK_EVAL_LIMITS,
  type Project,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { taskEvalCandidate } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import {
  CHECK_UNREAD,
  DROP_NO_TESTS,
  DROP_SAME_TESTS,
  RETRY_PER_MERGE,
  TaskEvalCandidates,
  failureOf,
  hiddenTestsOf,
  type MergedTicketPr,
} from "./task-eval-candidates";

/** AI-944: eval cases recorded from fixed failures. */

const BASE = "a".repeat(40);
const MERGE = "b".repeat(40);
const NOW = new Date("2026-12-20T10:00:00.000Z");
const project = (autopilot = true) => ({ id: "ai", key: "AI", autopilot }) as Project;
const run = (step: Run["step"], status: Run["status"], evalCase: Run["evalCase"] = null) =>
  ({ step, status, evalCase }) as Run;
const pr: MergedTicketPr = {
  number: 7,
  fromFork: false,
  baseSha: BASE,
  mergeSha: MERGE,
  state: "merged",
  intoDefaultBranch: true,
};

/** A code host whose files are keyed `<ref>:<path>`; the PR changes `changed`. */
function setup(opts: {
  runs?: Run[];
  changed?: string[];
  files?: Record<string, string>;
  readFails?: boolean;
  incomplete?: boolean;
}) {
  const store = new InMemoryTaskEvalStore();
  const runs = { listForTicket: vi.fn(async () => opts.runs ?? [run("build", "failed")]) };
  const tracker = {
    getTicketByKey: vi.fn(async () => ({ id: "t1", title: "Fix the board" }) as Ticket),
  };
  const files = opts.files ?? {
    [`${MERGE}:src/board.test.ts`]: "new test",
    [`${BASE}:src/board.test.ts`]: "old test",
  };
  const codeHost = {
    listChangedFiles: vi.fn(async () => {
      if (opts.readFails) throw new Error("GitHub is down");
      return {
        items: (opts.changed ?? ["src/board.ts", "src/board.test.ts"]).map((path) => ({
          path,
          previousPath: null,
        })),
        complete: !opts.incomplete,
      };
    }),
    readFile: vi.fn(
      async (_repo: string, path: string, ref: string) => files[`${ref}:${path}`] ?? null,
    ),
  };
  const candidates = new TaskEvalCandidates(store, runs, tracker, codeHost, () => NOW);
  return { store, candidates, codeHost, runs };
}

describe("TaskEvalCandidates", () => {
  it("GivenAFailedBuild_WhenItsPrMerges_ThenAutopilotAcceptsACaseWithBaseKnownGoodAndTests", async () => {
    const { store, candidates } = setup({});
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      projectId: "ai",
      project: "AI",
      ticketKey: "AI-5",
      ticketTitle: "Fix the board",
      failure: "build_failed",
      pullRequest: 7,
      baseSha: BASE,
      knownGoodSha: MERGE,
      hiddenTests: ["src/board.test.ts"],
      state: "active",
      acceptedBy: "autopilot",
      stateReason: null,
    });
  });

  it("GivenAFixTask_WhenItsPrMerges_ThenTheCaseSaysAFixTaskRan", async () => {
    const { store, candidates } = setup({
      runs: [run("build", "succeeded"), run("fix", "succeeded")],
    });
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect((await store.getCandidate("ai_AI-5"))?.failure).toBe("fix_task");
  });

  it("GivenNoFailureOrOnlyEvalTasks_WhenItsPrMerges_ThenNothingIsRecorded", async () => {
    const evalCase = { evalRunId: "e1" } as Run["evalCase"];
    for (const runs of [[run("build", "succeeded")], [run("build", "failed", evalCase)]]) {
      const { store, candidates } = setup({ runs });
      await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
      expect(await store.getCandidate("ai_AI-5")).toBeNull();
    }
  });

  it("GivenNoCommitAForkAnUnmergedPrOrNoTicket_WhenDelivered_ThenNothingIsRead", async () => {
    const { store, candidates, runs } = setup({});
    const p = project();
    await candidates.ticketMerged(p, "o/r", { ...pr, baseSha: null }, "AI-5");
    await candidates.ticketMerged(p, "o/r", { ...pr, mergeSha: undefined }, "AI-5");
    await candidates.ticketMerged(p, "o/r", { ...pr, fromFork: true }, "AI-5");
    await candidates.ticketMerged(p, "o/r", { ...pr, state: "closed" }, "AI-5");
    await candidates.ticketMerged(p, "o/r", { ...pr, intoDefaultBranch: false }, "AI-5");
    await candidates.ticketMerged(p, "o/r", pr, undefined);
    expect(runs.listForTicket).not.toHaveBeenCalled();
    expect(await store.listCandidates(5)).toEqual([]);
  });

  it("GivenARecordedCase_WhenThePrMergeIsDeliveredAgain_ThenItIsKept", async () => {
    const { store, candidates, codeHost } = setup({});
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect(codeHost.listChangedFiles).toHaveBeenCalledTimes(1);
    expect(await store.listCandidates(5)).toHaveLength(1);
  });

  it("GivenThePrChangedNoTest_WhenRecorded_ThenDroppedWithThatReason", async () => {
    const { store, candidates } = setup({ changed: ["src/board.ts"] });
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      state: "dropped",
      stateReason: DROP_NO_TESTS,
      acceptedBy: null,
    });
  });

  it("GivenTheTestsAreTheSameAtTheBaseCommit_WhenRecorded_ThenTheReplayCantReproduceAndItIsDropped", async () => {
    const files = {
      [`${MERGE}:src/board.test.ts`]: "same",
      [`${BASE}:src/board.test.ts`]: "same",
    };
    const { store, candidates } = setup({ files });
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      state: "dropped",
      stateReason: DROP_SAME_TESTS,
      hiddenTests: ["src/board.test.ts"],
    });
  });

  it("GivenANewTestFile_WhenRecorded_ThenItShowsTheFailureAndIsKept", async () => {
    const files = { [`${MERGE}:src/board.test.ts`]: "new" };
    const { store, candidates } = setup({ files });
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect((await store.getCandidate("ai_AI-5"))?.state).toBe("active");
  });

  it("GivenAutopilotOff_WhenRecorded_ThenItStaysACandidate", async () => {
    const { store, candidates } = setup({});
    await candidates.ticketMerged(project(false), "o/r", pr, "AI-5");
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      state: "candidate",
      acceptedBy: null,
    });
  });

  it("GivenTheRepoCantBeRead_WhenRecorded_ThenACandidateWaitsSayingSo", async () => {
    const { store, candidates } = setup({ readFails: true });
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      state: "candidate",
      stateReason: CHECK_UNREAD,
    });
  });

  it("GivenACutShortFileListing_WhenRecorded_ThenACandidateWaitsInsteadOfBeingDropped", async () => {
    const { store, candidates, codeHost } = setup({ incomplete: true });
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      state: "candidate",
      stateReason: CHECK_UNREAD,
      hiddenTests: [],
    });
    expect(codeHost.readFile).not.toHaveBeenCalled();
  });

  it("GivenAWaitingCandidate_WhenThePrMergeIsDeliveredAgain_ThenItIsCheckedAgainAndAccepted", async () => {
    const { store, candidates, codeHost } = setup({});
    codeHost.listChangedFiles.mockRejectedValueOnce(new Error("GitHub is down"));
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    const waiting = await store.getCandidate("ai_AI-5");
    expect(waiting?.stateReason).toBe(CHECK_UNREAD);

    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");

    expect(codeHost.listChangedFiles).toHaveBeenCalledTimes(2);
    expect(await store.getCandidate("ai_AI-5")).toMatchObject({
      state: "active",
      stateReason: null,
      hiddenTests: ["src/board.test.ts"],
      createdAt: waiting?.createdAt,
    });
  });

  it("GivenWaitingCandidates_WhenAnotherTicketMerges_ThenAutopilotAcceptsThemAndAnUnreadOneIsReadAgain", async () => {
    const { store, candidates, codeHost } = setup({});
    await candidates.ticketMerged(project(false), "o/r", pr, "AI-5");
    codeHost.listChangedFiles.mockRejectedValueOnce(new Error("GitHub is down"));
    await candidates.ticketMerged(project(false), "o/r", { ...pr, number: 8 }, "AI-6");
    expect((await store.getCandidate("ai_AI-5"))?.state).toBe("candidate");
    expect((await store.getCandidate("ai_AI-6"))?.stateReason).toBe(CHECK_UNREAD);

    await candidates.ticketMerged(project(true), "o/r", { ...pr, number: 9 }, "AI-7");

    for (const id of ["ai_AI-5", "ai_AI-6", "ai_AI-7"]) {
      expect(await store.getCandidate(id)).toMatchObject({
        state: "active",
        stateReason: null,
        acceptedBy: "autopilot",
        hiddenTests: ["src/board.test.ts"],
      });
    }
  });

  it("GivenManyWaitingCandidates_WhenAnotherTicketMerges_ThenAtMostTheCapAreReChecked", async () => {
    const { store, candidates } = setup({});
    for (let i = 0; i < RETRY_PER_MERGE + 2; i++) {
      await store.putCandidate(
        taskEvalCandidate({
          id: `ai_AI-${100 + i}`,
          ticketKey: `AI-${100 + i}`,
          state: "candidate",
          acceptedBy: null,
          stateReason: CHECK_UNREAD,
        }),
      );
    }
    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");
    const all = await store.listCandidates(50);
    const waiting = all.filter((c) => c.state === "candidate");
    expect(waiting).toHaveLength(2);
  });

  it("GivenAutopilotOffAndMoreKeptCandidatesThanTheReadCap_WhenAnotherTicketMerges_ThenAnUnreadOneIsStillReadAgain", async () => {
    const { store, candidates, codeHost } = setup({});
    for (let i = 0; i < TASK_EVAL_LIMITS.activeCaseReads + 5; i++) {
      await store.putCandidate(
        taskEvalCandidate({
          id: `ai_AI-${100 + i}`,
          ticketKey: `AI-${100 + i}`,
          state: "candidate",
          acceptedBy: null,
          updatedAt: "2026-12-01T00:00:00.000Z",
        }),
      );
    }
    await store.putCandidate(
      taskEvalCandidate({
        id: "ai_AI-9",
        ticketKey: "AI-9",
        pullRequest: 9,
        baseSha: BASE,
        knownGoodSha: MERGE,
        state: "candidate",
        acceptedBy: null,
        stateReason: CHECK_UNREAD,
      }),
    );

    await candidates.ticketMerged(project(false), "o/r", pr, "AI-5");

    expect(codeHost.listChangedFiles).toHaveBeenCalledWith("o/r", 9);
    expect(await store.getCandidate("ai_AI-9")).toMatchObject({
      state: "candidate",
      stateReason: null,
      hiddenTests: ["src/board.test.ts"],
    });
  });

  it("GivenTheNewestWaitingCandidatesStayUnread_WhenMoreTicketsMerge_ThenAnOlderOneIsStillChecked", async () => {
    const store = new InMemoryTaskEvalStore();
    let minute = 0;
    const clock = () => new Date(Date.UTC(2026, 11, 20, 10, minute++));
    const unreadPrs = new Set([100, 101, 102]);
    const codeHost = {
      listChangedFiles: vi.fn(async (_repo: string, number: number) => {
        if (unreadPrs.has(number)) throw new Error("PR is gone");
        return { items: [{ path: "src/board.test.ts", previousPath: null }], complete: true };
      }),
      readFile: vi.fn(async (_repo: string, _path: string, ref: string) =>
        ref === MERGE ? "new test" : null,
      ),
    };
    const candidates = new TaskEvalCandidates(
      store,
      { listForTicket: vi.fn(async () => [run("build", "failed")]) },
      { getTicketByKey: vi.fn(async () => ({ id: "t1", title: "Fix the board" }) as Ticket) },
      codeHost,
      clock,
    );
    const waitingCase = (n: number, m: number, updatedDay = 1) =>
      taskEvalCandidate({
        id: `ai_AI-${n}`,
        ticketKey: `AI-${n}`,
        pullRequest: n,
        baseSha: BASE,
        knownGoodSha: MERGE,
        state: "candidate",
        acceptedBy: null,
        stateReason: CHECK_UNREAD,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, m)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 11, updatedDay, 0, m)).toISOString(),
      });
    // The oldest case, checked most recently, is readable now; the newest 3 never are.
    await store.putCandidate(waitingCase(50, 0, 2));
    for (const [i, n] of [100, 101, 102].entries()) await store.putCandidate(waitingCase(n, i + 1));

    await candidates.ticketMerged(project(), "o/r", { ...pr, number: 7 }, "AI-5");
    await candidates.ticketMerged(project(), "o/r", { ...pr, number: 8 }, "AI-6");

    expect((await store.getCandidate("ai_AI-50"))?.state).toBe("active");
    for (const n of [100, 101, 102]) {
      expect((await store.getCandidate(`ai_AI-${n}`))?.stateReason).toBe(CHECK_UNREAD);
    }
  });

  it("GivenTheProjectHasTheMostActiveCases_WhenANewOneIsAccepted_ThenTheOldestRetires", async () => {
    const { store, candidates } = setup({});
    const cap = TASK_EVAL_LIMITS.activeCasesPerProject;
    for (let i = 0; i < cap; i++) {
      const at = new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
      await store.putCandidate(
        taskEvalCandidate({ id: `ai_AI-${100 + i}`, ticketKey: `AI-${100 + i}`, createdAt: at }),
      );
    }
    await store.putCandidate(taskEvalCandidate({ id: "medi_MEDI-1", projectId: "medi" }));

    await candidates.ticketMerged(project(), "o/r", pr, "AI-5");

    expect(await store.listActiveCandidates("ai")).toHaveLength(cap);
    expect(await store.getCandidate("ai_AI-100")).toMatchObject({
      state: "retired",
      stateReason: expect.stringContaining("AI-5") as unknown,
    });
    expect((await store.getCandidate("ai_AI-101"))?.state).toBe("active");
    expect((await store.getCandidate("medi_MEDI-1"))?.state).toBe("active");
  });
});

describe("failureOf and hiddenTestsOf", () => {
  it("GivenRuns_WhenRead_ThenAFailedBuildWinsOverAFixTask", () => {
    expect(failureOf([run("fix", "succeeded"), run("build", "failed")])).toBe("build_failed");
    expect(failureOf([run("build", "cancelled")])).toBeNull();
  });

  it("GivenChangedPaths_WhenFiltered_ThenOnlyTestFilesWithinTheCap", () => {
    expect(
      hiddenTestsOf([
        "src/a.ts",
        "src/a.test.ts",
        "web/b.spec.tsx",
        "pkg/c_test.go",
        "tests/test_d.py",
        "src/__tests__/e.js",
        "../escape.test.ts",
      ]),
    ).toEqual([
      "src/a.test.ts",
      "web/b.spec.tsx",
      "pkg/c_test.go",
      "tests/test_d.py",
      "src/__tests__/e.js",
    ]);
    const many = Array.from({ length: 30 }, (_, i) => `src/t${i}.test.ts`);
    expect(hiddenTestsOf(many)).toHaveLength(TASK_EVAL_LIMITS.hiddenTests);
  });
});
