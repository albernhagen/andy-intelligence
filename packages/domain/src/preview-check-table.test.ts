import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type StoredPreviewVerdict,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewCheckReports } from "./preview-check-reports";
import {
  PREVIEW_TABLE_END,
  PREVIEW_TABLE_START,
  previewResultsKey,
  renderPreviewResults,
  renderPreviewTable,
  withPreviewTable,
} from "./preview-check-table";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/** AI-880 (ADR-0458): an accepted preview verdict as the PR's table and a ticket comment. */
const HEAD = "a".repeat(40);
const NEWER = "b".repeat(40);
const LOG = "https://github.com/acme/medi/actions/runs/1";

const verdict = (result: "pass" | "fail" = "pass", caption = "The page"): StoredPreviewVerdict => ({
  summary: "It shows.",
  verdict: result,
  tickets: [
    {
      key: "MEDI-1",
      verdict: result,
      criteria: [
        {
          criterion: "The page shall show it",
          result,
          reason: "",
          evidence: [{ kind: "response", detail: "GET / 200" }],
          screenshots: [{ path: "home.png", caption }],
        },
        {
          criterion: "The admin page shall need a sign-in",
          result: "skipped",
          reason: "No test account",
          evidence: [],
          screenshots: [],
        },
      ],
    },
  ],
});
const input = (v = verdict(), gitSha = HEAD) => ({ verdict: v, gitSha, logUrl: LOG });

describe("renderPreviewResults", () => {
  it("GivenAVerdict_ThenEachCriterionIsOneRowWithItsResultAndWhatTheAgentSaw", () => {
    const text = renderPreviewResults(input());

    expect(text).toContain("### Preview check: passed");
    expect(text).toContain("Checked `aaaaaaa`");
    expect(text).toContain(
      "| MEDI-1 | The page shall show it | ✅ pass | response: GET / 200 · screenshot: The page |",
    );
    expect(text).toContain("| ⏭️ skipped | No test account |");
    expect(text).toContain(`Screenshots are in the task's artifacts: [the task's log](${LOG}).`);
  });

  it("GivenThePr_WhenRendered_ThenTheScreenshotsPointToItsArtifactsTab", () => {
    const text = renderPreviewResults({ ...input(), pr: 42 });
    const repo = LOG.split("/").slice(3, 5).join("/");
    expect(text).toContain(
      `Screenshots: \`preview-check\` on the PR's [Artifacts tab](https://github.com/${repo}/pull/42/artifacts), published when the task ends; also in [the task's log](${LOG}).`,
    );
  });

  it("GivenABadLogUrlOrPr_WhenRendered_ThenNoArtifactsLink", () => {
    expect(
      renderPreviewResults({ ...input(), logUrl: "https://evil.test/x", pr: 42 }),
    ).not.toContain("/artifacts");
    expect(renderPreviewResults({ ...input(), pr: 0 })).not.toContain("/artifacts");
  });

  it("GivenModelTextThatTriesToBreakOut_ThenItIsEscaped", () => {
    const text = renderPreviewResults(
      input(verdict("pass", "| @andy see https://evil.example <img>")),
    );

    expect(text).not.toContain("@andy");
    expect(text).not.toContain("https://evil");
    expect(text).not.toContain("<img>");
    expect(text).toContain("\\|");
  });

  it("GivenALogThatIsNotOnGitHub_ThenItIsNotLinked", () => {
    for (const logUrl of [
      "https://evil.example/log",
      "https://github.com/a/b/actions/runs/1) [x](https://evil.example",
    ]) {
      expect(renderPreviewResults({ ...input(), logUrl })).not.toContain("evil");
    }
  });
});

