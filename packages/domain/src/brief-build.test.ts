import { describe, expect, it } from "vitest";
import { buildBrief } from "./brief-build";
import { briefTrimmed } from "./brief-trim";
import { FUTURE_IDEAS_MAX_WORDS, type BriefAnswers } from "@andy/contracts";
import { countWords, FUTURE_IDEAS_NOTE, renderBrief } from "./brief-render";
import { parseBrief } from "./brief-parse";

/** AI-744: the brief rebuilt from the Product page's sections. */

const BRIEF = [
  "# Project brief — Trail log",
  "## Idea",
  "Old idea.",
  "## Vision",
  "Keep this vision.",
  "## Goals and non-goals",
  "Old goals.",
  "",
].join("\n\n");

const change = (
  sectionId: "product.overview" | "product.goals" | "product.future",
  markdown: string,
) => ({
  sectionId,
  path: `docs/product/${sectionId.split(".")[1]}.md`,
  markdown,
});

describe("buildBrief", () => {
  it("GivenAnOverviewChange_WhenBuilt_ThenOnlyTheIdeaSectionChanges", () => {
    const out = buildBrief(BRIEF, [change("product.overview", "# Overview\n\nA trail log.")]);
    expect(out).toContain("## Idea\n\nA trail log.");
    expect(out).toContain("## Vision\n\nKeep this vision.");
    expect(out).toContain("## Goals and non-goals\n\nOld goals.");
    expect(out).not.toContain("# Overview\n");
  });

  it("GivenTextOverTheCap_WhenBuilt_ThenItIsCutToTheCapAndReported", () => {
    const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    const changes = [change("product.goals", long)];
    const out = buildBrief(BRIEF, changes);
    const body = /## Goals and non-goals\n\n([\s\S]*?)\n*$/.exec(out)![1]!;
    expect(countWords(body)).toBe(300);
    expect(briefTrimmed(changes)).toEqual(["Goals and non-goals"]);
  });

  it("GivenFutureIdeasOnTheProductPage_WhenBuilt_ThenTheBriefEndsWithThemUnderItsNoteWithinTheCap", () => {
    const long = Array.from({ length: 100 }, (_, i) => `w${i}`).join(" ");
    const changes = [change("product.future", `# Future ideas\n\n- Share runs\n- ${long}`)];
    const out = buildBrief(BRIEF, changes);
    const body = /## Future ideas\n\n([\s\S]*?)\n*$/.exec(out)![1]!;
    expect(body.startsWith(`${FUTURE_IDEAS_NOTE}\n\n- Share runs\n- w0 `)).toBe(true);
    expect(countWords(body)).toBe(70);
    expect(briefTrimmed(changes)).toEqual(["Future ideas"]);
    expect(parseBrief(out).answers.futureIdeas?.[0]).toBe("Share runs");
  });

  it("GivenProseFutureIdeas_WhenBuiltAndReadBack_ThenEachLineIsAnIdeaAndItIsExact", () => {
    const md = renderBrief(answers);
    if (!md.ok) throw new Error("render");
    const out = buildBrief(md.markdown, [
      change("product.future", "# Future ideas\n\nShare runs\n\n* Strava import"),
    ]);
    expect(parseBrief(out)).toEqual({
      answers: { ...answers, futureIdeas: ["Share runs", "Strava import"] },
      exact: true,
    });
  });

  it("GivenAFirstIdeaOverTheCapThenMore_WhenBuilt_ThenTheSectionStaysWithinItsCap", () => {
    const long = Array.from({ length: 100 }, (_, i) => `w${i}`).join(" ");
    const many = Array.from({ length: 20 }, (_, i) => `- idea ${i} more`).join("\n");
    for (const source of [`- ${long}\n- Share runs today`, many]) {
      const out = buildBrief(BRIEF, [change("product.future", source)]);
      const body = /## Future ideas\n\n([\s\S]*?)\n*$/.exec(out)![1]!;
      expect(countWords(body)).toBeLessThanOrEqual(FUTURE_IDEAS_MAX_WORDS);
      expect(body.split("\n").filter((l) => l.startsWith("- ")).length).toBeLessThanOrEqual(15);
    }
  });

  it("GivenAnEmptyFutureIdeasSection_WhenBuilt_ThenTheBriefHasNoFutureIdeasSection", () => {
    const md = renderBrief({ ...answers, futureIdeas: ["Old idea"] });
    if (!md.ok) throw new Error("render");
    const out = buildBrief(md.markdown, [change("product.future", "# Future ideas\n")]);
    expect(out).not.toContain("## Future ideas");
    expect(parseBrief(out)).toEqual({ answers: answers, exact: true });
  });

  it("GivenTextWithinTheCapOrMappedIntoTheBrief_WhenChecked_ThenNothingIsTrimmed", () => {
    expect(briefTrimmed([change("product.goals", "Short.")])).toEqual([]);
    const long = Array.from({ length: 400 }, () => "w").join(" ");
    const mapped = { ...change("product.goals", long), path: "docs/product/brief.md#goals" };
    expect(briefTrimmed([mapped])).toEqual([]);
  });

  it("GivenFencesAndHeadings_WhenBuilt_ThenTheySpawnNoBriefSections", () => {
    const out = buildBrief(BRIEF, [change("product.goals", "## Extra\n```\ncode\n```")]);
    expect(out).not.toContain("## Extra");
    expect(out).not.toContain("```");
  });

  const answers: BriefAnswers = {
    projectName: "Trail log",
    idea: "Old idea.",
    problem: "Old problem.",
    users: "Old users.",
    business: "Old business.",
    vision: "Keep this vision.",
    goals: ["Zero typing"],
    nonGoals: [],
    stack: "TypeScript.",
    cloud: "GCP.",
    environments: "Dev and prod.",
    constraints: "Old constraints.",
    qualityBar: "CI green.",
    design: "Calm.",
    openQuestions: [],
  };
  const rendered = () => {
    const r = renderBrief(answers);
    if (!r.ok) throw new Error(r.section);
    return r.markdown;
  };

  it("GivenABulletedSectionWithHeading_WhenBuilt_ThenTheHeadingWordsAreNotInTheAnswer", () => {
    const out = buildBrief(rendered(), [
      {
        sectionId: "architecture.constraints",
        path: "docs/architecture/constraints.md",
        markdown: "# Constraints\n\n- Public repo.\n- No secrets.",
      },
    ]);
    expect(parseBrief(out).answers.constraints).toBe("- Public repo. - No secrets.");
  });

  it("GivenAMultiAnswerSection_WhenOneAnswerChanges_ThenTheOtherAnswersStayAndItStillParses", () => {
    const out = buildBrief(rendered(), [
      {
        sectionId: "architecture.constraints",
        path: "docs/architecture/constraints.md",
        markdown: "# Constraints\n\nPublic repo.\nNo secrets.",
      },
      change("product.overview", "A trail log."),
    ]);
    const { answers: got, exact } = parseBrief(out);
    expect(exact).toBe(true);
    expect(got.constraints).toBe("Public repo. No secrets.");
    expect(got.stack).toBe("TypeScript.");
    expect(got.cloud).toBe("GCP.");
    expect(got.environments).toBe("Dev and prod.");
    expect(got.qualityBar).toBe("CI green.");
    expect(got.design).toBe("Calm.");
    expect(got.idea).toBe("A trail log.");
    expect(got.problem).toBe("Old problem.");
  });
});
