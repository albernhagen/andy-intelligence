import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  SECTION_EDIT_MAX_CHARS,
  type EventActor,
  type Run,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { DOCS_PR_MAX_CHARS } from "./docs-file-render";
import { DomainError } from "./errors";
import { FirstFillService } from "./first-fill";
import { SectionEditService } from "./section-edits";
import { SECTION_MAP_PATH, SectionService, type FirstFillSection } from "./sections";
import { TIER_ROUTES } from "./tiers";

/** AI-741 (ADR-0297): the first fill drafts every empty section as pending changes. */

const REPO = "albernhagen/trail-log";
const OWNER = "user:andy-uid";
const T0 = new Date("2026-12-13T08:00:00.000Z");
const BRIEF = "# Brief\n\n## Users\n\nHikers.\n\n## Goals\n\n\n";

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  await tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  // Users has text; Goals is a heading with only blank lines (empty); the rest are missing.
  host.files.set(
    SECTION_MAP_PATH,
    JSON.stringify({
      sections: {
        "product.users": "docs/product/brief.md#users",
        "product.goals": "docs/product/brief.md#goals",
      },
    }),
  );
  host.files.set("docs/product/brief.md", BRIEF);
  host.files.set("docs/architecture/data.md", "Firestore holds the trails.\n");
  const clock = () => T0;
  const runs = new InMemoryRunStore(clock);
  const edits = new SectionEditService(tracker, host, clock, () => "abc123");
  const sections = new SectionService(tracker, host, clock, edits);
  const starts: { sections: readonly FirstFillSection[]; actor: EventActor }[] = [];
  let refusal: DomainError | null = null;
  const start = {
    async requestProjectTask(
      projectId: string,
      step: string,
      input: { sections?: readonly FirstFillSection[] },
      actor: EventActor,
    ): Promise<Run> {
      if (refusal) throw refusal;
      starts.push({ sections: input.sections ?? [], actor });
      return runs.create({
        projectId,
        ticketId: null,
        step: step as Run["step"],
        route: TIER_ROUTES.strong,
        tier: "strong",
      });
    },
  };
  const fill = new FirstFillService({ tracker, sections, edits, runs, start, now: clock });
  return {
    tracker,
    host,
    runs,
    edits,
    fill,
    starts,
    refuse: (err: DomainError | null) => (refusal = err),
    project: async () => (await tracker.getProject("trl"))!,
  };
}

const drafts = (...ids: string[]) => ({
  summary: "Drafted from the README and the ADRs.",
  sections: ids.map((id) => ({
    sectionId: id as "product.overview",
    markdown: `Draft of ${id}.`,
  })),
});

describe("FirstFillService.auto", () => {
  it("GivenEmptySectionsAndNoFirstFill_WhenMainMoves_ThenOneTaskStartsForTheEmptySectionsOnly", async () => {
    const t = await setup();
    expect(await t.fill.auto("trl")).toBe("started");
    expect(t.starts).toHaveLength(1);
    const ids = t.starts[0]!.sections.map((s) => s.id);
    // Users and Data have text; Decisions is a folder: none is drafted.
    expect(ids).not.toContain("product.users");
    expect(ids).not.toContain("architecture.data");
    expect(ids).not.toContain("architecture.decisions");
    expect(ids).toContain("product.goals");
    expect(ids).toContain("product.overview");
    expect(t.starts[0]!.actor).toBe("system");
    expect((await t.project()).firstFill?.runId).toBeTruthy();
    // Once per project: the next commit starts nothing.
    expect(await t.fill.auto("trl")).toBe("already_ran");
    expect(t.starts).toHaveLength(1);
  });

  it("GivenTheSpendCapIsReached_WhenMainMoves_ThenNoTaskStartsAndTheNextCommitTriesAgain", async () => {
    const t = await setup();
    t.refuse(
      new DomainError("spend_cap", "no paid agent task: the project's daily cap is reached"),
    );
    expect(await t.fill.auto("trl")).toBe("refused");
    expect(t.starts).toHaveLength(0);
    expect((await t.project()).firstFill).toBeNull();
    t.refuse(null);
    expect(await t.fill.auto("trl")).toBe("started");
  });

  it("GivenAPausedProject_WhenMainMoves_ThenNoTaskStarts", async () => {
    const t = await setup();
    await t.tracker.updateProject("trl", { paused: true });
    expect(await t.fill.auto("trl")).toBe("skipped");
    expect(t.starts).toHaveLength(0);
  });

  it("GivenEverySectionHasText_WhenMainMoves_ThenNoTaskAndItIsNotCheckedAgain", async () => {
    const t = await setup();
    t.host.files.set(SECTION_MAP_PATH, JSON.stringify({ sections: {} }));
    for (const path of [
      "docs/product/overview.md",
      "docs/product/users.md",
      "docs/product/goals.md",
      "docs/product/features.md",
      "docs/product/glossary.md",
      "docs/product/open-questions.md",
      "docs/architecture/overview.md",
      "docs/architecture/components.md",
      "docs/architecture/outside-services.md",
      "docs/architecture/constraints.md",
      "docs/architecture/open-questions.md",
    ]) {
      t.host.files.set(path, "Some text.\n");
    }
    expect(await t.fill.auto("trl")).toBe("nothing_empty");
    expect(t.starts).toHaveLength(0);
    expect((await t.project()).firstFill).toEqual({ runId: null, at: T0.toISOString() });
    expect(await t.fill.auto("trl")).toBe("already_ran");
  });
});

