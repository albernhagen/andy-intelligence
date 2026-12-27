import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  SECTION_EDIT_MAX_CHARS,
  type PullRequestState,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import type * as MergeVerdict from "./merge-verdict";
import { AUTOPILOT_ACTOR } from "./permissions";
import {
  DOCS_PR_CHECK_MS,
  DOCS_PR_MAX_CHARS,
  SectionEditService,
  renderDocsFile,
} from "./section-edits";
import { sectionProposalRow } from "./section-fixes";
import { SECTION_MAP_PATH, SectionService } from "./sections";

/** AI-740: section edits held as pending changes and sent as one docs PR. */

// ADR-0296 left no docs/ file among the kept paths; this stand-in keeps the PR's kept-file wiring tested.
const STAND_IN_KEPT = "docs/runbooks/coordinating-sessions.md";
vi.mock("./merge-verdict", async (importOriginal) => {
  const real = await importOriginal<typeof MergeVerdict>();
  return {
    ...real,
    keptFiles: (files: Parameters<typeof real.keptFiles>[0]) => [
      ...real.keptFiles(files),
      ...files.filter((f) => f.path === STAND_IN_KEPT).map((f) => f.path),
    ],
  };
});

const REPO = "albernhagen/trail-log";
const OWNER = "user:andy-uid";
const T0 = new Date("2026-12-10T08:00:00.000Z");
const BRIEF = "# Brief\n\n## Users\n\nHikers.\n\n## Goals\n\nLog trails.\n";

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  await tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  host.files.set(
    SECTION_MAP_PATH,
    JSON.stringify({
      sections: {
        "product.users": "docs/product/brief.md#users",
        "product.goals": "docs/product/brief.md#goals",
        "product.glossary": "docs/runbooks/coordinating-sessions.md",
      },
    }),
  );
  host.files.set("docs/product/brief.md", BRIEF);
  let now = T0;
  const clock = () => now;
  const edits = new SectionEditService(
    tracker,
    host,
    clock,
    () => "abc123",
    async () => InMemoryCodeHost.APP_LOGIN,
  );
  const sections = new SectionService(tracker, host, clock, edits);
  /** Puts the docs PR in the fake host's PR list with `state`. */
  const setPr = (number: number, state: PullRequestState, mergedAt: string | null = null) =>
    host.pullRequests.set(number, {
      pullRequest: {
        number,
        state,
        draft: false,
        title: "TRL: Product and architecture sections",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "docs/trl-x",
        headSha: "h1",
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/${number}`,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [{ sha: "h1", author: InMemoryCodeHost.APP_LOGIN }], complete: true },
      details: { body: "", mergedBy: null, mergedAt },
    });
  return {
    tracker,
    host,
    edits,
    sections,
    setPr,
    tick: (ms: number) => (now = new Date(now.getTime() + ms)),
    project: async () => (await tracker.getProject("trl"))!,
  };
}

describe("renderDocsFile", () => {
  it("GivenAHeadingChange_WhenRendered_ThenOnlyThatHeadingsTextChanges", () => {
    const out = renderDocsFile(BRIEF, [
      { path: "docs/product/brief.md#users", markdown: "Hikers and runners." },
    ]);
    expect(out).toBe("# Brief\n\n## Users\n\nHikers and runners.\n\n## Goals\n\nLog trails.\n");
  });

  it("GivenTheLastHeadingAndAMissingOne_WhenRendered_ThenTheLastIsReplacedAndTheMissingAdded", () => {
    const out = renderDocsFile(BRIEF, [
      { path: "docs/product/brief.md#goals", markdown: "Log every trail." },
      { path: "docs/product/brief.md#open-questions", markdown: "Offline?" },
    ]);
    expect(out).toBe(
      "# Brief\n\n## Users\n\nHikers.\n\n## Goals\n\nLog every trail.\n\n## Open questions\n\nOffline?\n",
    );
  });

  it("GivenAWholeFileChangeAndNoFile_WhenRendered_ThenTheFileIsTheText", () => {
    expect(renderDocsFile(null, [{ path: "docs/product/users.md", markdown: "Hikers.\n\n" }])).toBe(
      "Hikers.\n",
    );
  });
});

describe("SectionEditService", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenTheOwnerSavesAnEdit_WhenThePageIsRead_ThenItIsPendingInPlace", async () => {
    const t = await setup();
    const saved = await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    expect(saved.changes).toEqual([
      {
        sectionId: "product.users",
        path: "docs/product/brief.md#users",
        markdown: "Hikers and runners.",
        source: "owner",
        at: T0.toISOString(),
        base: "Hikers.",
      },
    ]);
    expect(saved.pullRequest).toBeNull();
    const view = await t.sections.read("trl", "product", OWNER);
    if (!view.readable) throw new Error(view.problem);
    const users = view.sections.find((s) => s.id === "product.users");
    expect(users?.markdown).toBe("Hikers.");
    expect(users?.pending?.markdown).toBe("Hikers and runners.");
    // Nothing is written to the repo until it is sent.
    expect(t.host.proposals).toHaveLength(0);
  });

  it("GivenAnUnsentEdit_WhenANonOwnerReadsThePage_ThenTheyOnlySeeTheDefaultBranch", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    for (const actor of ["agent:run-1", "system", AUTOPILOT_ACTOR] as const) {
      const view = await t.sections.read("trl", "product", actor);
      if (!view.readable) throw new Error(view.problem);
      const users = view.sections.find((s) => s.id === "product.users");
      expect(users?.markdown).toBe("Hikers.");
      expect(users?.pending).toBeNull();
    }
  });

  it("GivenACallerWhoIsNotTheOwner_WhenEditingDiscardingOrSending_ThenRefused", async () => {
    const t = await setup();
    for (const actor of ["agent:run-1", "system", AUTOPILOT_ACTOR] as const) {
      await expect(t.edits.edit("trl", "product.users", "x", actor)).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(t.edits.discard("trl", "product.users", actor)).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(t.edits.send("trl", actor)).rejects.toMatchObject({ code: "forbidden" });
    }
    expect((await t.project()).pendingSectionChanges).toEqual([]);
  });

  it("GivenAnEditOverTheSectionCap_WhenSaved_ThenRefusedWithTheLimit", async () => {
    const t = await setup();
    const err = await t.edits
      .edit("trl", "product.users", "x".repeat(SECTION_EDIT_MAX_CHARS + 1), OWNER)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("section_too_long");
    expect((err as DomainError).message).toContain(`the limit is ${SECTION_EDIT_MAX_CHARS}`);
  });

  it("GivenPendingChangesOverThePrCap_WhenAnotherIsSaved_ThenRefusedWithTheLimit", async () => {
    const t = await setup();
    const big = "x".repeat(SECTION_EDIT_MAX_CHARS);
    for (const id of ["product.users", "product.goals", "product.overview", "product.features"]) {
      await t.edits.edit("trl", id as "product.users", big, OWNER);
    }
    await t.edits.edit("trl", "product.questions", big, OWNER);
    await expect(t.edits.edit("trl", "architecture.data", "more", OWNER)).rejects.toThrow(
      `at most ${DOCS_PR_MAX_CHARS}`,
    );
  });

  it("GivenAFolderSection_WhenEdited_ThenRefused", async () => {
    const t = await setup();
    await expect(t.edits.edit("trl", "architecture.decisions", "x", OWNER)).rejects.toMatchObject({
      code: "not_editable",
    });
  });

  it("GivenASectionTheBriefDrawsOn_WhenSent_ThenTheSamePrRewritesTheBrief", async () => {
    const t = await setup();
    t.host.files.set("docs/product/brief.md", "# Brief\n\n## Idea\n\nOld.\n\n## Vision\n\nV.\n");
    await t.edits.edit("trl", "product.overview", "A trail log.", OWNER);
    await t.edits.send("trl", OWNER);
    const proposal = t.host.proposals[0]!.proposal;
    expect(proposal.path).toBe("docs/product/brief.md");
    expect(proposal.content).toContain("## Idea\n\nA trail log.\n");
    expect(proposal.content).toContain("## Vision\n\nV.");
    expect(t.host.docsCommits[0]!.commit.files.map((f) => f.path)).toEqual([
      "docs/product/overview.md",
    ]);
  });

  it("GivenARepoWithNoBrief_WhenASectionItDrawsOnIsSent_ThenThePrCreatesTheBrief", async () => {
    // AI-960: the Product page is the only way to write the brief, so it starts one.
    const t = await setup();
    t.host.files.delete("docs/product/brief.md");
    await t.edits.edit("trl", "product.overview", "A trail log.", OWNER);
    await t.edits.send("trl", OWNER);
    const proposal = t.host.proposals[0]!.proposal;
    expect(proposal.path).toBe("docs/product/brief.md");
    expect(proposal.content.startsWith("# Project brief\n")).toBe(true);
    expect(proposal.content).toContain("## Idea\n\nA trail log.\n");
  });

  it("GivenARepoWithNoBrief_WhenOnlyOtherSectionsAreSent_ThenNoBriefIsWritten", async () => {
    const t = await setup();
    t.host.files.delete("docs/product/brief.md");
    await t.edits.edit("trl", "architecture.data", "Firestore.", OWNER);
    await t.edits.send("trl", OWNER);
    const paths = [
      t.host.proposals[0]!.proposal.path,
      ...t.host.docsCommits.flatMap((c) => c.commit.files.map((f) => f.path)),
    ];
    expect(paths).not.toContain("docs/product/brief.md");
  });

  it("GivenNoBriefAndAnOpenDocsPr_WhenTheOnlyChangeFeedingItIsDiscarded_ThenThePrDeletesTheBrief", async () => {
    // The PR had created the brief from the discarded section; leaving it would merge that text.
    const t = await setup();
    t.host.files.delete("docs/product/brief.md");
    await t.edits.edit("trl", "product.overview", "A trail log.", OWNER);
    await t.edits.edit("trl", "architecture.data", "Firestore.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "open");
    await t.edits.discard("trl", "product.overview", OWNER);
    expect(t.host.docsCommits.at(-1)!.commit.files).toContainEqual({
      path: "docs/product/brief.md",
      content: null,
    });
  });

  it("GivenPendingChangesAndNoPr_WhenSent_ThenOnePrHoldsThemAll", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    await t.edits.edit("trl", "product.goals", "Log every trail.", OWNER);
    await t.edits.edit("trl", "product.overview", "A trail log.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    expect(sent).toMatchObject({ status: "opened", pullRequest: { keptFiles: [] } });
    expect(t.host.proposals).toHaveLength(1);
    const proposal = t.host.proposals[0]!.proposal;
    expect(proposal.branch).toBe("docs/trl-20261210080000-abc123");
    // Both brief headings in one file; the overview in its own commit on the same branch.
    expect(proposal.path).toBe("docs/product/brief.md");
    expect(proposal.content).toContain("## Users\n\nHikers and runners.");
    expect(proposal.content).toContain("## Goals\n\nLog every trail.");
    expect(t.host.docsCommits).toEqual([
      {
        fullName: REPO,
        commit: {
          branch: proposal.branch,
          files: [{ path: "docs/product/overview.md", content: "A trail log.\n" }],
          message: "TRL: update product and architecture sections",
        },
      },
    ]);
    expect((await t.project()).docsPullRequest?.number).toBe(
      sent.status === "opened" ? sent.pullRequest.number : 0,
    );
    // Sending again opens nothing new.
    expect((await t.edits.send("trl", OWNER)).status).toBe("updated");
    expect(t.host.proposals).toHaveLength(1);
  });

  it("GivenNoPendingChanges_WhenSent_ThenNothingToSend", async () => {
    const t = await setup();
    expect(await t.edits.send("trl", OWNER)).toEqual({ status: "nothing_to_send" });
  });

  it("GivenAnOpenDocsPr_WhenAnotherEditIsSaved_ThenItIsCommittedOnThatPr", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "open");
    const saved = await t.edits.edit("trl", "product.goals", "Log every trail.", OWNER);
    expect(saved.pullRequest?.number).toBe(sent.pullRequest.number);
    expect(t.host.proposals).toHaveLength(1);
    const last = t.host.docsCommits.at(-1)!.commit;
    expect(last.branch).toBe(sent.pullRequest.branch);
    expect(last.files).toHaveLength(1);
    expect(last.files[0]!.content).toContain("## Users\n\nHikers and runners.");
    expect(last.files[0]!.content).toContain("## Goals\n\nLog every trail.");
  });

  it("GivenTheDocsPrMerges_WhenThePageIsRead_ThenPendingClearsAndAndyConfirmed", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "merged", "2026-12-10T09:00:00.000Z");
    t.tick(DOCS_PR_CHECK_MS);
    const view = await t.sections.read("trl", "product", OWNER);
    if (!view.readable) throw new Error(view.problem);
    expect(view.pullRequest).toBeNull();
    const users = view.sections.find((s) => s.id === "product.users");
    expect(users?.pending).toBeNull();
    expect(users?.lastConfirmed).toEqual({
      at: "2026-12-10T09:00:00.000Z",
      by: { kind: "owner" },
    });
    expect((await t.project()).pendingSectionChanges).toEqual([]);
  });

  it("GivenTheDocsPrClosedUnmerged_WhenListed_ThenTheChangesStayPendingWithNoPr", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "closed");
    const listed = await t.edits.list("trl", OWNER);
    expect(listed.pullRequest).toBeNull();
    expect(listed.changes).toHaveLength(1);
  });

  it("GivenAKeptPathSection_WhenSent_ThenThePrSaysAndyMergesIt", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.glossary", "Trail: a path.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    expect(sent).toMatchObject({
      status: "opened",
      pullRequest: { keptFiles: ["docs/runbooks/coordinating-sessions.md"] },
    });
    expect(t.host.proposals[0]!.proposal.body).toContain("so Andy merges it");
    const view = await t.sections.read("trl", "product", OWNER);
    expect(view.readable && view.pullRequest?.keptFiles).toEqual([
      "docs/runbooks/coordinating-sessions.md",
    ]);
  });

  it("GivenAnOpenDocsPr_WhenOneOfTwoChangesIsDiscarded_ThenItsFileIsRestoredOnThePr", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    await t.edits.edit("trl", "product.overview", "A trail log.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "open");
    const left = await t.edits.discard("trl", "product.overview", OWNER);
    expect(left.changes.map((c) => c.sectionId)).toEqual(["product.users"]);
    // The overview file isn't on the default branch, so the PR deletes it again.
    // The overview feeds the brief, so the brief goes back to the default branch's text too.
    expect(t.host.docsCommits.at(-1)!.commit.files).toEqual([
      {
        path: "docs/product/brief.md",
        content: BRIEF.replace("Hikers.", "Hikers and runners."),
      },
      { path: "docs/product/overview.md", content: null },
    ]);
  });

  it("GivenAnOpenDocsPr_WhenTheLastChangeIsDiscarded_ThenThePrIsClosed", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "open");
    const left = await t.edits.discard("trl", "product.users", OWNER);
    expect(left).toEqual({ changes: [], pullRequest: null });
    expect(t.host.closedWithComment.map((c) => c.number)).toEqual([sent.pullRequest.number]);
    expect((await t.project()).docsPullRequest).toBeNull();
  });

  it("GivenAnEditInFlight_WhenThePageIsRead_ThenTheReadSkipsItsDocsPrCheck", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "open");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = t.host.getPullRequest.bind(t.host);
    const calls: number[] = [];
    t.host.getPullRequest = async (name, n) => {
      calls.push(n);
      if (calls.length === 1) await gate;
      return real(name, n);
    };
    const editing = t.edits.edit("trl", "product.goals", "Log every trail.", OWNER);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    t.tick(DOCS_PR_CHECK_MS);
    await t.edits.refresh("trl");
    expect(calls).toHaveLength(1);
    release();
    await editing;
    expect((await t.project()).pendingSectionChanges.map((c) => c.sectionId)).toEqual([
      "product.users",
      "product.goals",
    ]);
  });

  it("GivenAnEditSavedWhileTheMergeIsReconciled_WhenItFinishes_ThenOnlyTheReadChangesClear", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "merged", "2026-12-10T09:00:00.000Z");
    const real = t.host.getPullRequestDetails.bind(t.host);
    // Another instance saves an edit while this one waits on the code host.
    t.host.getPullRequestDetails = async (name, n) => {
      const project = await t.project();
      await t.tracker.updateProject("trl", {
        pendingSectionChanges: [
          ...project.pendingSectionChanges,
          {
            sectionId: "product.goals",
            path: "docs/product/brief.md#goals",
            markdown: "Log every trail.",
            source: "owner",
            at: T0.toISOString(),
          },
        ],
      });
      return real(name, n);
    };
    await t.edits.list("trl", OWNER);
    const after = await t.project();
    expect(after.pendingSectionChanges.map((c) => c.sectionId)).toEqual(["product.goals"]);
    expect(after.docsPullRequest).toBeNull();
    expect(after.sectionConfirmations["product.users"]?.at).toBe("2026-12-10T09:00:00.000Z");
    expect(after.sectionConfirmations["product.goals"]).toBeUndefined();
  });

  it("GivenAnOpenDocsPrSomeoneElsePushedTo_WhenSentWithNoPrRecorded_ThenANewPrOpens", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    // A lost write left an open docs PR that a person pushed to.
    await t.host.proposeFile(REPO, {
      branch: "docs/trl-old",
      path: "docs/product/brief.md",
      content: "x",
      message: "m",
      title: "t",
      body: "b",
    });
    const [old] = [...t.host.proposals];
    t.host.pushedCommits.set(old!.opened.number, [
      { sha: "h2", author: "someone", verified: false },
    ]);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    expect(sent.pullRequest.number).not.toBe(old!.opened.number);
  });

  it("GivenAnotherBotsCommitOnAnOpenDocsPr_WhenSentWithNoPrRecorded_ThenANewPrOpens", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    await t.host.proposeFile(REPO, {
      branch: "docs/trl-old",
      path: "docs/product/brief.md",
      content: "x",
      message: "m",
      title: "t",
      body: "b",
    });
    const [old] = [...t.host.proposals];
    t.host.pushedCommits.set(old!.opened.number, [
      { sha: "h2", author: "dependabot[bot]", verified: false },
    ]);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    expect(sent.pullRequest.number).not.toBe(old!.opened.number);
  });

  it("GivenTwoOpenDocsPrsTheNewestPushedTo_WhenSent_ThenTheAppsOwnOlderOneIsAdopted", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    for (const branch of ["docs/trl-a", "docs/trl-b"]) {
      await t.host.proposeFile(REPO, {
        branch,
        path: "docs/product/brief.md",
        content: "x",
        message: "m",
        title: "t",
        body: "b",
      });
    }
    const [a, b] = [...t.host.proposals];
    // The listing is newest first, so b is checked first and refused.
    t.host.pushedCommits.set(b!.opened.number, [{ sha: "h2", author: "someone", verified: false }]);
    const sent = await t.edits.send("trl", OWNER);
    expect(sent.status).toBe("updated");
    if (sent.status === "nothing_to_send") throw new Error(sent.status);
    expect(sent.pullRequest.number).toBe(a!.opened.number);
  });

  it("GivenOpenDocsPrWithNoApp_WhenAppLoginUnknown_ThenANewPrOpens", async () => {
    const t = await setup();
    const edits = new SectionEditService(
      t.tracker,
      t.host,
      () => T0,
      () => "abc123",
    );
    await edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    await t.host.proposeFile(REPO, {
      branch: "docs/trl-old",
      path: "docs/product/brief.md",
      content: "x",
      message: "m",
      title: "t",
      body: "b",
    });
    const sent = await edits.send("trl", OWNER);
    expect(sent.status).toBe("opened");
  });

  it("GivenAnOpenDocsPrOnlyTheAppCommittedTo_WhenSentWithNoPrRecorded_ThenItIsAdopted", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    await t.host.proposeFile(REPO, {
      branch: "docs/trl-old",
      path: "docs/product/brief.md",
      content: "x",
      message: "m",
      title: "t",
      body: "b",
    });
    const [old] = [...t.host.proposals];
    const sent = await t.edits.send("trl", OWNER);
    expect(sent.status).toBe("updated");
    if (sent.status === "nothing_to_send") throw new Error(sent.status);
    expect(sent.pullRequest.number).toBe(old!.opened.number);
  });

  it("GivenSomeoneElsePushedToTheDocsPr_WhenTheLastChangeIsDiscarded_ThenItsFileIsRestoredAndThePrKept", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
    const sent = await t.edits.send("trl", OWNER);
    if (sent.status !== "opened") throw new Error(sent.status);
    t.setPr(sent.pullRequest.number, "open");
    // A commit by someone else: the App refuses to close the PR.
    t.host.pullRequests
      .get(sent.pullRequest.number)!
      .commits.items.push({ sha: "h2", author: "someone" });
    const left = await t.edits.discard("trl", "product.users", OWNER);
    expect(t.host.closedWithComment).toEqual([]);
    expect(left.changes).toEqual([]);
    expect(left.pullRequest?.number).toBe(sent.pullRequest.number);
    expect((await t.project()).docsPullRequest?.number).toBe(sent.pullRequest.number);
    // The brief is written back as the default branch has it, so the discarded text can't merge.
    const last = t.host.docsCommits.at(-1)!.commit.files;
    expect(last.map((f) => f.path)).toEqual(["docs/product/brief.md"]);
    expect(last[0]!.content).not.toContain("Hikers and runners.");
  });

  describe("review proposals (AI-778)", () => {
    it("GivenAProposal_WhenStored_ThenItIsPendingFromReviewAndOneInboxRow", async () => {
      const t = await setup();
      expect(await t.edits.propose("trl", "product.users", "Hikers, runners.")).toBe(true);
      const project = await t.project();
      expect(project.pendingSectionChanges).toMatchObject([
        { sectionId: "product.users", source: "review", markdown: "Hikers, runners." },
      ]);
      await t.edits.propose("trl", "product.goals", "Log every trail.");
      expect(sectionProposalRow(await t.project())).toMatchObject({
        projectId: "trl",
        sections: ["product.users", "product.goals"],
      });
    });

    it("GivenAnOwnersPendingEdit_WhenAProposalComes_ThenTheOwnersTextStays", async () => {
      const t = await setup();
      await t.edits.edit("trl", "product.users", "Mine.", OWNER);
      expect(await t.edits.propose("trl", "product.users", "Theirs.")).toBe(false);
      expect((await t.project()).pendingSectionChanges[0]).toMatchObject({
        markdown: "Mine.",
        source: "owner",
      });
    });

    it("GivenAnOpenDocsPr_WhenAProposalComes_ThenItWaits", async () => {
      const t = await setup();
      await t.edits.edit("trl", "product.users", "Mine.", OWNER);
      const sent = await t.edits.send("trl", OWNER);
      if (sent.status !== "opened") throw new Error(sent.status);
      t.setPr(sent.pullRequest.number, "open");
      expect(await t.edits.propose("trl", "product.goals", "Theirs.")).toBe(false);
    });

    it("GivenTextOverTheCapOrAFolderSection_WhenProposed_ThenRefused", async () => {
      const t = await setup();
      expect(
        await t.edits.propose("trl", "product.users", "x".repeat(SECTION_EDIT_MAX_CHARS + 1)),
      ).toBe(false);
      expect(await t.edits.propose("trl", "architecture.decisions", "Text")).toBe(false);
      expect((await t.project()).pendingSectionChanges).toEqual([]);
    });

    it("GivenAProposalWithAReason_WhenStored_ThenItKeepsTheBaseAndTheReasonForTheInbox", async () => {
      const t = await setup();
      await t.edits.propose(
        "trl",
        "product.users",
        "Hikers, runners.",
        "  Users list\n misses runners ",
      );
      expect((await t.project()).pendingSectionChanges[0]).toMatchObject({
        base: "Hikers.",
        reason: "Users list misses runners",
      });
      expect(sectionProposalRow(await t.project())?.fixes).toEqual([
        { section: "product.users", reason: "Users list misses runners" },
      ]);
    });

    it("GivenAProposalTheDefaultBranchAlreadyHolds_WhenProposed_ThenNothingIsStored", async () => {
      const t = await setup();
      expect(await t.edits.propose("trl", "product.users", "Hikers.\n")).toBe(false);
      expect((await t.project()).pendingSectionChanges).toEqual([]);
    });

    it("GivenTheSectionChangedOnMain_WhenThePageIsRead_ThenTheReviewFixIsDroppedButTheOwnersEditIsMarked", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Misses runners");
      await t.edits.edit("trl", "product.goals", "Log every trail.", OWNER);
      t.host.files.set(
        "docs/product/brief.md",
        "# Brief\n\n## Users\n\nHikers and climbers.\n\n## Goals\n\nLog trails, fast.\n",
      );
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      const users = view.sections.find((s) => s.id === "product.users");
      const goals = view.sections.find((s) => s.id === "product.goals");
      expect(users?.pending).toBeNull();
      expect(goals?.pending?.markdown).toBe("Log every trail.");
      expect(goals?.pendingStale).toBe(true);
      expect((await t.project()).pendingSectionChanges.map((c) => c.sectionId)).toEqual([
        "product.goals",
      ]);
      expect(sectionProposalRow(await t.project())).toBeNull();
    });

    it("GivenAFixStoredAfterTheCachedRead_WhenThePageIsReadAgain_ThenItIsNotJudgedByTheOldText", async () => {
      const t = await setup();
      await t.sections.read("trl", "product", OWNER);
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Climbers."));
      t.tick(1_000);
      await t.edits.propose("trl", "product.users", "Climbers, runners.");
      // The page's minute-long cache still shows "Hikers.", which the fix never saw.
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      const users = view.sections.find((s) => s.id === "product.users");
      expect(users?.pending?.markdown).toBe("Climbers, runners.");
      expect(users?.pendingStale).toBeUndefined();
    });

    it("GivenAnUnchangedSection_WhenThePageIsRead_ThenTheFixStaysAndIsNotMarked", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.");
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      const users = view.sections.find((s) => s.id === "product.users");
      expect(users?.pending?.markdown).toBe("Hikers, runners.");
      expect(users?.pendingStale).toBeUndefined();
    });

    it("GivenAChangeSavedBeforeBasesWereKept_WhenThePageIsRead_ThenItIsNeverDropped", async () => {
      const t = await setup();
      await t.tracker.updateProject("trl", {
        pendingSectionChanges: [
          {
            sectionId: "product.users",
            path: "docs/product/brief.md#users",
            markdown: "Old fix.",
            source: "review",
            at: T0.toISOString(),
          },
        ],
      });
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      expect(view.sections.find((s) => s.id === "product.users")?.pending?.markdown).toBe(
        "Old fix.",
      );
    });

    it("GivenALaterReviewThatNoLongerFlagsASection_WhenSettled_ThenOnlyThatPagesOldFixesGo", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.");
      await t.edits.propose("trl", "product.goals", "Log every trail.");
      await t.edits.edit("trl", "product.glossary", "Trail: a path.", OWNER);
      expect(await t.edits.settleReview("trl", "product", ["product.goals"])).toEqual([
        "product.users",
      ]);
      expect((await t.project()).pendingSectionChanges.map((c) => c.sectionId).sort()).toEqual([
        "product.glossary",
        "product.goals",
      ]);
      expect(await t.edits.settleReview("trl", "architecture", [])).toEqual([]);
    });

    it("GivenAnEditSavedBetweenTheReadAndTheWrite_WhenSettled_ThenNothingIsOverwritten", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.");
      const get = t.tracker.getProject.bind(t.tracker);
      vi.spyOn(t.tracker, "getProject").mockImplementationOnce(async (id) => {
        const read = await get(id);
        // Another instance saves an owner's edit right after this read.
        const p = (await get(id))!;
        await t.tracker.updateProject(id, {
          pendingSectionChanges: [
            ...p.pendingSectionChanges,
            {
              sectionId: "product.goals",
              path: "docs/product/brief.md#goals",
              markdown: "Mine.",
              source: "owner",
              at: T0.toISOString(),
            },
          ],
        });
        return read;
      });
      expect(await t.edits.settleReview("trl", "product", [])).toEqual([]);
      expect((await t.project()).pendingSectionChanges.map((c) => c.sectionId)).toEqual([
        "product.users",
        "product.goals",
      ]);
    });

    it("GivenAnOpenDocsPr_WhenSettled_ThenNothingIsDropped", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.");
      const sent = await t.edits.send("trl", OWNER);
      if (sent.status !== "opened") throw new Error(sent.status);
      t.setPr(sent.pullRequest.number, "open");
      expect(await t.edits.settleReview("trl", "product", [])).toEqual([]);
    });

    it("GivenAnOpenDocsPrAndMainMoved_WhenThePageIsRead_ThenTheStaleFixStaysShown", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.");
      const sent = await t.edits.send("trl", OWNER);
      if (sent.status !== "opened") throw new Error(sent.status);
      t.setPr(sent.pullRequest.number, "open");
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Climbers."));
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      expect(view.sections.find((s) => s.id === "product.users")?.pending?.markdown).toBe(
        "Hikers, runners.",
      );
      expect((await t.project()).pendingSectionChanges).toHaveLength(1);
    });

    it("GivenAViewer_WhenThePageIsReadAfterMainMoved_ThenNothingIsDroppedOrShown", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.");
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Climbers."));
      const view = await t.sections.read("trl", "product", "agent:run-1");
      if (!view.readable) throw new Error(view.problem);
      const users = view.sections.find((s) => s.id === "product.users");
      expect(users?.pending).toBeNull();
      expect(users?.pendingStale).toBeUndefined();
      expect((await t.project()).pendingSectionChanges).toHaveLength(1);
    });

    it("GivenAReviewProposal_WhenOwnerDiscardsIt_ThenItIsGone", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Text");
      await t.edits.discard("trl", "product.users", OWNER);
      expect(sectionProposalRow(await t.project())).toBeNull();
    });
  });
});
