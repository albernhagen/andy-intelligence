import {
  InMemoryAutopilotLog,
  InMemoryCodeHost,
  InMemoryWorkTracker,
  type PendingSectionChange,
  type PullRequestState,
  type SectionChangeSource,
  type SectionId,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS, Autopilot } from "./autopilot";
import { AutopilotDocFixes, docFixChoice } from "./autopilot-doc-fixes";
import { whyContext, whyYouReason } from "./autopilot-why";
import { DOCS_PRS_PER_HOUR } from "./docs-pr-cap";
import { AUTOPILOT_ACTOR } from "./permissions";
import { DOC_FIX_SEND_MS } from "./doc-fix-sends";
import { SectionEditService } from "./section-edits";
import { sectionProposalRow } from "./section-proposals";
import { SectionService } from "./sections";

/** AI-1415 (ADR-0709): Autopilot sends the weekly review's Architecture fixes as a docs PR. */

const REPO = "acme/app";
const ANDY = "user:andy-uid";
const P = "app";
const T0 = new Date("2026-12-30T12:00:00.000Z");
const HOUR = 60 * 60_000;

async function setup() {
  let now = T0;
  const clock = () => now;
  const tick = (ms: number) => (now = new Date(now.getTime() + ms));
  const tracker = new InMemoryWorkTracker(clock);
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  host.files.set("docs/architecture/components.md", "Old parts.\n");
  host.files.set("docs/architecture/data.md", "Old data.\n");
  await tracker.createProject({ name: "App", key: "APP", repos: [REPO] });
  await tracker.updateProject(P, { autopilot: true, mergeMode: "all-clean" });
  let n = 0;
  const edits = new SectionEditService(
    tracker,
    host,
    clock,
    () => `r${++n}`,
    async () => InMemoryCodeHost.APP_LOGIN,
  );
  const log = new InMemoryAutopilotLog();
  const pages = new SectionService(tracker, host, clock, edits);
  const slice = new AutopilotDocFixes(tracker, log, edits, pages, clock);
  /** An API instance's Undo: its own edit service, so its own locks, on the shared stores. */
  const undoOn = (own: SectionEditService) => {
    const autopilot = new Autopilot(
      tracker,
      log,
      { listPending: async () => [], decideMany: () => Promise.reject(new Error("unused")) },
      {
        get: async () => null,
        reopen: () => Promise.reject(new Error("unused")),
        listPending: async () => [],
      },
      host,
      clock,
    );
    const slice = new AutopilotDocFixes(tracker, log, own, pages, clock);
    autopilot.onDocFixUndo((p, action, actor) => slice.putBack(p, action, actor));
    return autopilot;
  };
  const autopilot = undoOn(edits);
  const otherInstance = undoOn(new SectionEditService(tracker, host, clock));
  const project = async () => (await tracker.getProject(P))!;
  /** Puts the docs PR in the fake host's PR list with `state`. */
  const setPr = (number: number, state: PullRequestState, author = InMemoryCodeHost.APP_LOGIN) =>
    host.pullRequests.set(number, {
      pullRequest: {
        number,
        state,
        draft: false,
        title: "APP: Product and architecture sections",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "docs/app-autopilot-x",
        headSha: "h1",
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/${number}`,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [{ sha: "h1", author }], complete: true },
      details: { body: "", mergedBy: null, mergedAt: null },
    });
  return {
    tracker,
    host,
    edits,
    log,
    slice,
    autopilot,
    otherInstance,
    pages,
    project,
    setPr,
    tick,
    review: (id: SectionId, text = "New text.", reason = "Out of date") =>
      edits.propose(P, id, text, reason),
    /** A change stored as `source`, as its own writer leaves it. */
    store: async (sectionId: SectionId, source: SectionChangeSource) => {
      const change: PendingSectionChange = {
        sectionId,
        path: `docs/${sectionId.replace(".", "/")}.md`,
        markdown: "Text.",
        source,
        at: now.toISOString(),
        base: null,
        reason: null,
      };
      await tracker.updateProject(P, {
        pendingSectionChanges: [...(await project()).pendingSectionChanges, change],
      });
    },
    /** The row's "Why you" as the inbox computes it. */
    why: async () => {
      const row = sectionProposalRow(await project());
      if (!row) return null;
      return whyYouReason({ type: "doc_fixes", row }, whyContext(true, await log.get(P), now));
    },
  };
}

describe("AutopilotDocFixes (AI-1415)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenOnlyArchitectureReviewFixes_WhenAPassRuns_ThenOneDocsPrHoldsThemAndTheActionIsLogged", async () => {
    const t = await setup();
    await t.review("architecture.components", "New parts.", "Names a removed part");
    await t.review("architecture.data", "New data.");
    expect(await t.why()).toBe("next_pass");

    const [action] = await t.slice.pass(P, 5);

    expect(t.host.proposals).toHaveLength(1);
    const { proposal, opened } = t.host.proposals[0]!;
    expect(proposal.branch).toMatch(/^docs\/app-autopilot-/);
    expect(proposal.body).toContain("Andy merges it, whatever the project's merge mode.");
    expect(proposal.body).not.toContain("Andy read each edit");
    const written = [
      proposal.path,
      ...t.host.docsCommits.flatMap((c) => c.commit.files.map((f) => f.path)),
    ];
    expect(written.sort()).toEqual([
      "docs/architecture/components.md",
      "docs/architecture/data.md",
    ]);
    expect(action).toMatchObject({
      kind: "send_doc_fixes",
      subject: { type: "doc_fixes", id: P, title: "2 proposed doc fixes: Components, Data" },
      pullRequest: { number: opened.number, url: opened.url },
      sections: ["architecture.components", "architecture.data"],
      undoneAt: null,
    });
    expect(action?.reason).toContain("Components (Names a removed part)");
    expect((await t.log.get(P))?.actions).toEqual([action]);
    expect((await t.project()).docsPullRequest?.number).toBe(opened.number);
    // Nothing is sent twice while it waits for Andy's merge.
    expect(await t.why()).toBe("docs_pr_open");
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toHaveLength(1);
  });

  it.each([
    ["product.users", "product_section"],
    ["architecture.decisions", "decisions_section"],
  ] as const)(
    "GivenAReviewFixOn%s_WhenAPassRuns_ThenTheRowStaysAndysWith%s",
    async (section, why) => {
      const t = await setup();
      await t.review("architecture.components");
      await t.store(section, "review");
      expect(await t.slice.pass(P, 5)).toEqual([]);
      expect(t.host.proposals).toEqual([]);
      expect(await t.why()).toBe(why);
    },
  );

  it.each(["owner", "chat", "first_fill", "merged_pr"] as const)(
    "GivenAPendingChangeFrom%s_WhenAPassRuns_ThenNothingIsSentAndWhyYouSaysSo",
    async (source) => {
      const t = await setup();
      await t.review("architecture.components");
      await t.store("architecture.data", source);
      expect(await t.slice.pass(P, 5)).toEqual([]);
      expect(t.host.proposals).toEqual([]);
      expect(await t.why()).toBe("other_doc_changes");
    },
  );

  it("GivenAutopilotOffOrPausedOrNoBudget_WhenAPassRuns_ThenNothingIsSent", async () => {
    const t = await setup();
    await t.review("architecture.components");
    expect(await t.slice.pass(P, 0)).toEqual([]);
    await t.tracker.updateProject(P, { paused: true });
    expect(await t.slice.pass(P, 5)).toEqual([]);
    await t.tracker.updateProject(P, { paused: false, autopilot: false });
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toEqual([]);
  });

  it("GivenTheSectionChangedOnMainSinceTheReview_WhenAPassRuns_ThenTheStaleFixDropsUnsent", async () => {
    const t = await setup();
    await t.review("architecture.components");
    t.host.files.set("docs/architecture/components.md", "Newer parts.\n");
    t.tick(HOUR);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toEqual([]);
    expect((await t.project()).pendingSectionChanges).toEqual([]);
  });

  it("GivenASentFix_WhenAndyPressesUndo_ThenThePrClosesTheFixesStayAndAutopilotLeavesThem", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const [action] = await t.slice.pass(P, 5);
    const number = action!.pullRequest!.number;
    t.setPr(number, "open");

    await t.autopilot.undo(P, action!.id, ANDY);

    expect(t.host.closedWithComment.map((c) => c.number)).toEqual([number]);
    const project = await t.project();
    expect(project.docsPullRequest).toBeNull();
    expect(project.pendingSectionChanges.map((c) => c.sectionId)).toEqual([
      "architecture.components",
    ]);
    expect(await t.why()).toBe("undone");
    // Even a fix the next review proposes for that section stays Andy's.
    t.tick(HOUR);
    await t.review("architecture.components", "Another try.");
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(await t.why()).toBe("undone");
  });

  it("GivenTheDocsPrMerged_WhenAndyPressesUndo_ThenItIsRefusedWithThatReasonAndNotMarked", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const [action] = await t.slice.pass(P, 5);
    t.setPr(action!.pullRequest!.number, "merged");
    await expect(t.autopilot.undo(P, action!.id, ANDY)).rejects.toThrow(/already merged/);
    expect((await t.log.get(P))?.actions[0]?.undoneAt).toBeNull();
  });

  it("GivenSomeoneElsePushedToThePr_WhenAndyPressesUndo_ThenItIsRefused", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const [action] = await t.slice.pass(P, 5);
    t.setPr(action!.pullRequest!.number, "open", "someone");
    await expect(t.autopilot.undo(P, action!.id, ANDY)).rejects.toThrow(/commits besides/);
    expect((await t.project()).docsPullRequest).not.toBeNull();
  });

  it("GivenTheDocsPrClosedOnGitHub_WhenAPassRuns_ThenItIsNotSentAgainUntilTheReviewProposesAnew", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const [action] = await t.slice.pass(P, 5);
    t.setPr(action!.pullRequest!.number, "closed");
    t.tick(HOUR);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect((await t.project()).docsPullRequest).toBeNull();
    expect(await t.why()).toBe("doc_fixes_sent_once");
    await t.review("architecture.components", "A newer fix.");
    expect(await t.slice.pass(P, 5)).toHaveLength(1);
  });

  it("GivenTheDocsPrMergedOnGitHub_WhenAPassRuns_ThenTheRowIsGone", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const [action] = await t.slice.pass(P, 5);
    t.setPr(action!.pullRequest!.number, "merged");
    t.tick(HOUR);
    await t.slice.pass(P, 5);
    expect(sectionProposalRow(await t.project())).toBeNull();
  });

  it("GivenTheDocsPrCapIsUsed_WhenAPassRuns_ThenNothingIsSentAndWhyYouNamesTheLimitUntilItFrees", async () => {
    const t = await setup();
    // Five docs PRs this hour, from Andy's sends in other projects.
    for (let i = 0; i < DOCS_PRS_PER_HOUR; i++) {
      const { id } = await t.tracker.createProject({ name: `P${i}`, key: `P${i}`, repos: [REPO] });
      await t.edits.edit(id, "architecture.data", "Mine.", ANDY);
      await t.edits.send(id, ANDY);
    }
    await t.review("architecture.components");
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(await t.why()).toBe("docs_pr_cap");
    expect(t.host.proposals).toHaveLength(DOCS_PRS_PER_HOUR);
    expect((await t.log.get(P))?.actions ?? []).toEqual([]);
    t.tick(HOUR);
    expect(await t.why()).toBe("next_pass");
    expect(await t.slice.pass(P, 5)).toHaveLength(1);
  });

  it("GivenTheDailyLimitIsUsed_WhenAPassRuns_ThenNothingIsSentAndWhyYouSaysSo", async () => {
    const t = await setup();
    await t.review("architecture.components");
    await t.log.update(P, () => ({
      state: {
        actions: Array.from({ length: AUTOPILOT_LIMITS.perDay }, (_, i) => ({
          id: `a${i}`,
          projectId: P,
          kind: "move_to_done" as const,
          subject: { type: "ticket" as const, id: `t${i}`, title: "APP-1: x" },
          reason: "r",
          at: T0.toISOString(),
          pullRequest: null,
          undoneAt: null,
          undoneBy: null,
        })),
      },
      result: null,
    }));
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toEqual([]);
    expect(await t.why()).toBe("daily_cap");
  });

  it("GivenTheSendFailsHalfway_WhenAPassRuns_ThenThePrIsClosedAndTheSlotGivenBack", async () => {
    const t = await setup();
    await t.review("architecture.components");
    await t.review("architecture.data");
    vi.spyOn(t.host, "commitDocs").mockImplementation(async () => {
      t.setPr(t.host.proposals[0]!.opened.number, "open");
      throw new Error("GitHub is down");
    });
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.closedWithComment).toHaveLength(1);
    expect((await t.project()).docsPullRequest).toBeNull();
    expect((await t.project()).pendingSectionChanges).toHaveLength(2);
    expect((await t.log.get(P))?.actions).toEqual([]);
    // Tried once: later passes open no PR, until the review proposes the fixes anew.
    expect(await t.why()).toBe("doc_fixes_send_failed");
    t.tick(HOUR);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toHaveLength(1);
    vi.mocked(t.host.commitDocs).mockRestore();
    await t.review("architecture.components", "A newer fix.");
    await t.review("architecture.data", "Newer data.");
    expect(await t.slice.pass(P, 5)).toHaveLength(1);
    expect((await t.project()).docFixSend).toBeNull();
  });

  it("GivenOpeningThePrKeepsFailing_WhenPassesRun_ThenItIsTriedOnce", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const propose = vi.spyOn(t.host, "proposeFile").mockRejectedValue(new Error("GitHub is down"));
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(propose).toHaveBeenCalledTimes(1);
    expect(await t.why()).toBe("doc_fixes_send_failed");
  });

  it("GivenTheSectionChangedOnMainWithinTheCachedPageRead_WhenAPassRuns_ThenTheStaleFixIsDroppedAndTheRestGoNext", async () => {
    const t = await setup();
    await t.review("architecture.components");
    await t.review("architecture.data");
    t.tick(10_000);
    await t.pages.read(P, "architecture", ANDY);
    t.host.files.set("docs/architecture/data.md", "Newer data.\n");
    t.tick(30_000);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toEqual([]);
    const left = (await t.project()).pendingSectionChanges.map((c) => c.sectionId);
    expect(left).toEqual(["architecture.components"]);
    expect(await t.slice.pass(P, 5)).toHaveLength(1);
    expect(t.host.proposals[0]?.proposal.path).toBe("docs/architecture/components.md");
  });

  /** A send whose second file and cleanup both fail, so its partial PR stays open. */
  async function partialPr() {
    const t = await setup();
    await t.review("architecture.components", "New parts.");
    await t.review("architecture.data", "New data.");
    const down = new Error("GitHub is down");
    const commit = vi.spyOn(t.host, "commitDocs").mockRejectedValue(down);
    const list = vi.spyOn(t.host, "listOpenPullRequests");
    list.mockResolvedValueOnce([]).mockRejectedValue(down);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    commit.mockRestore();
    list.mockRestore();
    const { number } = t.host.proposals[0]!.opened;
    expect((await t.project()).docsPullRequest?.number).toBe(number);
    t.setPr(number, "open");
    return { t, number };
  }

  it("GivenTheCleanupOfAPartialPrFailed_WhenALaterPassRuns_ThenItClosesThePrAndTheFixesAreAndys", async () => {
    const { t, number } = await partialPr();
    t.tick(DOC_FIX_SEND_MS);
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.closedWithComment.map((c) => c.number)).toEqual([number]);
    const project = await t.project();
    expect(project.docsPullRequest).toBeNull();
    expect(project.pendingSectionChanges).toHaveLength(2);
    expect(await t.why()).toBe("doc_fixes_send_failed");
    expect(t.host.proposals).toHaveLength(1);
  });

  it("GivenAPartialPrAndyMerged_WhenThePageIsRead_ThenTheUnwrittenFixStaysPendingAndUnconfirmed", async () => {
    const { t, number } = await partialPr();
    t.setPr(number, "merged");
    t.host.files.set("docs/architecture/components.md", "New parts.\n");
    t.tick(HOUR);
    await t.pages.read(P, "architecture", ANDY);
    const project = await t.project();
    expect(project.docsPullRequest).toBeNull();
    expect(project.pendingSectionChanges.map((c) => c.sectionId)).toEqual(["architecture.data"]);
    expect(project.sectionConfirmations).toEqual({});
    expect(await t.why()).toBe("doc_fixes_send_failed");
  });

  it("GivenAPartialPr_WhenAndySendsItHimself_ThenItIsCompletedAndNotTakenBack", async () => {
    const { t, number } = await partialPr();
    await t.edits.send(P, ANDY);
    expect(t.host.docsCommits.at(-1)?.commit.files.map((f) => f.path)).toEqual([
      "docs/architecture/components.md",
      "docs/architecture/data.md",
    ]);
    t.tick(HOUR);
    await t.edits.refresh(P);
    expect(t.host.closedWithComment).toEqual([]);
    expect((await t.project()).docsPullRequest?.number).toBe(number);
  });

  it("GivenThePrIsStillOpeningOnTheOtherInstance_WhenAndyPressesUndo_ThenItIsRefusedAndUndoWorksAfter", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const propose = t.host.proposeFile.bind(t.host);
    vi.spyOn(t.host, "proposeFile").mockImplementation(async (name, proposal) => {
      const [reserved] = (await t.log.get(P))!.actions;
      await expect(t.otherInstance.undo(P, reserved!.id, ANDY)).rejects.toThrow(/still being/);
      return propose(name, proposal);
    });
    const [action] = await t.slice.pass(P, 5);
    expect(action).toMatchObject({ undoneAt: null, pullRequest: { number: 1000 } });
    t.setPr(1000, "open");
    await t.otherInstance.undo(P, action!.id, ANDY);
    expect(t.host.closedWithComment.map((c) => c.number)).toEqual([1000]);
  });

  it("GivenTheActionIsMarkedUndoneWhileThePrOpens_WhenTheSendFinishes_ThenTheMarkStaysAndThePrCloses", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const propose = t.host.proposeFile.bind(t.host);
    vi.spyOn(t.host, "proposeFile").mockImplementation(async (name, proposal) => {
      const opened = await propose(name, proposal);
      t.setPr(opened!.number, "open");
      await t.log.update(P, (s) => ({
        state: {
          actions: s!.actions.map((a) => ({ ...a, undoneAt: T0.toISOString(), undoneBy: ANDY })),
        },
        result: null,
      }));
      return opened;
    });
    await t.slice.pass(P, 5);
    expect(t.host.closedWithComment.map((c) => c.number)).toEqual([1000]);
    expect((await t.project()).docsPullRequest).toBeNull();
    expect((await t.log.get(P))?.actions).toMatchObject([
      { undoneBy: ANDY, pullRequest: { number: 1000 } },
    ]);
    expect(await t.why()).toBe("undone");
  });

  it("GivenASendCutOffBeforeItsPrWasStored_WhenAndyPressesUndoLater_ThenTheLeftoverPrCloses", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const [action] = await t.slice.pass(P, 5);
    // As a killed instance leaves it: the PR open on GitHub, known nowhere.
    t.setPr(1000, "open");
    await t.log.update(P, () => ({
      state: { actions: [{ ...action!, pullRequest: null }] },
      result: null,
    }));
    const docFixSend = { at: T0.toISOString(), status: "sending" as const };
    await t.tracker.updateProject(P, { docsPullRequest: null, docFixSend });
    t.tick(DOC_FIX_SEND_MS);
    await t.autopilot.undo(P, action!.id, ANDY);
    expect(t.host.closedWithComment.map((c) => c.number)).toEqual([1000]);
    expect((await t.project()).docFixSend?.status).toBe("failed");
  });

  it("GivenAndySavesAnEditOnAnotherInstanceDuringTheSend_WhenItLands_ThenThePrGivesWayToHisEdit", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const propose = t.host.proposeFile.bind(t.host);
    vi.spyOn(t.host, "proposeFile").mockImplementation(async (name, proposal) => {
      const opened = await propose(name, proposal);
      t.setPr(opened!.number, "open");
      await t.store("architecture.data", "owner");
      return opened;
    });
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.closedWithComment).toHaveLength(1);
    const project = await t.project();
    expect(project.docsPullRequest).toBeNull();
    expect(project.pendingSectionChanges.map((c) => c.source)).toEqual(["review", "owner"]);
    expect(await t.why()).toBe("other_doc_changes");
  });

  it("GivenAFixThatMayBePrivate_WhenPassesRun_ThenNothingIsSentAndWhyYouDoesNotRepeatIt", async () => {
    const t = await setup();
    const logged = vi.mocked(console.log);
    await t.review("architecture.components", "Ask pat@corp.example for access.");
    await t.review("architecture.data", "New data.");

    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(await t.slice.pass(P, 5)).toEqual([]);

    expect(t.host.proposals).toEqual([]);
    const project = await t.project();
    expect(project.pendingSectionChanges).toHaveLength(2);
    expect(project.docFixSend).toBeNull();
    expect((await t.log.get(P))?.actions).toEqual([]);
    expect(await t.why()).toBe("doc_fixes_private_text");
    expect(AUTOPILOT_ASK_TEXT.doc_fixes_private_text).not.toContain("corp.example");
    expect(logged.mock.calls.join("\n")).not.toContain("corp.example");
    // The review's newer fixes are checked again.
    t.tick(HOUR);
    await t.review("architecture.components", "Ask the owner for access.");
    await t.review("architecture.data", "Newer data.");
    expect(await t.slice.pass(P, 5)).toHaveLength(1);
  });

  it("GivenALinkToAHostTheDocsAlreadyLinkTo_WhenAPassRuns_ThenItIsSent", async () => {
    const t = await setup();
    t.host.files.set("docs/product/users.md", "See https://docs.example.com/users.\n");
    await t.review("architecture.components", "Parts: https://docs.example.com/parts.");
    expect(await t.slice.pass(P, 5)).toHaveLength(1);
  });

  it("GivenALinkToANewHost_WhenAPassRuns_ThenItIsHeld", async () => {
    const t = await setup();
    await t.review("architecture.components", "Parts: https://wiki.corp.internal/parts.");
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toEqual([]);
    expect(await t.why()).toBe("doc_fixes_private_text");
  });

  it("GivenTheDocsCantBeRead_WhenAPassRuns_ThenNothingIsSentAndALaterPassTriesAgain", async () => {
    const t = await setup();
    await t.review("architecture.components", "Parts: https://wiki.corp.internal/parts.");
    const readFile = t.host.readFile.bind(t.host);
    const read = vi.spyOn(t.host, "readFile").mockImplementation(async (name, path, ref) => {
      if (path === "docs/product/brief.md") throw new Error("GitHub is down");
      return readFile(name, path, ref);
    });
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(t.host.proposals).toEqual([]);
    expect((await t.log.get(P))?.actions).toEqual([]);
    expect((await t.project()).docFixesPrivateAt).toBeNull();
    read.mockRestore();
    expect(await t.slice.pass(P, 5)).toEqual([]);
    expect(await t.why()).toBe("doc_fixes_private_text");
  });

  it("GivenAutopilotsActor_WhenItEditsDiscardsSendsAllOrSendsAnothersChange_ThenRefused", async () => {
    const t = await setup();
    await t.review("architecture.components");
    const id = "architecture.components";
    const forbidden = { code: "forbidden" };
    const sent = { number: 1, at: T0.toISOString() };
    await expect(t.edits.edit(P, id, "x", AUTOPILOT_ACTOR)).rejects.toMatchObject(forbidden);
    await expect(t.edits.discard(P, id, AUTOPILOT_ACTOR)).rejects.toMatchObject(forbidden);
    await expect(t.edits.send(P, AUTOPILOT_ACTOR)).rejects.toMatchObject(forbidden);
    await expect(t.edits.undoSend(P, sent, AUTOPILOT_ACTOR)).rejects.toMatchObject(forbidden);
    await expect(t.edits.sendReviewFixes(P, [], "agent:run-1")).rejects.toMatchObject(forbidden);
    // Even asked to, the send refuses a change that isn't an Architecture review fix.
    await t.store("architecture.data", "owner");
    const all = (await t.project()).pendingSectionChanges;
    await expect(t.edits.sendReviewFixes(P, all, AUTOPILOT_ACTOR)).rejects.toMatchObject({
      code: "not_acceptable",
    });
    expect(t.host.proposals).toEqual([]);
  });

  it("GivenAutopilotIsOff_WhenChosen_ThenOff_AndEveryReasonFitsTheWhyYouLine", () => {
    const row = {
      sections: [],
      otherChanges: false,
      docsPrOpen: false,
      heldUntil: null,
      sendFailedAt: null,
      privateTextAt: null,
    };
    const ctx = {
      enabled: false,
      undone: new Set<string>(),
      lastDay: 0,
      docFixesSent: new Map(),
      now: T0,
    };
    expect(docFixChoice(row, ctx)).toEqual({ act: false, why: "off" });
    for (const text of Object.values(AUTOPILOT_ASK_TEXT)) expect(text.length).toBeLessThan(301);
  });
});
