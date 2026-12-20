import { InMemoryCodeHost, InMemoryWorkTracker, type BriefAnswers } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  BRIEF_PATH,
  BRIEF_STATUS_CACHE_MS,
  BriefService,
  briefBranchPrefix,
  renderBrief,
} from "./brief";
import { parseBrief } from "./brief-parse";
import { parseReleaseNote } from "./release-note";

/** AI-484: the brief read back for the Brief page, and edits proposed from it. */

const full: BriefAnswers = {
  projectName: "Trail log",
  idea: "A log of trail runs with elevation and weather.",
  problem: "Today runs live in a watch app that hides the weather.",
  users: "Andy only.",
  business: "No revenue intent.",
  vision: "Every run logged without typing.",
  goals: ["Zero typing", "Weekly summary"],
  nonGoals: ["Social features"],
  stack: "TypeScript, React.",
  cloud: "GCP, scale to zero.",
  environments: "Dev and prod.",
  constraints: "Public repo.",
  qualityBar: "Tests and CI green.",
  design: "Calm and dense; the design file is `design.md`.",
  openQuestions: ["Which weather API?"],
};

const rendered = (answers: BriefAnswers) => {
  const result = renderBrief(answers);
  if (!result.ok) throw new Error(`rejected: ${result.section}`);
  return result.markdown;
};

describe("parseBrief", () => {
  it("GivenARenderedBrief_WhenParsed_ThenEveryAnswerComesBackAndItIsExact", () => {
    expect(parseBrief(rendered(full))).toEqual({ answers: full, exact: true });
  });

  it("GivenNoDesignNonGoalsOrOpenQuestions_WhenParsed_ThenTheyAreEmptyAndItIsExact", () => {
    const sparse = { ...full, design: undefined, nonGoals: [], openQuestions: [] };
    const { answers, exact } = parseBrief(rendered(sparse));
    expect(answers.design).toBeUndefined();
    expect(answers.nonGoals).toEqual([]);
    expect(answers.openQuestions).toEqual([]);
    expect(exact).toBe(true);
  });

  it("GivenFutureIdeas_WhenRenderedAndParsed_ThenTheyComeBackAndItIsExact", () => {
    const later = { ...full, futureIdeas: ["Share runs", "# Strava import"] };
    expect(parseBrief(rendered(later))).toEqual({ answers: later, exact: true });
    expect(parseBrief(rendered(full)).answers.futureIdeas).toBeUndefined();
  });

  it("GivenAnAnswerWithALeadingHash_WhenParsed_ThenItComesBackAsTyped", () => {
    const hashed = { ...full, vision: "# not a heading", goals: ["#1 goal"] };
    const { answers, exact } = parseBrief(rendered(hashed));
    expect(answers.vision).toBe("# not a heading");
    expect(answers.goals).toEqual(["#1 goal"]);
    expect(exact).toBe(true);
  });

  it("GivenMultiParagraphAnswers_WhenRenderedAndParsed_ThenEachIsOneLineAndStaysInItsField", () => {
    const multi = { ...full, idea: "First part.\n\nSecond part.", vision: "One.\n\nTwo." };
    const { answers, exact } = parseBrief(rendered(multi));
    expect(answers.idea).toBe("First part. Second part.");
    expect(answers.problem).toBe(full.problem);
    expect(answers.vision).toBe("One. Two.");
    expect(exact).toBe(true);
  });

  it("GivenAHandEditedBrief_WhenParsed_ThenWhatFitsTheTemplateComesBackAndItIsNotExact", () => {
    const edited = rendered(full).replace("## Vision\n\n", "## Vision\n\nAdded by hand.\n\n");
    const { answers, exact } = parseBrief(edited.replace(/- \*\*Cloud:\*\*.*\n/, ""));
    expect(answers.vision).toBe("Added by hand. Every run logged without typing.");
    expect(answers.cloud).toBeUndefined();
    expect(answers.stack).toBe(full.stack);
    expect(exact).toBe(false);
  });

  it("GivenTextThatIsNotABrief_WhenParsed_ThenNoAnswersAndNotExact", () => {
    expect(parseBrief("hello\n")).toEqual({ answers: {}, exact: false });
  });
});

