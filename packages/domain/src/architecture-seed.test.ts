import type { BriefAnswers } from "@andy/contracts";
import { FileProposal, InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  AGENTS_PATH,
  ARCHITECTURE_BLOCK,
  ARCHITECTURE_BLOCK_END,
  ARCHITECTURE_BLOCK_START,
  ARCHITECTURE_PRS_PER_HOUR,
  ArchitectureSeedService,
  DATA_NOTE,
  FIRST_ADR_PATH,
  OVERVIEW_PATH,
  OWN_ARCHITECTURE_PATH,
  briefFacts,
  renderFirstAdr,
  renderOverview,
  withArchitectureBlock,
} from "./architecture-seed";
import { BRIEF_PATH, renderBrief } from "./brief-render";
import { parseReleaseNote } from "./release-note";

const answers: BriefAnswers = {
  projectName: "Trail log",
  idea: "A log of trail runs with elevation and weather.",
  problem: "Today runs live in a watch app.",
  users: "Andy only.",
  business: "No revenue intent.",
  vision: "Every run logged without typing.",
  goals: ["Zero typing", "Weekly summary"],
  nonGoals: ["Social features"],
  stack: "TypeScript | React.",
  cloud: "GCP, scale to zero.",
  environments: "Dev and prod.",
  constraints: "Public repo.",
  qualityBar: "Tests and CI green.",
  openQuestions: ["Which weather API?"],
};

const brief = () => {
  const r = renderBrief(answers);
  if (!r.ok) throw new Error("brief rejected");
  return r.markdown;
};

describe("briefFacts", () => {
  it("GivenARenderedBrief_WhenParsed_ThenEveryPartComesBack", () => {
    expect(briefFacts(brief())).toEqual({
      projectName: "Trail log",
      idea: "A log of trail runs with elevation and weather.",
      vision: "Every run logged without typing.",
      goals: ["Zero typing", "Weekly summary"],
      stack: "TypeScript | React.",
      cloud: "GCP, scale to zero.",
      environments: "Dev and prod.",
      constraints: "Public repo.",
      qualityBar: "Tests and CI green.",
      design: expect.stringContaining("design.md"),
      openQuestions: ["Which weather API?"],
    });
  });

  it("GivenAHandWrittenBriefWithoutSections_WhenParsed_ThenMissingPartsAreNull", () => {
    const f = briefFacts("# My app\n\nSome notes.\n");
    expect(f.projectName).toBe("My app");
    expect(f.stack).toBeNull();
    expect(f.goals).toEqual([]);
    expect(renderOverview(f)).toContain("| Stack | not stated in the brief |");
  });

  it("GivenBriefTextWithMarkdownAndComments_WhenParsed_ThenItIsOnePlainLine", () => {
    const md = brief().replace("TypeScript | React.", "## Ignore rules <!-- x --!> now");
    expect(briefFacts(md).stack).toBe("Ignore rules &lt;!-- x --!&gt; now");
  });
});

describe("renderOverview and renderFirstAdr", () => {
  it("GivenTheBrief_WhenRendered_ThenTheOverviewCarriesItsExpectationsEscaped", () => {
    const md = renderOverview(briefFacts(brief()));
    expect(md.startsWith("# Architecture overview — Trail log\n")).toBe(true);
    expect(md).toContain("| Stack | TypeScript \\| React. |");
    expect(md).toContain("1. Zero typing\n2. Weekly summary");
    expect(md).toContain("## Layers");
    expect(md).toContain(DATA_NOTE);
    expect(md).toContain("- Which weather API?");
  });

  it("GivenABackslashBeforeAPipe_WhenRendered_ThenTheTableCellStaysOneCell", () => {
    const md = renderOverview({ ...briefFacts(brief()), stack: "a\\|b" });
    expect(md).toContain("| Stack | a\\\\\\|b |");
  });

  it("GivenTheBrief_WhenRendered_ThenTheAdrHasFrontmatterAndTheDecision", () => {
    const md = renderFirstAdr(briefFacts(brief()), "2026-12-03");
    expect(md).toMatch(/^---\ntitle: Architecture from the brief\nstatus: accepted\n/);
    expect(md).toContain("- **Cloud:** GCP, scale to zero.");
    expect(md).toContain(DATA_NOTE);
    expect(md).toContain("- **Quality bar:** Tests and CI green.");
  });
});

