import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  SECTION_EDIT_MAX_CHARS,
  type PullRequestState,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DOCS_PR_MAX_CHARS, renderDocsFile } from "./docs-file-render";
import { DomainError } from "./errors";
import type * as MergeVerdict from "./merge-verdict";
import { AUTOPILOT_ACTOR } from "./permissions";
import { DOCS_PR_CHECK_MS, SectionEditService } from "./section-edits";
import { sectionProposalRow } from "./section-proposals";
import { SECTIONS_CACHE_MS, SECTION_MAP_PATH, SectionService } from "./sections";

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
        // AI-1289: the section's default-branch text when saved.
        base: "Hikers.",
        reason: null,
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
      await t.edits.propose("trl", "product.goals", "Log every trail.", "Goals miss trail logs");
      expect(sectionProposalRow(await t.project())).toMatchObject({
        projectId: "trl",
        sections: [
          { id: "product.users", reason: null },
          { id: "product.goals", reason: "Goals miss trail logs" },
        ],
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

    it("GivenAProposal_WhenStored_ThenItKeepsTheSectionsTextAsBaseAndTheFindingAsReason", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.goals", "Log every trail.", "Goals miss trail logs");
      expect((await t.project()).pendingSectionChanges[0]).toMatchObject({
        base: "Log trails.",
        reason: "Goals miss trail logs",
      });
    });

    it("GivenAProposalThatIsAlreadyTheSectionsText_WhenProposed_ThenRefused", async () => {
      const t = await setup();
      expect(await t.edits.propose("trl", "product.goals", "Log trails.", "Same")).toBe(false);
      expect((await t.project()).pendingSectionChanges).toEqual([]);
    });

    it("GivenAReviewProposal_WhenOwnerDiscardsIt_ThenItIsGone", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Text");
      await t.edits.discard("trl", "product.users", OWNER);
      expect(sectionProposalRow(await t.project())).toBeNull();
    });
  });

  describe("stale pending changes (AI-1289)", () => {
    /** Reads the product page after the page cache expires; returns the users section. */
    const readUsers = async (t: Awaited<ReturnType<typeof setup>>) => {
      t.tick(SECTIONS_CACHE_MS + 1);
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      return view.sections.find((s) => s.id === "product.users")!;
    };

    it("GivenAReviewFixAndTheSectionChangedOnMain_WhenThePageIsRead_ThenTheFixIsDropped", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Hikers and skiers."));
      const users = await readUsers(t);
      expect(users.pending).toBeNull();
      expect((await t.project()).pendingSectionChanges).toEqual([]);
      expect(sectionProposalRow(await t.project())).toBeNull();
    });

    it("GivenAReviewFixAlreadyOnMain_WhenThePageIsRead_ThenTheFixIsDropped", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Hikers, runners."));
      expect((await readUsers(t)).pending).toBeNull();
      expect((await t.project()).pendingSectionChanges).toEqual([]);
    });

    it("GivenAReviewFixAndAnUnchangedSection_WhenThePageIsRead_ThenItShowsWithItsReason", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      const users = await readUsers(t);
      expect(users.pending).toMatchObject({ reason: "Users miss runners", base: "Hikers." });
      expect(users.pendingStale).toBe(false);
    });

    it("GivenAReviewFixSavedAfterTheCachedRead_WhenThePageIsRead_ThenItIsKept", async () => {
      const t = await setup();
      await t.sections.read("trl", "product", OWNER);
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Hikers and skiers."));
      t.tick(1000);
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      // The cached read still holds the old text; the fix's base is newer, so it stays.
      const view = await t.sections.read("trl", "product", OWNER);
      if (!view.readable) throw new Error(view.problem);
      expect(view.sections.find((s) => s.id === "product.users")?.pending).not.toBeNull();
      expect((await t.project()).pendingSectionChanges).toHaveLength(1);
    });

    it("GivenAnOwnersEditAndTheSectionChangedOnMain_WhenThePageIsRead_ThenItIsKeptAndMarked", async () => {
      const t = await setup();
      await t.edits.edit("trl", "product.users", "Hikers and runners.", OWNER);
      expect((await readUsers(t)).pendingStale).toBe(false);
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Hikers and skiers."));
      const users = await readUsers(t);
      expect(users.pending?.markdown).toBe("Hikers and runners.");
      expect(users.pendingStale).toBe(true);
      expect((await t.project()).pendingSectionChanges).toHaveLength(1);
    });

    it("GivenAChangeStoredBeforeBases_WhenThePageIsRead_ThenItIsNeverStale", async () => {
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
      const users = await readUsers(t);
      expect(users.pending?.markdown).toBe("Old fix.");
      expect(users.pendingStale).toBe(false);
    });

    it("GivenAnOpenDocsPr_WhenAStaleReviewFixIsRead_ThenItIsKeptAndMarked", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      const sent = await t.edits.send("trl", OWNER);
      if (sent.status !== "opened") throw new Error(sent.status);
      t.setPr(sent.pullRequest.number, "open");
      t.host.files.set("docs/product/brief.md", BRIEF.replace("Hikers.", "Hikers and skiers."));
      const users = await readUsers(t);
      expect(users.pending?.markdown).toBe("Hikers, runners.");
      expect(users.pendingStale).toBe(true);
    });

    it("GivenAWeeklyReviewThatDidNotProposeAFixAgain_WhenPruned_ThenOnlyThatPagesReviewFixesGo", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      await t.edits.edit("trl", "product.goals", "Mine.", OWNER);
      const dropped = await t.edits.pruneReviewFixes(
        "trl",
        ["product.users", "product.goals"],
        new Set(),
      );
      expect(dropped).toEqual(["product.users"]);
      expect((await t.project()).pendingSectionChanges).toMatchObject([
        { sectionId: "product.goals", source: "owner" },
      ]);
    });

    it("GivenAnEditSavedBetweenTheReadAndTheWrite_WhenSettled_ThenNothingIsOverwritten", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      const realGet = t.tracker.getProject.bind(t.tracker);
      let injected = false;
      t.tracker.getProject = async (id: string) => {
        const project = await realGet(id);
        if (!injected && project) {
          injected = true;
          // Another API instance saves an owner edit right after this read.
          await t.tracker.updateProject(id, {
            pendingSectionChanges: [
              ...project.pendingSectionChanges,
              {
                sectionId: "product.goals",
                path: "docs/product/brief.md#goals",
                markdown: "Mine.",
                source: "owner",
                at: T0.toISOString(),
                base: null,
                reason: null,
              },
            ],
          });
        }
        return project;
      };
      const dropped = await t.edits.pruneReviewFixes("trl", ["product.users"], new Set());
      expect(dropped).toEqual([]);
      const stored = (await t.project()).pendingSectionChanges;
      expect(stored.map((c) => c.sectionId).sort()).toEqual(["product.goals", "product.users"]);
    });

    it("GivenASaveInFlight_WhenPruned_ThenItSkipsWithoutWriting", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      const realUpdate = t.tracker.updateProject.bind(t.tracker);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const inSave = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writes: unknown[] = [];
      t.tracker.updateProject = async (...args: Parameters<typeof realUpdate>) => {
        writes.push(args[1]);
        entered();
        await gate;
        return realUpdate(...args);
      };
      const save = t.edits.edit("trl", "product.goals", "Mine.", OWNER);
      await inSave;
      const before = writes.length;
      const dropped = await t.edits.pruneReviewFixes("trl", ["product.users"], new Set());
      expect(dropped).toEqual([]);
      expect(writes).toHaveLength(before);
      release();
      await save;
      expect((await t.project()).pendingSectionChanges.map((c) => c.sectionId).sort()).toEqual([
        "product.goals",
        "product.users",
      ]);
    });

    it("GivenAWeeklyReviewThatProposedAFixAgain_WhenPruned_ThenItStays", async () => {
      const t = await setup();
      await t.edits.propose("trl", "product.users", "Hikers, runners.", "Users miss runners");
      expect(
        await t.edits.pruneReviewFixes("trl", ["product.users"], new Set(["product.users"])),
      ).toEqual([]);
      // Another page's review does not touch it.
      expect(await t.edits.pruneReviewFixes("trl", ["architecture.data"], new Set())).toEqual([]);
      expect((await t.project()).pendingSectionChanges).toHaveLength(1);
    });
  });
});
