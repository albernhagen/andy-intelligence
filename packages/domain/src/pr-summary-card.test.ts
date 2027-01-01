import type {
  ChangedFile,
  CodeHostEvent,
  Listing,
  Project,
  PullRequest,
  Run,
  Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  PR_CARD_END,
  PR_CARD_MAX_TASKS,
  PR_CARD_START,
  PrSummaryCards,
  cell,
  netCodeLines,
  renderPrCard,
  withPrCard,
  type PrCardInput,
} from "./pr-summary-card";
import { descriptionFirstLine } from "@andy/contracts";
import { parseReleaseNote } from "./release-note";

const APP = "https://ai.andybernhagen.com";

const ticket = (over: Partial<Ticket> = {}): Ticket =>
  ({
    id: "t-665",
    key: "AI-665",
    title: "PRs show a live summary card",
    type: "feature",
    size: "M",
    stage: "ready_for_review",
    acceptanceCriteria: ["The card shall show cost.", "The card shall show the model."],
    risk: null,
    riskReason: null,
    confidence: null,
    confidenceReason: null,
    parentId: "t-664",
    milestoneId: null,
    ...over,
  }) as Ticket;

const run = (over: Partial<Run> = {}): Run =>
  ({
    step: "build",
    route: { harness: "claude-code", provider: "claude-api", model: "claude-opus-5-5" },
    tier: "strong",
    status: "succeeded",
    costUsd: 1.2,
    costIsEstimate: false,
    usage: {
      inputTokens: 100_000,
      outputTokens: 8_000,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 0,
    },
    ...over,
  }) as Run;

const input = (over: Partial<PrCardInput> = {}): PrCardInput => ({
  appUrl: APP,
  projectId: "ai",
  ticket: ticket(),
  epic: { key: "AI-664", title: "Give every PR a rich summary" },
  milestone: { id: "m5", name: "M5: Managed projects" },
  runs: [
    run(),
    run({
      step: "refine",
      tier: "cheap",
      route: { harness: "direct", provider: "claude-api", model: "claude-haiku-5-5" },
      costUsd: 0.03,
      usage: null,
    }),
  ],
  ...over,
});

describe("the model shown (AI-1420)", () => {
  it("GivenATaskOnAFamilyName_WhenTheCardIsWritten_ThenItNamesTheVersionThatRan", () => {
    const opus = { harness: "claude-code", provider: "claude-sub", model: "opus" } as const;
    const card = renderPrCard(
      input({ runs: [run({ route: opus, modelVersion: "claude-opus-5-6" })] }),
    );
    expect(card).toContain("claude-opus-5-6 · strong tier");
    expect(card).toContain("| build | claude-opus-5-6 |");
  });
});