describe("withPreviewTable", () => {
  it("GivenADescriptionWithoutATable_ThenTheTableIsAppendedAndTheRestIsUnchanged", () => {
    const body = "Intro line\n\n## Summary\nText";
    const next = withPreviewTable(body, renderPreviewTable(input()))!;

    expect(next.startsWith(`${body}\n\n${PREVIEW_TABLE_START}`)).toBe(true);
    expect(next.trimEnd().endsWith(PREVIEW_TABLE_END)).toBe(true);
  });

  it("GivenATableFromAnOlderHead_ThenItIsReplacedNotAdded", () => {
    const before = "Intro";
    const after = "\n\n## Risks\nNone";
    const body = `${before}\n\n${renderPreviewTable(input())}${after}`;

    const next = withPreviewTable(body, renderPreviewTable(input(verdict("fail"), NEWER)))!;

    expect(next.split(PREVIEW_TABLE_START)).toHaveLength(2);
    expect(next).toContain("Checked `bbbbbbb`");
    expect(next).not.toContain("Checked `aaaaaaa`");
    expect(next.startsWith(`${before}\n\n`)).toBe(true);
    expect(next.endsWith(after)).toBe(true);
  });

  it("GivenAnEditRemovedTheEndMarker_ThenTheOrphanStartIsDroppedAndNoTextIsLost", () => {
    const orphan = `Intro\n\n${PREVIEW_TABLE_START}\nold table\n\n## Risks\nKeep me`;

    const once = withPreviewTable(orphan, renderPreviewTable(input()))!;
    const twice = withPreviewTable(once, renderPreviewTable(input(verdict("fail"), NEWER)))!;

    expect(once.split(PREVIEW_TABLE_START)).toHaveLength(2);
    expect(twice).toContain("## Risks\nKeep me");
    expect(twice).toContain("Checked `bbbbbbb`");
    expect(twice.split(PREVIEW_TABLE_START)).toHaveLength(2);
  });

  it("GivenADescriptionNearGitHubsLimit_ThenNothingIsWritten", () => {
    expect(withPreviewTable("x".repeat(60_000), renderPreviewTable(input()))).toBeNull();
  });
});

describe("previewResultsKey", () => {
  it("GivenOnlyNewWordsForTheSameResults_ThenTheKeyIsTheSame", () => {
    const reworded = { ...verdict(), summary: "Other words." };
    expect(previewResultsKey(reworded)).toBe(previewResultsKey(verdict()));
    expect(previewResultsKey(verdict("fail"))).not.toBe(previewResultsKey(verdict()));
  });
});