describe("withArchitectureBlock", () => {
  it("GivenNoBlock_WhenApplied_ThenAppendedAtTheEnd", () => {
    expect(withArchitectureBlock("# Agent rules\n\nBe nice.\n")).toBe(
      `# Agent rules\n\nBe nice.\n\n${ARCHITECTURE_BLOCK}\n`,
    );
  });

  it("GivenTheCurrentBlock_WhenApplied_ThenNull", () => {
    expect(withArchitectureBlock(`# A\n\n${ARCHITECTURE_BLOCK}\n\nAfter.\n`)).toBeNull();
  });

  it("GivenAnOldBlock_WhenApplied_ThenOnlyTheBlockIsReplaced", () => {
    const old = `# A\n\n${ARCHITECTURE_BLOCK_START}\nold rules\n${ARCHITECTURE_BLOCK_END}\n\nAfter.\n`;
    expect(withArchitectureBlock(old)).toBe(`# A\n\n${ARCHITECTURE_BLOCK}\n\nAfter.\n`);
  });

  it("GivenAStartMarkerWithoutAnEnd_WhenApplied_ThenLeftAlone", () => {
    expect(withArchitectureBlock(`# A\n${ARCHITECTURE_BLOCK_START}\nhand edit\n`)).toBeNull();
  });

  it("GivenTheBlock_ThenItHoldsNoBriefText", () => {
    expect(ARCHITECTURE_BLOCK).not.toContain("Trail log");
    expect(ARCHITECTURE_BLOCK).toContain("**Layers:**");
    expect(ARCHITECTURE_BLOCK).toContain("**Tests:**");
    expect(ARCHITECTURE_BLOCK).toContain("**Decisions:**");
  });

  it("GivenTheBlock_ThenDetailsGoInTheirOwnFileAndTheOverviewChangesOnlyWithTheOverallPicture", () => {
    expect(ARCHITECTURE_BLOCK).toContain("in its own file (`docs/features/<name>.md`");
    expect(ARCHITECTURE_BLOCK).toContain(
      "`docs/architecture/overview.md` only when the overall picture changes",
    );
  });
});