describe("FirstFillService.start", () => {
  it("GivenACallerWhoIsNotTheOwner_WhenStarting_ThenRefused", async () => {
    const t = await setup();
    await expect(t.fill.start("trl", "agent:r1")).rejects.toMatchObject({ code: "forbidden" });
    expect(t.starts).toHaveLength(0);
  });

  it("GivenAFailedFirstFill_WhenTheOwnerStartsAgain_ThenANewTaskStarts", async () => {
    const t = await setup();
    await t.fill.auto("trl");
    const first = (await t.project()).firstFill!.runId!;
    await t.runs.update(first, { status: "failed", error: "The task timed out." }, ["queued"]);
    const view = await t.fill.view(await t.project());
    expect(view).toMatchObject({ status: "failed", message: "The task timed out." });
    const again = await t.fill.start("trl", OWNER);
    expect(again.id).not.toBe(first);
    expect((await t.project()).firstFill?.runId).toBe(again.id);
    expect(await t.fill.view(await t.project())).toMatchObject({ status: "running" });
  });
});

describe("FirstFillService.applyRun", () => {
  it("GivenDrafts_WhenTheTaskEnds_ThenEachEmptySectionIsPendingAndNoDocsPrOpensUntilAndySends", async () => {
    const t = await setup();
    await t.fill.auto("trl");
    const run = (await t.runs.get((await t.project()).firstFill!.runId!))!;
    const summary = await t.fill.applyRun(
      run,
      drafts("product.overview", "product.goals", "product.users", "architecture.data"),
    );
    const project = await t.project();
    expect(project.pendingSectionChanges.map((c) => [c.sectionId, c.source])).toEqual([
      ["product.overview", "first_fill"],
      ["product.goals", "first_fill"],
    ]);
    // Sections with text are left unchanged.
    expect(summary).toContain("Skipped product.users, architecture.data");
    expect(summary).toContain("read them, then Send");
    // Agent text reaches the repo only through Andy's Send.
    expect(t.host.proposals).toHaveLength(0);
    expect(project.docsPullRequest).toBeNull();
    await t.edits.send("trl", "user:andy-uid");
    expect(t.host.proposals).toHaveLength(1);
    const files = [
      t.host.proposals[0]!.proposal,
      ...t.host.docsCommits.flatMap((c) => c.commit.files),
    ];
    const brief = files.find((f) => f.path === "docs/product/brief.md");
    expect(brief?.content).toContain("## Users\n\nHikers.");
    expect(brief?.content).toContain("## Goals\n\nDraft of product.goals.");
    expect(files.some((f) => f.path === "docs/architecture/data.md")).toBe(false);
    expect((await t.project()).docsPullRequest).not.toBeNull();
    expect(t.host.proposals[0]!.proposal.body).toContain("first-fill agent task");
  });

  it("GivenAnOwnersPendingChange_WhenTheTaskEnds_ThenTheOwnersChangeIsKept", async () => {
    const t = await setup();
    await t.fill.auto("trl");
    await t.edits.edit("trl", "product.overview", "Andy's overview.", OWNER);
    const run = (await t.runs.get((await t.project()).firstFill!.runId!))!;
    await t.fill.applyRun(run, drafts("product.overview"));
    const changes = (await t.project()).pendingSectionChanges;
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ markdown: "Andy's overview.", source: "owner" });
  });

  it("GivenAnotherProjectsRun_WhenApplied_ThenRefused", async () => {
    const t = await setup();
    const run = await t.runs.create({
      projectId: "trl",
      ticketId: null,
      step: "plan-project",
      route: TIER_ROUTES.strong,
      tier: "strong",
    });
    await expect(t.fill.applyRun(run, drafts("product.overview"))).rejects.toThrow();
    expect((await t.project()).pendingSectionChanges).toEqual([]);
  });
});