describe("cell", () => {
  it("GivenHostileText_WhenEscaped_ThenNoTableBreakMentionHtmlOrNewline", () => {
    const out = cell("a | b\n<img src=x> @andy [x](y) `c`");
    expect(out).not.toContain("\n");
    expect(out).toContain("\\|");
    expect(out).not.toContain("<img");
    expect(out).toContain("@​andy");
    expect(out).toContain("\\[x\\]");
    expect(out).not.toMatch(/(^|[^\\])`/);
  });

  it("GivenClosingKeywordsReferencesOrUrls_WhenEscaped_ThenNoneStaysLive", () => {
    // Security review on PR 686: a criterion must not close an issue or link out.
    const out = cell(
      "Closes https://github.com/o/r/issues/5, fixes #6, resolves o/r#7, see www.evil.example",
    );
    expect(out).not.toContain("://");
    expect(out).not.toMatch(/#\d/);
    expect(out).not.toMatch(/www\./i);
    const more = cell("Fixes GH-12, closed gh-3, Resolved #4");
    expect(more).not.toMatch(/\bgh-\d/i);
    expect(more).not.toMatch(/\b(close|fix|resolve)(s|d|ed)?\b/i);
  });

  it("GivenLongText_WhenEscaped_ThenCapped", () => {
    expect(cell("x".repeat(500)).length).toBeLessThanOrEqual(200);
  });
});

describe("token-like text on the card (AI-1555)", () => {
  // Built from parts so no scanner reads this file as holding a key.
  const key = "ghp_" + "a1B2".repeat(10);

  it("GivenATokenInTheTicketAndEpicTitles_WhenRendered_ThenAPlaceholderStandsForIt", () => {
    const card = renderPrCard(
      input({
        ticket: ticket({ title: `Rotate ${key}` }),
        epic: { key: "AI-664", title: `Retire ${key}` },
      }),
    );
    expect(card).not.toContain("a1B2");
    expect(card).toContain("AI-665: Rotate \\[redacted\\]");
    expect(card).toContain("AI-664: Retire \\[redacted\\]");
  });

  it("GivenATokenAcrossTheCellCap_WhenEscaped_ThenNoPartOfItIsLeft", () => {
    expect(cell(`${"x".repeat(180)} ${key}`)).not.toContain("ghp");
  });
});

describe("renderPrCard", () => {
  it("GivenATicketWithRuns_WhenRendered_ThenDeepLinksModelTierAndCost", () => {
    const card = renderPrCard(input());
    expect(card.startsWith(PR_CARD_START)).toBe(true);
    expect(card.endsWith(PR_CARD_END)).toBe(true);
    expect(card).toContain(`(${APP}/p/ai/t/AI-665)`);
    expect(card).toContain(`(${APP}/p/ai/t/AI-664)`);
    expect(card).toContain(`(${APP}/p/ai/m/m5)`);
    expect(card).toContain("Feature · Size M · In review");
    expect(card).toContain("claude-opus-5-5 · strong tier · latest agent task: build");
    expect(card).toContain("$1.23 · paid · 2 agent tasks · 120k tokens in, 8k out");
    expect(card).toContain("| refine | claude-haiku-5-5 | cheap | succeeded | $0.03 |");
    expect(card).toContain("1. The card shall show cost.");
  });

  it("GivenNoRunsEpicOrMilestone_WhenRendered_ThenSaysSoPlainly", () => {
    const card = renderPrCard(input({ runs: [], epic: null, milestone: null }));
    expect(card).toContain("| **Epic** | None |");
    expect(card).toContain("| **Milestone** | None |");
    expect(card).toContain("No agent task yet: written in a session or by hand");
    expect(card).toContain("| **Cost** | Not tracked: no agent tasks (built in a session");
    expect(card).not.toContain("$0.00");
  });

  it("GivenOnlyARefineTask_WhenRendered_ThenTheCostSaysSessionWorkIsNotTracked", () => {
    // AI-745: a session built the code; only refine's cost is known.
    const card = renderPrCard(
      input({ runs: [run({ step: "refine", costUsd: 0.03, usage: null })] }),
    );
    expect(card).toContain("$0.03 · paid · 1 agent task · agent tasks only");
  });

  it("GivenUnknownAndRunningTasks_WhenRendered_ThenCountedNotPricedAtZero", () => {
    const card = renderPrCard(
      input({ runs: [run({ status: "running", costUsd: null }), run({ costUsd: null })] }),
    );
    expect(card).toContain("1 with unknown cost");
    expect(card).toContain("1 still running");
  });

  it("GivenManyTasks_WhenRendered_ThenListCappedTotalsKept", () => {
    const runs = Array.from({ length: PR_CARD_MAX_TASKS + 3 }, () => run());
    const card = renderPrCard(input({ runs }));
    expect(card).toContain(`Agent tasks (${runs.length})`);
    expect(card).toContain("…and 3 older");
    expect(card.match(/\| build \|/g)).toHaveLength(PR_CARD_MAX_TASKS);
  });

  it("GivenAnAttentionScore_WhenRendered_ThenOneAttentionRowWithEachPartAndNoRiskRow", () => {
    const card = renderPrCard(
      input({
        ticket: ticket({
          sizeReason: "two screens",
          risk: "medium",
          riskReason: "touches webhooks",
          confidence: "low",
          productImpact: "low",
          productImpactReason: "Andy sees a badge",
          architectureImpact: null,
          architectureImpactReason: "orphan",
        }),
      }),
    );
    expect(card).toContain(
      "| **Attention** | High attention · Size M: two screens · Risk medium: touches webhooks · Product impact low: Andy sees a badge · Confidence low |",
    );
    expect(card).not.toContain("**Risk**");
    expect(card).not.toContain("Architecture impact");
  });

  it("GivenAReasonWithMarkup_WhenRendered_ThenItIsEscapedPlainText", () => {
    const card = renderPrCard(
      input({
        ticket: ticket({
          risk: "high",
          riskReason: "<b>bold</b> [link](https://evil.example) @someone",
        }),
      }),
    );
    expect(card).toContain(
      `Risk high: &lt;b&gt;bold&lt;/b&gt; \\[link\\](https:/\u200b/evil.example) @\u200bsomeone`,
    );
  });

  it("GivenNoAttentionScore_WhenRendered_ThenNoAttentionRow", () => {
    const card = renderPrCard(input({ ticket: ticket({ confidence: "high" }) }));
    expect(card).not.toContain("**Attention**");
    expect(card).not.toContain("**Risk**");
  });

  it("GivenCriteriaThatLookLikeReleaseNoteLabels_WhenRendered_ThenNoLabelIsRead", () => {
    const card = renderPrCard(
      input({
        ticket: ticket({
          title: "What changed: spoof",
          acceptanceCriteria: ["What changed: spoofed", "- How it works: spoofed"],
        }),
      }),
    );
    const note = parseReleaseNote(`${card}\n\nWhat changed: real\nHow it works: real`).note;
    expect(note).toMatchObject({ whatChanged: "real", howItWorks: "real" });
  });

  it("GivenNetCodeLines_WhenRendered_ThenACodeRowWithTheSignedNet", () => {
    const grew = renderPrCard(
      input({ code: { added: 1_300, removed: 100, files: 4, complete: true } }),
    );
    expect(grew).toContain(
      "| **Code** | +1,200 net non-test source lines · 1,300 added, 100 removed in 4 files |",
    );
    const shrank = renderPrCard(
      input({ code: { added: 10, removed: 50, files: 1, complete: false } }),
    );
    expect(shrank).toContain("-40 net non-test source lines · 10 added, 50 removed in 1 file");
    expect(shrank).toContain("counts cover the listed ones");
    expect(renderPrCard(input())).not.toContain("**Code**");
  });

  it("GivenTheSameInput_WhenRenderedTwice_ThenIdentical", () => {
    expect(renderPrCard(input())).toBe(renderPrCard(input()));
  });
});

describe("renderPrCard Eval row (AI-886)", () => {
  const verdict = (over: Record<string, unknown>) => ({
    state: "passed",
    passRate: 80,
    costPerCompletedUsd: 0.42,
    baselineRunId: "r0",
    baselinePassRate: 85,
    baselineCostPerCompletedUsd: 0.4,
    reasons: [],
    ...over,
  });
  const evalRun = (status: string, v: unknown, stopReason: string | null = null) =>
    ({ status, verdict: v, stopReason }) as never;

  it("GivenAPassingRun_WhenRendered_ThenPassRateCostVerdictAndLink", () => {
    const card = renderPrCard(input({ evalRun: evalRun("finished", verdict({})) }));
    expect(card).toContain(
      `| **Eval** | Passed · 80% pass rate · $0.42 per passed case · main run 85%, $0.40 · [run](${APP}/settings/models) |`,
    );
  });

  it("GivenAFailingRun_WhenRendered_ThenFailedWithReasons", () => {
    const v = verdict({
      state: "failed",
      passRate: 60,
      costPerCompletedUsd: null,
      reasons: ["Pass rate fell 25 points, from 85% to 60%."],
    });
    const card = renderPrCard(input({ evalRun: evalRun("finished", v) }));
    expect(card).toContain(
      "| **Eval** | Failed · 60% pass rate · no case passed · main run 85%, $0.40",
    );
    expect(card).toContain("Pass rate fell 25 points");
  });

  it("GivenARunStillGoing_WhenRendered_ThenRunning", () => {
    const card = renderPrCard(input({ evalRun: evalRun("running", null) }));
    expect(card).toContain(`| **Eval** | Running · [run](${APP}/settings/models) |`);
  });

  it("GivenAStoppedRunWithoutVerdict_WhenRendered_ThenNoResultWithReason", () => {
    const card = renderPrCard(input({ evalRun: evalRun("stopped", null, "Cost cap hit") }));
    expect(card).toContain(
      `| **Eval** | No result, the run stopped: Cost cap hit · [run](${APP}/settings/models) |`,
    );
    const bare = renderPrCard(input({ evalRun: evalRun("failed", null) }));
    expect(bare).toContain(
      `| **Eval** | No result, the run failed · [run](${APP}/settings/models) |`,
    );
  });

  it("GivenNoRun_WhenRendered_ThenNoEvalRow", () => {
    expect(renderPrCard(input())).not.toContain("**Eval**");
    expect(renderPrCard(input({ evalRun: null }))).not.toContain("**Eval**");
  });
});

describe("netCodeLines", () => {
  it("GivenSourceTestAndDocFiles_WhenCounted_ThenOnlySourceLinesCount", () => {
    const code = netCodeLines({
      items: [
        { path: "packages/domain/src/a.ts", previousPath: null, additions: 40, deletions: 10 },
        { path: "apps/web/src/b.tsx", previousPath: null, additions: 5, deletions: 25 },
        { path: "packages/domain/src/a.test.ts", previousPath: null, additions: 90, deletions: 0 },
        { path: "apps/web/e2e/c.ts", previousPath: null, additions: 30, deletions: 0 },
        { path: "docs/features/x.md", previousPath: null, additions: 12, deletions: 1 },
      ],
      complete: true,
    });
    expect(code).toEqual({ added: 45, removed: 35, files: 2, complete: true });
  });

  it("GivenASourceFileWithoutCounts_WhenCounted_ThenNullNotAPartialSum", () => {
    expect(
      netCodeLines({ items: [{ path: "src/a.ts", previousPath: null }], complete: true }),
    ).toBeNull();
  });
});

describe("withPrCard", () => {
  const card = renderPrCard(input());
  const session = [
    "<!-- claude-projects-attribution: {} -->",
    "_Requested by **Andy** · thread_",
    "",
    "Ticket: https://ai.andybernhagen.com/p/ai/t/AI-665",
    "",
    "What changed: x",
    "How it works: y",
  ].join("\n");

  it("GivenASessionBody_WhenCardAdded_ThenAfterTheTicketLineAndFirstLineKept", () => {
    const out = withPrCard(session, card);
    expect(descriptionFirstLine(out)).toBe(descriptionFirstLine(session));
    expect(out.indexOf(PR_CARD_START)).toBeGreaterThan(out.indexOf("Ticket:"));
    expect(out.indexOf(PR_CARD_START)).toBeLessThan(out.indexOf("What changed:"));
    expect(parseReleaseNote(out).problems).toEqual(parseReleaseNote(session).problems);
  });

  it("GivenAWrappedReleaseNoteAsTheFirstParagraph_WhenCardAdded_ThenTheNoteReadsTheSame", () => {
    // Adversarial review on PR 686: the card must not split a wrapped label's value.
    const wrapped =
      "What changed: Andy can now\nsee the cost of each PR.\nHow it works: a card.\n\nMore.";
    const out = withPrCard(wrapped, card);
    expect(parseReleaseNote(out)).toEqual(parseReleaseNote(wrapped));
    expect(out.indexOf(PR_CARD_START)).toBeGreaterThan(out.indexOf("How it works"));
    expect(out.indexOf(PR_CARD_START)).toBeLessThan(out.indexOf("More."));
  });

  it("GivenACardAlready_WhenAddedAgain_ThenReplacedInPlaceNotDuplicated", () => {
    const once = withPrCard(session, card);
    const newer = renderPrCard(input({ runs: [] }));
    const twice = withPrCard(once, newer);
    expect(twice.split(PR_CARD_START)).toHaveLength(2);
    expect(twice).toContain("No agent task yet");
    expect(withPrCard(twice, newer)).toBe(twice);
  });

  it("GivenAnOlderCardVersion_WhenAdded_ThenReplaced", () => {
    const old = `Ticket: x\n\n<!-- andy-intelligence:pr-summary v0 -->\nold\n${PR_CARD_END}\nrest`;
    const out = withPrCard(old, card);
    expect(out).not.toContain("old\n");
    expect(out).toContain("rest");
  });

  it("GivenAnEmptyBody_WhenCardAdded_ThenTheCardAlone", () => {
    expect(withPrCard("", card)).toBe(`${card}\n`);
    expect(withPrCard("<!-- only a comment -->", card)).toBe(
      `<!-- only a comment -->\n\n${card}\n`,
    );
  });
});

type PrEvent = Extract<CodeHostEvent, { kind: "pull_request" }>;

const prEvent = (action: string, pr: Partial<PullRequest> = {}): PrEvent => ({
  kind: "pull_request",
  deliveryId: "d-1",
  projectId: "ai",
  repo: "albernhagen/andy-intelligence",
  action,
  receivedAt: "2026-12-08T12:00:00.000Z",
  pullRequest: {
    number: 70,
    state: "open",
    draft: false,
    title: "AI-665: card",
    bodyFirstLine: "https://ai.andybernhagen.com/p/ai/t/AI-665",
    fromFork: false,
    intoDefaultBranch: true,
    headRef: "claude/project-thread-x",
    headSha: "abc",
    baseRef: "main",
    url: "https://github.com/albernhagen/andy-intelligence/pull/70",
    ...pr,
  },
});

describe("PrSummaryCards", () => {
  const project = { id: "ai", key: "AI" } as Project;
  const tickets = new Map<string, Ticket>([
    ["t-665", ticket()],
    [
      "t-664",
      ticket({
        id: "t-664",
        key: "AI-664",
        title: "Give every PR a rich summary",
        type: "epic",
        parentId: null,
        milestoneId: "m5",
      }),
    ],
  ]);

  function cards(
    body = "https://ai.andybernhagen.com/p/ai/t/AI-665\n\nWhat changed: x",
    listChangedFiles: () => Promise<Listing<ChangedFile>> = async () => ({
      items: [{ path: "src/a.ts", previousPath: null, additions: 12, deletions: 2 }],
      complete: true,
    }),
  ) {
    const state = { body, writes: 0, fileReads: 0 };
    const service = new PrSummaryCards({
      appUrl: APP,
      tracker: {
        getTicketByKey: async (_p, key) => [...tickets.values()].find((t) => t.key === key) ?? null,
        getTicket: async (_p, id) => tickets.get(id) ?? null,
      },
      runs: { listForTicket: async () => [run()] },
      milestones: {
        get: async (_p, id) => (id === "m5" ? ({ id, name: "M5: Managed" } as never) : null),
      },
      codeHost: {
        getPullRequestDetails: async () => ({ body: state.body, mergedBy: null, mergedAt: null }),
        listChangedFiles: async () => {
          state.fileReads++;
          return listChangedFiles();
        },
        editPullRequestBody: async (_r, _n, edit) => {
          const next = edit(state.body);
          if (next === null) return "skipped";
          if (next === state.body) return "unchanged";
          state.body = next;
          state.writes++;
          return "written";
        },
      },
    });
    return { service, state };
  }

  it("GivenALinkedPrOpened_WhenRefreshed_ThenCardWithEpicAndMilestoneWrittenOnce", async () => {
    const { service, state } = cards();
    expect(await service.refresh(prEvent("opened"), project)).toEqual({
      result: "written",
      ticket: "AI-665",
    });
    expect(state.body).toContain(`(${APP}/p/ai/m/m5)`);
    expect(state.body).toContain("AI-664: Give every PR");
    expect(state.body).toContain("| **Code** | +10 net non-test source lines");
    // Our own write comes back as `edited`: the card is there, so nothing is read or written.
    expect((await service.refresh(prEvent("edited"), project)).reason).toBe("present");
    expect((await service.refresh(prEvent("synchronize"), project)).reason).toBe("present");
    expect(state.writes).toBe(1);
    expect(state.fileReads).toBe(1);
  });

  it("GivenTheFileListFails_WhenRefreshed_ThenTheCardIsWrittenWithoutACodeRow", async () => {
    const { service, state } = cards(undefined, async () => {
      throw new Error("rate limited");
    });
    expect((await service.refresh(prEvent("opened"), project)).result).toBe("written");
    expect(state.body).toContain(PR_CARD_START);
    expect(state.body).not.toContain("**Code**");
  });

  it("GivenAPushAfterSomeoneRemovedTheCard_WhenRefreshed_ThenRestored", async () => {
    const { service, state } = cards();
    expect((await service.refresh(prEvent("synchronize"), project)).result).toBe("written");
    expect(state.body).toContain(PR_CARD_START);
  });

  it("GivenActionsTheCardDoesNotFollow_WhenRefreshed_ThenIgnored", async () => {
    const { service } = cards();
    for (const e of [
      prEvent("labeled"),
      prEvent("closed", { state: "closed" }),
      prEvent("synchronize", { state: "closed" }),
    ]) {
      expect((await service.refresh(e, project)).reason).toBe("action");
    }
    expect(PrSummaryCards.follows(prEvent("closed", { state: "merged" }))).toBe(true);
  });

  it("GivenAForkUnlinkedOrUnknownTicket_WhenRefreshed_ThenNothingWritten", async () => {
    const { service, state } = cards();
    expect((await service.refresh(prEvent("opened", { fromFork: true }), project)).reason).toBe(
      "fork",
    );
    expect(
      (await service.refresh(prEvent("opened", { bodyFirstLine: "no key" }), project)).reason,
    ).toBe("no_key");
    expect(
      (await service.refresh(prEvent("opened", { bodyFirstLine: "AI-999" }), project)).reason,
    ).toBe("no_ticket");
    expect(state.writes).toBe(0);
  });

  it("GivenAnOverlongDescription_WhenRefreshed_ThenLeftAlone", async () => {
    const { service, state } = cards(`AI-665\n${"x".repeat(60_001)}`);
    expect(await service.refresh(prEvent("opened"), project)).toMatchObject({
      result: "ignored",
      reason: "skipped",
    });
    expect(state.writes).toBe(0);
  });
});

describe("PrSummaryCards eval row (AI-886)", () => {
  const project = { id: "ai", key: "AI" } as Project;
  const finished = (pullRequest: number, passRate: number) =>
    ({
      id: `r${pullRequest}`,
      status: "finished",
      pullRequest,
      stopReason: null,
      verdict: {
        state: "no_baseline",
        passRate,
        costPerCompletedUsd: 0.5,
        baselineRunId: null,
        baselinePassRate: null,
        baselineCostPerCompletedUsd: null,
        reasons: [],
      },
    }) as never;

  async function written(repo: string, recent: unknown[], fail = false) {
    let body = "https://ai.andybernhagen.com/p/ai/t/AI-665\n\nWhat changed: x";
    const service = new PrSummaryCards({
      appUrl: APP,
      tracker: {
        getTicketByKey: async () => ticket(),
        getTicket: async () => null,
      },
      runs: { listForTicket: async () => [run()] },
      milestones: null,
      codeHost: {
        getPullRequestDetails: async () => ({ body, mergedBy: null, mergedAt: null }),
        listChangedFiles: async () => ({ items: [], complete: true }),
        editPullRequestBody: async (_r, _n, edit) => {
          body = edit(body) ?? body;
          return "written";
        },
      },
      evals: {
        store: {
          listRecent: async () => {
            if (fail) throw new Error("store down");
            return recent as never;
          },
        },
        repo: "albernhagen/andy-intelligence",
      },
    });
    await service.refresh({ ...prEvent("opened"), repo }, project);
    return body;
  }

  it("GivenAFinishedRunOnThePr_WhenCardRefreshed_ThenItsEvalRowShowsNewestRun", async () => {
    const body = await written("albernhagen/andy-intelligence", [
      finished(70, 90),
      finished(70, 50),
    ]);
    expect(body).toContain("90% pass rate");
    expect(body).not.toContain("50% pass rate");
  });

  it("GivenNoRunForThePrOrAnotherRepo_WhenCardRefreshed_ThenNoEvalRow", async () => {
    expect(await written("albernhagen/andy-intelligence", [finished(71, 90)])).not.toContain(
      "**Eval**",
    );
    expect(await written("albernhagen/other", [finished(70, 90)])).not.toContain("**Eval**");
  });

  it("GivenTheEvalStoreFails_WhenCardRefreshed_ThenCardWritesWithoutEvalRow", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const body = await written("albernhagen/andy-intelligence", [], true);
    expect(body).toContain(PR_CARD_END);
    expect(body).not.toContain("**Eval**");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("eval runs not read"));
    log.mockRestore();
  });
});