describe("an accepted preview verdict", () => {
  const REPO = {
    fullName: "acme/medi",
    defaultBranch: "main",
    private: true,
    url: "https://github.com/acme/medi",
  };
  const NOW = new Date("2026-12-22T12:00:00.000Z");
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let reports: PreviewCheckReports;
  let projectId: string;
  let ticket: Ticket;

  const setHead = (headSha: string, body = "Intro") => {
    const pr = host.pullRequests.get(7)!;
    pr.pullRequest = { ...pr.pullRequest, headSha };
    pr.details = { body, mergedBy: null, mergedAt: null };
  };
  const prBody = () => host.pullRequests.get(7)!.details!.body;
  const resultComments = async () =>
    (await tracker.listEvents(projectId, ticket.id)).filter((e) =>
      String(e.body ?? "").startsWith("### Preview check"),
    );

  /** A preview check of `head` that reports `v` (with the ticket's own key). */
  async function check(head: string, v: StoredPreviewVerdict) {
    await reports.reported((await tracker.getProject(projectId))!, REPO.fullName, {
      pr: 7,
      headSha: head,
      url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app",
    });
    const run = (await store.listForTicket(projectId, ticket.id, "preview-check")).find(
      (r) => r.status === "queued",
    )!;
    await store.update(run.id, { links: { executorRun: LOG } }, ["queued"]);
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "ignored",
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      output: { ...v, tickets: v.tickets.map((t) => ({ ...t, key: ticket.key })), blockers: [] },
    });
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    store = new InMemoryRunStore(() => NOW);
    host = new InMemoryCodeHost([REPO]);
    const executor = new WorkflowExecutor(host);
    runs = new RunService(tracker, store, executor, () => NOW, null, null, host);
    reports = new PreviewCheckReports({
      tracker,
      runs: store,
      codeHost: host,
      starts: runs,
      now: () => NOW,
    });
    projectId = (await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 2 });
    ticket = await tracker.createTicket(
      projectId,
      { type: "feature", title: "Show it", acceptanceCriteria: ["The page shall show it"] },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "system",
    );
    const prUrl = `${REPO.url}/pull/7`;
    const build = await store.create({
      projectId,
      ticketId: ticket.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: "strong",
      deadline: null,
      prompt: "p",
      maxTurns: 1,
    });
    await store.update(build.id, { status: "succeeded", links: { pullRequest: prUrl } }, [
      "queued",
    ]);
    host.pullRequests.set(7, {
      pullRequest: {
        number: 7,
        state: "open",
        draft: false,
        title: "Show it",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: `agent/${ticket.key}/r1`,
        headSha: HEAD,
        baseRef: "main",
        url: prUrl,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    setHead(HEAD);
  });

  it("GivenAVerdictForThePrsHead_ThenThePrGetsTheTableAndTheTicketOneComment", async () => {
    await check(HEAD, verdict());

    expect(prBody()).toContain(`Intro\n\n${PREVIEW_TABLE_START}`);
    expect(prBody()).toContain("✅ pass");
    const comments = await resultComments();
    expect(comments).toHaveLength(1);
    expect(String(comments[0]!.body)).toContain("Model-written, untrusted");
  });

  it("GivenANewerHead_WhenItIsChecked_ThenTheTableIsReplacedAndAChangedResultCommentsAgain", async () => {
    await check(HEAD, verdict());
    setHead(NEWER, prBody());
    await check(NEWER, verdict("fail"));

    expect(prBody().split(PREVIEW_TABLE_START)).toHaveLength(2);
    expect(prBody()).toContain("❌ fail");
    expect(await resultComments()).toHaveLength(2);
  });

  // AI-881: the agent PR is draft while its preview check runs; only a passing check readies it.
  const isDraft = () => host.pullRequests.get(7)!.pullRequest.draft;

  it("GivenANonDraftAgentPr_WhenItsPreviewCheckStarts_ThenThePrIsTurnedToDraft", async () => {
    await reports.reported((await tracker.getProject(projectId))!, REPO.fullName, {
      pr: 7,
      headSha: HEAD,
      url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app",
    });
    expect(isDraft()).toBe(true);
  });

  it("GivenADraftAgentPr_WhenItsPreviewCheckPassesOrSkipsEveryCriterion_ThenItIsMarkedReady", async () => {
    await check(HEAD, verdict());
    expect(isDraft()).toBe(false);
  });

  it("GivenADraftAgentPr_WhenItsPreviewCheckFails_ThenItStaysDraft", async () => {
    await check(HEAD, verdict("fail"));
    expect(isDraft()).toBe(true);
  });

  it("GivenThePrMovedOnBeforeAPassingVerdict_ThenItStaysDraftForTheNewHeadsCheck", async () => {
    await reports.reported((await tracker.getProject(projectId))!, REPO.fullName, {
      pr: 7,
      headSha: HEAD,
      url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app",
    });
    const run = (await store.listForTicket(projectId, ticket.id, "preview-check"))[0]!;
    setHead(NEWER);
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "ignored",
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      output: {
        ...verdict(),
        tickets: verdict().tickets.map((t) => ({ ...t, key: ticket.key })),
        blockers: [],
      },
    });
    expect(isDraft()).toBe(true);
  });

  it("GivenTheSameResultsAgain_ThenTheTicketGetsNoSecondComment", async () => {
    await check(HEAD, verdict());
    setHead(NEWER, prBody());
    await check(NEWER, verdict("pass", "Other words"));

    expect(prBody()).toContain("Checked `bbbbbbb`");
    expect(await resultComments()).toHaveLength(1);
  });

  it("GivenThePrMovedOnBeforeTheVerdict_ThenNeitherTheTableNorTheTicketChanges", async () => {
    await reports.reported((await tracker.getProject(projectId))!, REPO.fullName, {
      pr: 7,
      headSha: HEAD,
      url: "https://pr-7---medi-api-preview-abc123-uc.a.run.app",
    });
    const run = (await store.listForTicket(projectId, ticket.id, "preview-check"))[0]!;
    setHead(NEWER);
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "ignored",
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      output: {
        ...verdict(),
        tickets: verdict().tickets.map((t) => ({ ...t, key: ticket.key })),
        blockers: [],
      },
    });

    expect(prBody()).toBe("Intro");
    expect(await resultComments()).toHaveLength(0);
  });
});