describe("SectionEditService.fill skips (AI-741)", () => {
  const mapWith = (extra: Record<string, string>) =>
    JSON.stringify({
      sections: {
        "product.users": "docs/product/brief.md#users",
        "product.goals": "docs/product/brief.md#goals",
        ...extra,
      },
    });
  const draft = (sectionId: string, markdown: string) => ({
    sectionId: sectionId as "product.overview",
    markdown,
  });

  it("GivenAFolderSection_WhenFilled_ThenSkippedAndNothingStored", async () => {
    const t = await setup();
    t.host.files.set(SECTION_MAP_PATH, mapWith({ "product.features": "docs/product/features/" }));
    const result = await t.edits.fill(
      "trl",
      [draft("product.features", "Folder text.")],
      new Set(["product.features"]),
    );
    expect(result).toEqual({ stored: [], skipped: ["product.features"] });
    expect((await t.project()).pendingSectionChanges).toEqual([]);
    expect(t.host.proposals).toHaveLength(0);
  });

  it("GivenASectionNotInAPlainDocsMarkdownFile_WhenFilled_ThenSkipped", async () => {
    const t = await setup();
    t.host.files.set(SECTION_MAP_PATH, mapWith({ "product.features": "docs/.features.md" }));
    const result = await t.edits.fill(
      "trl",
      [draft("product.features", "Hidden file text.")],
      new Set(["product.features"]),
    );
    expect(result.skipped).toEqual(["product.features"]);
    expect((await t.project()).pendingSectionChanges).toEqual([]);
  });

  it("GivenADraftOverTheEditLimit_WhenFilled_ThenSkipped", async () => {
    const t = await setup();
    const result = await t.edits.fill(
      "trl",
      [draft("product.overview", "x".repeat(SECTION_EDIT_MAX_CHARS + 1))],
      new Set(["product.overview"]),
    );
    expect(result.skipped).toEqual(["product.overview"]);
    expect((await t.project()).pendingSectionChanges).toEqual([]);
  });

  it("GivenDraftsPastTheDocsPrLimit_WhenFilled_ThenTheOnesThatFitAreStoredAndTheRestSkipped", async () => {
    const t = await setup();
    const ids = [
      "product.overview",
      "product.features",
      "product.glossary",
      "product.questions",
      "architecture.overview",
      "architecture.components",
    ];
    const big = "y".repeat(SECTION_EDIT_MAX_CHARS);
    const fit = Math.floor(DOCS_PR_MAX_CHARS / SECTION_EDIT_MAX_CHARS);
    const result = await t.edits.fill(
      "trl",
      ids.map((id) => draft(id, big)),
      new Set(ids as "product.overview"[]),
    );
    expect(result.stored).toEqual(ids.slice(0, fit));
    expect(result.skipped).toEqual(ids.slice(fit));
    const total = (await t.project()).pendingSectionChanges.reduce(
      (n, c) => n + c.markdown.length,
      0,
    );
    expect(total).toBeLessThanOrEqual(DOCS_PR_MAX_CHARS);
  });

  it("GivenAnOwnersUnsentEdit_WhenTheTaskEnds_ThenNothingIsPublished", async () => {
    const t = await setup();
    await t.edits.edit("trl", "product.users", "Private draft.", "user:andy-uid");
    await t.fill.auto("trl");
    const run = (await t.runs.get((await t.project()).firstFill!.runId!))!;
    await t.fill.applyRun(run, drafts("product.overview"));
    expect(t.host.proposals).toHaveLength(0);
    expect(t.host.docsCommits).toHaveLength(0);
    const project = await t.project();
    expect(project.pendingSectionChanges.map((c) => c.sectionId).sort()).toEqual([
      "product.overview",
      "product.users",
    ]);
  });

  it("GivenAnotherSectionWriteHoldsTheLock_WhenTheTaskEnds_ThenTheReportIsRetriedAndNothingIsLost", async () => {
    const t = await setup();
    await t.fill.auto("trl");
    const run = (await t.runs.get((await t.project()).firstFill!.runId!))!;
    vi.spyOn(t.edits, "fill").mockRejectedValueOnce(
      new DomainError("rate_limited", "another section change is being saved; try again"),
    );
    await expect(t.fill.applyRun(run, drafts("product.overview"))).rejects.toThrow(
      /first fill not stored yet/,
    );
    expect((await t.project()).pendingSectionChanges).toEqual([]);
    await t.fill.applyRun(run, drafts("product.overview"));
    expect((await t.project()).pendingSectionChanges.map((c) => c.sectionId)).toEqual([
      "product.overview",
    ]);
  });
});

describe("SectionService.read draftable (AI-741)", () => {
  it("GivenAFolderAndAHiddenFile_WhenTheOwnerReads_ThenOnlySectionsTheFirstFillMayDraftCount", async () => {
    const t = await setup();
    t.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({
        sections: {
          "product.users": "docs/product/brief.md#users",
          "product.goals": "docs/product/brief.md#goals",
          "product.features": "docs/.features.md",
          "product.glossary": "docs/product/glossary/",
        },
      }),
    );
    const sections = new SectionService(t.tracker, t.host, () => T0, t.edits);
    const owner = await sections.read("trl", "product", OWNER);
    // Empty and draftable: overview, goals, questions. Users has text; features, glossary and
    // future ideas (AI-937) are never drafted.
    expect(owner.readable && owner.draftable).toBe(3);
    await t.edits.edit("trl", "product.overview", "Andy's overview.", OWNER);
    const after = await sections.read("trl", "product", OWNER);
    expect(after.readable && after.draftable).toBe(2);
    const reader = await sections.read("trl", "product", "system");
    expect(reader.readable && reader.draftable).toBe(0);
  });
});