describe("BriefService current and edit", () => {
  const REPO = "albernhagen/trail-log";
  const OWNER = "user:uid-1" as const;
  const setup = async (repos = [REPO]) => {
    const tracker = new InMemoryWorkTracker();
    const host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    const project = await tracker.createProject({ name: "Trail log", key: "TRL", repos });
    let now = new Date("2026-12-03T08:00:00.000Z");
    const service = new BriefService(tracker, host, () => now);
    const tick = (ms: number) => (now = new Date(now.getTime() + ms));
    return { tracker, host, project, service, tick };
  };

  it("GivenABriefOnTheDefaultBranch_WhenRead_ThenTheFileAndItsAnswersComeBack", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, rendered(full));
    expect(await service.current(project.id, OWNER)).toEqual({
      readable: true,
      repo: REPO,
      defaultBranch: "main",
      markdown: rendered(full),
      answers: full,
      exact: true,
      pullRequest: null,
    });
  });

  it("GivenNoBrief_WhenRead_ThenReadableWithNoFile", async () => {
    const { project, service } = await setup();
    expect(await service.current(project.id, OWNER)).toMatchObject({
      readable: true,
      markdown: null,
      answers: null,
    });
  });

  it("GivenNoRepo_WhenRead_ThenUnreadableWithTheReason", async () => {
    const { project, service } = await setup([]);
    expect(await service.current(project.id, OWNER)).toEqual({
      readable: false,
      problem: "project TRL has no repo",
    });
  });

  it("GivenNoCodeHost_WhenRead_ThenUnreadable", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "T", key: "TRL", repos: [REPO] });
    const service = new BriefService(tracker, null, () => new Date());
    expect(await service.current(project.id, OWNER)).toEqual({
      readable: false,
      problem: "GitHub is not connected",
    });
  });

  it.each(["agent:run-1", "system"] as const)(
    "GivenTheCaller%s_WhenReadingOrEditing_ThenForbidden",
    async (actor) => {
      const { host, project, service } = await setup();
      await expect(service.current(project.id, actor)).rejects.toMatchObject({ code: "forbidden" });
      await expect(service.edit(project.id, full, actor)).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(host.proposals).toHaveLength(0);
    },
  );

  it("GivenAnEdit_WhenSaved_ThenAPrChangesOnlyTheBriefAndTheDraftStays", async () => {
    const { tracker, host, project, service } = await setup();
    host.files.set(BRIEF_PATH, rendered(full));
    const { goals, nonGoals, openQuestions, idea, problem, users, business, vision } = full;
    const answers = { idea, problem, users, business, vision, goals, nonGoals, openQuestions };
    const blank = { stack: "", cloud: "", environments: "", constraints: "", qualityBar: "" };
    const output = {
      answers: { ...answers, ...blank, design: "" },
      research: "## Ideas",
      sources: [],
      questions: [],
    };
    const draft = {
      output,
      runId: "r1",
      draftedAt: "2026-12-01T00:00:00.000Z",
      answers: [],
      settled: [],
    };
    await tracker.updateProject(project.id, { briefDraft: draft });
    const edited = { ...full, vision: "A sharper vision." };
    const result = await service.edit(project.id, edited, OWNER);
    expect(result).toMatchObject({ status: "opened", revised: true });
    const { proposal } = host.proposals[0]!;
    expect(proposal).toMatchObject({ path: BRIEF_PATH, content: rendered(edited) });
    expect(proposal.extraFiles).toBeUndefined();
    expect(proposal.branch.startsWith(briefBranchPrefix(project.id))).toBe(true);
    expect(proposal.body).toContain("Brief page");
    expect(parseReleaseNote(proposal.body).problems).toEqual([]); // AI-529
    expect((await tracker.getProject(project.id))!.briefDraft).not.toBeNull();
  });

  it("GivenAnOpenBriefPr_WhenEditedAgain_ThenRefusedLinkingItUntilItCloses", async () => {
    const { host, project, service } = await setup();
    const first = await service.edit(project.id, full, OWNER);
    if (first.status !== "opened") throw new Error("expected a PR");
    await expect(
      service.edit(project.id, { ...full, vision: "Again." }, OWNER),
    ).rejects.toMatchObject({ code: "brief_pr_open", details: [first.pullRequest.url] });
    expect(host.proposals).toHaveLength(1);
    host.closedProposals.add(first.pullRequest.number);
    expect(await service.edit(project.id, { ...full, vision: "Again." }, OWNER)).toMatchObject({
      status: "opened",
    });
  });

  it("GivenTwoEditsAtOnce_WhenSaved_ThenOnlyOnePrOpensAndTheOtherIsRefused", async () => {
    const { host, project, service } = await setup();
    const results = await Promise.allSettled([
      service.edit(project.id, full, OWNER),
      service.edit(project.id, { ...full, vision: "Other." }, OWNER),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "brief_pr_open" });
    expect(host.proposals).toHaveLength(1);
  });

  it("GivenAnOpenBriefPr_WhenRead_ThenItIsLinked", async () => {
    const { project, service } = await setup();
    const opened = await service.edit(project.id, full, OWNER);
    expect((await service.current(project.id, OWNER)) as { pullRequest: unknown }).toMatchObject({
      pullRequest: opened.status === "opened" ? opened.pullRequest : null,
    });
  });

  it("GivenARead_WhenReadAgainWithinTheCacheWindow_ThenTheCodeHostIsNotAskedAgain", async () => {
    const { host, project, service, tick } = await setup();
    await service.current(project.id, OWNER);
    host.files.set(BRIEF_PATH, rendered(full));
    expect(await service.current(project.id, OWNER)).toMatchObject({ markdown: null });
    tick(BRIEF_STATUS_CACHE_MS);
    expect(await service.current(project.id, OWNER)).toMatchObject({ markdown: rendered(full) });
  });

  it("GivenASectionOverItsCap_WhenEdited_ThenRefusedAndNoPr", async () => {
    const { host, project, service } = await setup();
    const long = Array.from({ length: 201 }, (_, i) => `w${i}`).join(" ");
    await expect(service.edit(project.id, { ...full, vision: long }, OWNER)).rejects.toMatchObject({
      code: "brief_too_long",
      details: ["Vision"],
    });
    expect(host.proposals).toHaveLength(0);
  });
});
