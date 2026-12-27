import { describe, expect, it } from "vitest";
import { buildBrief, buildBriefReport, withBriefKeptNote } from "./brief-build";
import { briefTrimmed, cutAtSentence } from "./brief-trim";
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

  it("GivenTextOverTheCapAndNoAnswer_WhenBuilt_ThenItIsCutAtASentenceEndAndReported", () => {
    // Sentences of five words, 400 words in all: the cut keeps 60 whole sentences.
    const long = Array.from({ length: 80 }, (_, i) => `w${i} a b c d.`).join(" ");
    const changes = [change("product.goals", long)];
    const out = buildBrief(BRIEF.replace("Old goals.", "None yet."), changes);
    const body = /## Goals and non-goals\n\n([\s\S]*?)\n*$/.exec(out)![1]!;
    expect(countWords(body)).toBe(300);
    expect(body.endsWith("w59 a b c d.")).toBe(true);
    expect(briefTrimmed(changes)).toEqual(["Goals and non-goals"]);
  });

  it("GivenFutureIdeasOnTheProductPage_WhenBuilt_ThenTheBriefEndsWithThemUnderItsNoteWithinTheCap", () => {
    const long = Array.from({ length: 20 }, (_, i) => `w${i} a b c d.`).join(" ");
    const changes = [change("product.future", `# Future ideas\n\n- Share runs\n- ${long}`)];
    const out = buildBrief(BRIEF, changes);
    const body = /## Future ideas\n\n([\s\S]*?)\n*$/.exec(out)![1]!;
    expect(body.startsWith(`${FUTURE_IDEAS_NOTE}\n\n- Share runs\n- w0 `)).toBe(true);
    // The note (10 words), "- Share runs" (3), then a bullet mark and 55 words of whole sentences.
    expect(countWords(body)).toBe(69);
    expect(body.endsWith("w10 a b c d.")).toBe(true);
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
    const long = Array.from({ length: 20 }, (_, i) => `w${i} a b c d.`).join(" ");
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
    // AI-1304: the list marks go; the items read as one line.
    expect(parseBrief(out).answers.constraints).toBe("Public repo. No secrets.");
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

/** AI-1304: a fuller brief answer is never overwritten by a cut-off copy. */
describe("buildBrief keeps fuller brief answers", () => {
  const USERS =
    "Andy first, then backcountry skiers who read avalanche.org centers every morning. They want one page.";
  const CONSTRAINTS =
    "Email stays on a free tier. Open-Meteo free tier with attribution. Keep the avalanche center's publish and expiry times. NWS needs a User-Agent. Treat the repo as public.";
  const full: BriefAnswers = {
    projectName: "Medi",
    idea: "A morning conditions page.",
    problem: "Forecasts are scattered.",
    users: USERS,
    business: "Personal.",
    vision: "One page.",
    goals: ["Morning page"],
    nonGoals: [],
    stack: "TypeScript.",
    cloud: "GCP.",
    environments: "Prod.",
    constraints: CONSTRAINTS,
    qualityBar: "CI green.",
    design: "Calm.",
    openQuestions: [],
  };
  const fullBrief = () => {
    const r = renderBrief(full);
    if (!r.ok) throw new Error(r.section);
    return r.markdown;
  };
  // Each list item is one sentence; together far over the slot's share of the cap.
  const bullets = (n: number, word: string) =>
    Array.from({ length: n }, (_, i) => `- **${word} ${i}**, one item of several words here.`).join(
      "\n",
    );
  const users = (markdown: string, source?: "first_fill") => ({
    sectionId: "product.users" as const,
    path: "docs/product/users.md",
    markdown,
    ...(source ? { source } : {}),
  });
  const constraints = (markdown: string, source?: "first_fill") => ({
    sectionId: "architecture.constraints" as const,
    path: "docs/architecture/constraints.md",
    markdown,
    ...(source ? { source } : {}),
  });

  it("GivenFullUsersAndConstraintsAndOverCapSections_WhenBuilt_ThenBothAnswersStayAndAreNamed", () => {
    const changes = [
      users(`# Users\n\n${bullets(20, "User")}`),
      constraints(`# Constraints\n\n${bullets(20, "Rule")}`),
    ];
    const out = buildBriefReport(fullBrief(), changes);
    const got = parseBrief(out.text).answers;
    expect(got.users).toBe(USERS);
    expect(got.constraints).toBe(CONSTRAINTS);
    expect(out.kept).toEqual([
      "Users and business (Users)",
      "Architectural expectations (Constraints)",
    ]);
    expect(buildBrief(fullBrief(), changes)).toBe(out.text);
  });

  it("GivenAFirstFillDraftThatFits_WhenTheBriefHasAnAnswer_ThenTheAnswerStays", () => {
    const out = buildBriefReport(fullBrief(), [users("Skiers.", "first_fill")]);
    expect(parseBrief(out.text).answers.users).toBe(USERS);
    expect(out.kept).toEqual(["Users and business (Users)"]);
  });

  it("GivenAnOwnerEditThatFits_WhenTheBriefHasAnAnswer_ThenTheEditReplacesIt", () => {
    const out = buildBriefReport(fullBrief(), [users("Skiers.")]);
    expect(parseBrief(out.text).answers.users).toBe("Skiers.");
    expect(out.kept).toEqual([]);
  });

  it("GivenAnEmptyAnswerAndAnOverCapBulletedSection_WhenBuilt_ThenItIsCutAtAnItemEndWithoutListMarks", () => {
    const empty = fullBrief().replace(`- **Users:** ${USERS}`, "- **Users:** ");
    const out = buildBriefReport(empty, [users(`# Users\n\n${bullets(20, "User")}`)]);
    const got = parseBrief(out.text).answers.users ?? "";
    expect(got.startsWith("**User 0**, one item of several words here. **User 1**,")).toBe(true);
    expect(got.endsWith("several words here.")).toBe(true);
    expect(got).not.toMatch(/(^|\s)- /);
    expect(out.kept).toEqual([]);
  });

  it("GivenAnEmptyAnswerAndAnOverCapParagraph_WhenBuilt_ThenItIsCutAtASentenceEnd", () => {
    const empty = fullBrief().replace(`- **Users:** ${USERS}`, "- **Users:** ");
    const sentence = "Skiers read the forecast at dawn before they leave home.";
    const para = Array.from({ length: 20 }, () => sentence).join("\n");
    const got = parseBrief(buildBrief(empty, [users(para)])).answers.users ?? "";
    expect(got.endsWith("leave home.")).toBe(true);
    expect(countWords(got)).toBeLessThan(countWords(para));
  });

  it("GivenAnAbbreviationBeforeTheCap_WhenCut_ThenTheCutDoesNotStopAtIt", () => {
    expect(
      cutAtSentence("Skiers, e.g. backcountry users who read centers daily, want one page.", 8),
    ).toBe("");
    expect(cutAtSentence("Short one. Users, i.e. skiers, vs. snowshoers etc. read it.", 4)).toBe(
      "Short one.",
    );
    expect(cutAtSentence("Built by J. Smith. It works.", 4)).toBe("Built by J. Smith.");
    expect(cutAtSentence("Say no. Then stop!", 2)).toBe("Say no.");
  });

  it("GivenASentenceEndingInEtcOrACapital_WhenTheNextIsOverTheCap_ThenTheCutKeepsIt", () => {
    expect(
      cutAtSentence("Free tier only, no paid APIs, etc. Keep the repo public and small.", 7),
    ).toBe("Free tier only, no paid APIs, etc.");
    expect(cutAtSentence("We chose Plan B. Then we shipped it to users.", 5)).toBe(
      "We chose Plan B.",
    );
    // A clear sentence end that fits wins over an initial.
    expect(cutAtSentence("Built by J. Smith. It works well today.", 5)).toBe("Built by J. Smith.");
  });

  it("GivenAnEmptyAnswerAndAnOverCapItemWithNoSentenceEnd_WhenBuilt_ThenTheBriefIsLeftAndNamed", () => {
    const empty = fullBrief().replace(`- **Users:** ${USERS}`, "- **Users:** ");
    const item = `- ${Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ")}`;
    const out = buildBriefReport(empty, [users(`# Users\n\n${item}`)]);
    expect(out.text).toBe(empty);
    expect(out.kept).toEqual(["Users and business (Users)"]);
  });

  it("GivenABulletedListThatFits_WhenWrittenToAnAnswerLine_ThenNoListMarksAreLeft", () => {
    const empty = fullBrief().replace(`- **Users:** ${USERS}`, "- **Users:** ");
    const got = parseBrief(buildBrief(empty, [users("- **Andy first**\n- Skiers")])).answers.users;
    expect(got).toBe("**Andy first**; Skiers");
  });
});

describe("withBriefKeptNote", () => {
  const body = "What changed: x\n\n## Summary\n\nS.\n\n## Risks\n\nR.";
  it("GivenKeptSections_WhenNoted_ThenTheSummaryNamesThemOnceAndTheNoteCanBeRemoved", () => {
    const one = withBriefKeptNote(body, ["Idea"]);
    expect(one).toContain("S.\n\nBrief left as it was: Idea.");
    expect(one.indexOf("Brief left as it was")).toBeLessThan(one.indexOf("## Risks"));
    const two = withBriefKeptNote(one, ["Idea", "Open questions"]);
    expect(two.match(/Brief left as it was/g)).toHaveLength(1);
    expect(two).toContain("Brief left as it was: Idea, Open questions.");
    expect(withBriefKeptNote(two, [])).toBe(body);
    expect(withBriefKeptNote(body, [])).toBe(body);
  });
});