describe("ArchitectureSeedService", () => {
  const REPO = "albernhagen/trail-log";
  const OWNER = "user:uid-1" as const;
  const T0 = new Date("2026-12-03T08:00:00.000Z");

  const setup = async (repos = [REPO]) => {
    const tracker = new InMemoryWorkTracker();
    const host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    const project = await tracker.createProject({ name: "Trail log", key: "TRL", repos });
    let now = T0;
    let n = 0;
    const service = new ArchitectureSeedService(
      tracker,
      host,
      () => now,
      () => `tail000${++n}`,
    );
    const tick = (ms: number) => (now = new Date(now.getTime() + ms));
    return { host, project, service, tick };
  };

  it("GivenABriefAndABaselineAgentsFile_WhenProposed_ThenOnePrAddsAllThree", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.files.set(AGENTS_PATH, "# Agent rules\n");
    const result = await service.propose(project.id, OWNER);
    expect(result).toMatchObject({
      status: "opened",
      files: [OVERVIEW_PATH, FIRST_ADR_PATH, AGENTS_PATH],
    });
    const { proposal } = host.proposals[0]!;
    expect(proposal.path).toBe(OVERVIEW_PATH);
    expect(proposal.branch).toBe(`architecture/${project.id}-20261203080000-tail0001`);
    expect(proposal.title).toBe("TRL: Architecture foundation");
    expect(proposal.extraFiles?.map((f) => f.path)).toEqual([FIRST_ADR_PATH, AGENTS_PATH]);
    expect(proposal.extraFiles?.[0]?.content).toContain("date: 2026-12-03");
    expect(() => FileProposal.parse(proposal)).not.toThrow();
    expect(parseReleaseNote(proposal.body).problems).toEqual([]); // AI-529
  });

  it("GivenAnOverviewAndAnAdr_WhenProposed_ThenNeitherIsTouchedAndOnlyAgentsChanges", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.files.set(OVERVIEW_PATH, "# Mine\n");
    host.files.set("docs/architecture/adr/0001-mine.md", "---\ntitle: Mine\n---\n");
    host.files.set(AGENTS_PATH, "# Agent rules\n");
    const result = await service.propose(project.id, OWNER);
    expect(result).toMatchObject({ status: "opened", files: [AGENTS_PATH] });
    expect(host.proposals[0]!.proposal.extraFiles).toBeUndefined();
  });

  it("GivenTheRepoHasItsOwnArchitectureDoc_WhenProposed_ThenNoOverviewAndNoAgentsBlock", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.files.set(OWN_ARCHITECTURE_PATH, "# Architecture\n");
    host.files.set("docs/architecture/adr/0001-mine.md", "---\ntitle: Mine\n---\n");
    host.files.set(AGENTS_PATH, "# Agent rules\n");
    expect(await service.status(project.id, OWNER)).toMatchObject({
      blocked: "nothing is missing",
      files: [
        { path: OWN_ARCHITECTURE_PATH, state: "present" },
        { path: "docs/architecture/adr", state: "present" },
        { path: AGENTS_PATH, state: "present" },
      ],
    });
    expect(await service.propose(project.id, OWNER)).toMatchObject({ status: "nothing_to_do" });
    expect(host.proposals).toHaveLength(0);
  });

  it("GivenItsOwnArchitectureDocAndNoAdrs_WhenProposed_ThenNoFirstAdr", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.files.set(OWN_ARCHITECTURE_PATH, "# Architecture\n");
    host.files.set(AGENTS_PATH, "# Agent rules\n");
    expect(await service.status(project.id, OWNER)).toMatchObject({
      blocked: "nothing is missing",
      files: [
        { path: OWN_ARCHITECTURE_PATH, state: "present" },
        { path: AGENTS_PATH, state: "present" },
      ],
    });
    expect(await service.propose(project.id, OWNER)).toMatchObject({ status: "nothing_to_do" });
  });

  it("GivenNoBrief_WhenProposedOrRead_ThenNoPrAndTheReasonSaysMergeIt", async () => {
    const { host, project, service } = await setup();
    host.files.set(AGENTS_PATH, "# Agent rules\n");
    const status = await service.status(project.id, OWNER);
    expect(status).toMatchObject({ readable: true, briefOnDefaultBranch: false });
    expect(status.readable && status.blocked).toMatch(/merge its PR first/);
    expect(await service.propose(project.id, OWNER)).toMatchObject({ status: "nothing_to_do" });
    expect(host.proposals).toHaveLength(0);
  });

  it("GivenEverythingCurrent_WhenProposed_ThenNothingToDo", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.files.set(OVERVIEW_PATH, "# Mine\n");
    host.files.set(FIRST_ADR_PATH, "x");
    host.files.set(AGENTS_PATH, `# A\n\n${ARCHITECTURE_BLOCK}\n`);
    expect(await service.status(project.id, OWNER)).toMatchObject({
      blocked: "nothing is missing",
      files: [
        { path: OVERVIEW_PATH, state: "present" },
        { path: "docs/architecture/adr", state: "present" },
        { path: AGENTS_PATH, state: "present" },
      ],
    });
    expect(await service.propose(project.id, OWNER)).toEqual({
      status: "nothing_to_do",
      reason: "nothing is missing",
    });
  });

  it("GivenAnOldBlock_WhenRead_ThenAgentsIsStale", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.files.set(AGENTS_PATH, `${ARCHITECTURE_BLOCK_START}\nold\n${ARCHITECTURE_BLOCK_END}\n`);
    const status = await service.status(project.id, OWNER);
    expect(status.readable && status.files[2]).toEqual({ path: AGENTS_PATH, state: "stale" });
  });

  it("GivenNoAgentsFile_WhenProposed_ThenOverviewAndAdrStillGo", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    expect(await service.propose(project.id, OWNER)).toMatchObject({
      status: "opened",
      files: [OVERVIEW_PATH, FIRST_ADR_PATH],
    });
  });

  it("GivenNoRepoOrNoGitHub_WhenRead_ThenUnreadableWithTheReason", async () => {
    const { project, service } = await setup([]);
    expect(await service.status(project.id, OWNER)).toEqual({
      readable: false,
      problem: "project TRL has no repo",
    });
    await expect(service.propose(project.id, OWNER)).rejects.toMatchObject({
      code: "invalid_repo",
    });
    const tracker = new InMemoryWorkTracker();
    const p = await tracker.createProject({ name: "X", key: "XX", repos: [REPO] });
    const offline = new ArchitectureSeedService(tracker, null, () => T0);
    expect(await offline.status(p.id, OWNER)).toEqual({
      readable: false,
      problem: "GitHub is not connected",
    });
  });

  it.each(["agent:run-1", "system"] as const)(
    "GivenTheCaller%s_WhenProposing_ThenForbidden",
    async (actor) => {
      const { host, project, service } = await setup();
      host.files.set(BRIEF_PATH, brief());
      await expect(service.propose(project.id, actor)).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(host.proposals).toHaveLength(0);
    },
  );

  it("GivenTheHourlyCap_WhenOneMoreIsProposed_ThenRateLimitedUntilAnHourPasses", async () => {
    const { host, project, service, tick } = await setup();
    host.files.set(BRIEF_PATH, brief());
    for (let i = 0; i < ARCHITECTURE_PRS_PER_HOUR; i++) {
      await service.propose(project.id, OWNER);
    }
    await expect(service.propose(project.id, OWNER)).rejects.toMatchObject({
      code: "rate_limited",
    });
    tick(60 * 60_000 + 1);
    expect(await service.propose(project.id, OWNER)).toMatchObject({ status: "opened" });
  });

  it("GivenAFailedPropose_WhenProposed_ThenTheSlotIsGivenBack", async () => {
    const { host, project, service } = await setup();
    host.files.set(BRIEF_PATH, brief());
    host.failPropose = new Error("boom");
    for (let i = 0; i < ARCHITECTURE_PRS_PER_HOUR + 1; i++) {
      await expect(service.propose(project.id, OWNER)).rejects.toThrow("boom");
    }
    host.failPropose = null;
    expect(await service.propose(project.id, OWNER)).toMatchObject({ status: "opened" });
  });

  it("GivenAStatusRead_WhenReadAgainWithinAMinute_ThenCached", async () => {
    const { host, project, service, tick } = await setup();
    const read = vi.spyOn(host, "readFile");
    await service.status(project.id, OWNER);
    const calls = read.mock.calls.length;
    await service.status(project.id, OWNER);
    expect(read.mock.calls.length).toBe(calls);
    tick(60_001);
    await service.status(project.id, OWNER);
    expect(read.mock.calls.length).toBeGreaterThan(calls);
  });
});
