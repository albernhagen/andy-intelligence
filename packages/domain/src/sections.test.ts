import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  SectionMapFile,
  SectionPath,
  type SectionId,
} from "@andy/contracts";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  SECTIONS,
  SECTION_MAP_PATH,
  SECTION_MAX_CHARS,
  SECTIONS_CACHE_MS,
  SECTION_DOCS_CACHE_MS,
  SectionService,
  headingSlug,
  pathParts,
  resolveLayout,
  sectionsOf,
  sliceHeading,
  staleSections,
} from "./sections";
import { KEPT_PATHS } from "./merge-paths";
import { globToRegExp } from "./gate-glob";

describe("SECTIONS default layout", () => {
  it("GivenTheDefaultLayout_WhenChecked_ThenEveryPathIsValidAndNoneIsAnOwnerMergePath", () => {
    const kept = KEPT_PATHS.map((g) => globToRegExp(g));
    for (const spec of Object.values(SECTIONS)) {
      expect(SectionPath.safeParse(spec.defaultPath).success).toBe(true);
      const file = pathParts(spec.defaultPath).file;
      expect(kept.some((re) => re.test(file) || re.test(`${file}/x.md`))).toBe(false);
    }
  });

  it("GivenEachPage_WhenListed_ThenItsSectionsComeInOrder", () => {
    expect(sectionsOf("product")[0]).toBe("product.overview");
    expect(sectionsOf("architecture")).toContain("architecture.decisions");
    expect(sectionsOf("product").length + sectionsOf("architecture").length).toBe(
      Object.keys(SECTIONS).length,
    );
  });
});

describe("SectionPath", () => {
  it.each([
    "/etc/passwd",
    "docs/../secrets.md",
    "../x.md",
    "docs/a.md#Bad Slug",
    "docs/a b.md",
    "infra/prod.tfvars",
    ".github/workflows/x.yml",
    "docs/config.json",
    "README.md",
  ])("GivenAnUnsafePath_%s_WhenParsed_ThenRefused", (path) =>
    expect(SectionPath.safeParse(path).success).toBe(false),
  );

  it.each(["docs/product/users.md", "docs/product/brief.md#vision", "docs/features/"])(
    "GivenARepoPath_%s_WhenParsed_ThenAccepted",
    (path) => expect(SectionPath.safeParse(path).success).toBe(true),
  );
});

describe("resolveLayout", () => {
  it("GivenNoMapFile_WhenResolved_ThenTheDefaultLayout", () => {
    const l = resolveLayout(null);
    expect(l.layout).toBe("default");
    expect(l.paths["product.users"]).toBe("docs/product/users.md");
    expect(l.mapProblem).toBeNull();
  });

  it("GivenAMapFile_WhenResolved_ThenMappedSectionsMoveAndTheRestKeepTheirDefault", () => {
    const l = resolveLayout(
      JSON.stringify({ sections: { "product.users": "docs/brief.md#users" } }),
    );
    expect(l.layout).toBe("repo");
    expect(l.paths["product.users"]).toBe("docs/brief.md#users");
    expect(l.paths["product.goals"]).toBe("docs/product/goals.md");
  });

  it("GivenAnInvalidMapFile_WhenResolved_ThenItIsIgnoredWholeWithTheReason", () => {
    const bad = JSON.stringify({
      sections: { "product.users": "docs/a.md", "product.goals": "src/x.ts" },
    });
    const l = resolveLayout(bad);
    expect(l.layout).toBe("default");
    expect(l.paths["product.users"]).toBe("docs/product/users.md");
    expect(l.mapProblem).toContain("product.goals");
    expect(resolveLayout("{nope").mapProblem).toContain("isn't valid JSON");
    expect(
      resolveLayout(JSON.stringify({ sections: { "x.y": "a.md" } })).mapProblem,
    ).not.toBeNull();
  });

  it("GivenThisRepositorysMapFile_WhenResolved_ThenItIsValidAndEverySectionIsThere", () => {
    const root = new URL("../../../", import.meta.url);
    const text = readFileSync(new URL("docs/sections.json", root), "utf8");
    expect(SectionMapFile.safeParse(JSON.parse(text)).success).toBe(true);
    const layout = resolveLayout(text);
    expect(layout.mapProblem).toBeNull();
    for (const path of Object.values(layout.paths)) {
      const p = pathParts(path);
      if (p.kind === "folder") {
        expect(existsSync(new URL(p.file, root)), path).toBe(true);
        continue;
      }
      const md = readFileSync(new URL(p.file, root), "utf8");
      if (p.anchor) expect(sliceHeading(md, p.anchor), path).not.toBeNull();
    }
  });
});

describe("headingSlug and sliceHeading", () => {
  it("GivenHeadings_WhenSlugged_ThenTheyMatchGitHubAnchors", () => {
    expect(headingSlug("3. System overview (v1.x)")).toBe("3-system-overview-v1x");
    expect(headingSlug("Goals and non-goals")).toBe("goals-and-non-goals");
    expect(headingSlug("Users and business")).toBe("users-and-business");
  });

  const md = [
    "# Title",
    "intro",
    "## Vision",
    "See far.",
    "### Detail",
    "deep",
    "```",
    "## Not a heading",
    "```",
    "## Goals",
    "Ship.",
  ].join("\n");

  it("GivenAHeading_WhenSliced_ThenItsTextUpToTheNextSameLevelHeading", () => {
    expect(sliceHeading(md, "vision")).toBe(
      "See far.\n### Detail\ndeep\n```\n## Not a heading\n```",
    );
    expect(sliceHeading(md, "goals")).toBe("Ship.");
  });

  it("GivenARepeatedHeading_WhenSlicedByItsSuffixedAnchor_ThenTheSecondOne", () => {
    const twice = "## Goals\nfirst\n## Goals\nsecond\n";
    expect(sliceHeading(twice, "goals")).toBe("first");
    expect(sliceHeading(twice, "goals-1")).toBe("second");
  });

  it("GivenNoSuchHeading_WhenSliced_ThenNull", () => {
    expect(sliceHeading(md, "not-a-heading")).toBeNull();
    expect(sliceHeading(md, "missing")).toBeNull();
  });
});

describe("SectionService.read", () => {
  const REPO = "albernhagen/trail-log";
  const T0 = new Date("2026-12-10T08:00:00.000Z");

  const setup = async (repos = [REPO]) => {
    const tracker = new InMemoryWorkTracker();
    const host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    const project = await tracker.createProject({ name: "Trail log", key: "TRL", repos });
    let now = T0;
    const service = new SectionService(tracker, host, () => now);
    return {
      tracker,
      host,
      project,
      service,
      tick: (ms: number) => (now = new Date(now.getTime() + ms)),
    };
  };

  it("GivenNoMapAndSomeFiles_WhenProductIsRead_ThenEverySectionWithItsPathAndMissingOnesEmpty", async () => {
    const t = await setup();
    t.host.files.set("docs/product/users.md", "Andy only.");
    const view = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    expect(view.layout).toBe("default");
    expect(view.sections.map((s) => s.id)).toEqual(sectionsOf("product"));
    const users = view.sections.find((s) => s.id === "product.users");
    expect(users).toMatchObject({ state: "present", markdown: "Andy only.", kind: "file" });
    const goals = view.sections.find((s) => s.id === "product.goals");
    expect(goals).toMatchObject({
      state: "missing",
      markdown: null,
      path: "docs/product/goals.md",
      lastConfirmed: null,
    });
  });

  it("GivenAMapToHeadingsAndAFolder_WhenArchitectureIsRead_ThenEachFileIsReadOnce", async () => {
    const t = await setup();
    t.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({
        sections: {
          "architecture.overview": "docs/ARCH.md#overview",
          "architecture.data": "docs/ARCH.md#data",
          "architecture.components": "docs/ARCH.md#nope",
        },
      }),
    );
    t.host.files.set("docs/ARCH.md", "# A\n## Overview\nBig picture.\n## Data\nOne store.\n");
    t.host.files.set("docs/architecture/adr/0001-first.md", "x");
    t.host.files.set("docs/architecture/adr/0002-second.md", "y");
    const read = vi.spyOn(t.host, "readFile");
    const view = await t.service.read(t.project.id, "architecture", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    expect(view.layout).toBe("repo");
    const by = Object.fromEntries(view.sections.map((s) => [s.id, s]));
    expect(by["architecture.overview"]).toMatchObject({
      kind: "heading",
      markdown: "Big picture.",
    });
    expect(by["architecture.data"]?.markdown).toBe("One store.");
    expect(by["architecture.components"]).toMatchObject({ state: "missing", kind: "heading" });
    expect(by["architecture.decisions"]?.entries).toEqual([
      { name: "0001-first.md", path: "docs/architecture/adr/0001-first.md" },
      { name: "0002-second.md", path: "docs/architecture/adr/0002-second.md" },
    ]);
    expect(read.mock.calls.filter((c) => c[1] === "docs/ARCH.md")).toHaveLength(1);
  });

  it("GivenALongFile_WhenRead_ThenItIsCutAndMarked", async () => {
    const t = await setup();
    t.host.files.set("docs/product/overview.md", "x".repeat(SECTION_MAX_CHARS + 5));
    const view = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    const s = view.sections[0];
    expect(s?.truncated).toBe(true);
    expect(s?.markdown).toHaveLength(SECTION_MAX_CHARS);
  });

  it("GivenAConfirmedSection_WhenRead_ThenItCarriesItsLastConfirmed", async () => {
    const t = await setup();
    const confirmed = { at: T0.toISOString(), by: { kind: "owner" as const } };
    await t.tracker.updateProject(t.project.id, {
      sectionConfirmations: { "product.users": confirmed },
    });
    const view = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    expect(view.sections.find((s) => s.id === "product.users")?.lastConfirmed).toEqual(confirmed);
  });

  it("GivenAnOverCapSectionPending_WhenRead_ThenAnEditorSeesTheTrimmedBriefSectionAndOthersNone", async () => {
    const t = await setup();
    const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    await t.tracker.updateProject(t.project.id, {
      pendingSectionChanges: [
        {
          sectionId: "product.goals",
          path: "docs/product/goals.md",
          markdown: long,
          source: "owner",
          at: T0.toISOString(),
        },
      ],
    });
    const editor = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!editor.readable) throw new Error(editor.problem);
    expect(editor.briefTrimmed).toEqual(["Goals and non-goals"]);
    const other = await t.service.read(t.project.id, "product", "agent:run-1");
    if (!other.readable) throw new Error(other.problem);
    expect(other.briefTrimmed ?? []).toEqual([]);
  });

  it("GivenACachedRead_WhenASectionIsConfirmed_ThenTheNextReadShowsItAtOnce", async () => {
    const t = await setup();
    await t.service.read(t.project.id, "product", "user:andy-uid");
    const confirmed = { at: T0.toISOString(), by: { kind: "owner" as const } };
    await t.tracker.updateProject(t.project.id, {
      sectionConfirmations: { "product.goals": confirmed },
    });
    const view = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    expect(view.sections.find((s) => s.id === "product.goals")?.lastConfirmed).toEqual(confirmed);
  });

  it("GivenAFailedRead_WhenReadAgainWithinTheCacheWindow_ThenItIsTriedAgain", async () => {
    const t = await setup();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const read = vi.spyOn(t.host, "readFile").mockRejectedValueOnce(new Error("rate limited"));
    expect(await t.service.read(t.project.id, "product", "user:andy-uid")).toMatchObject({
      readable: false,
    });
    read.mockRestore();
    expect(await t.service.read(t.project.id, "product", "user:andy-uid")).toMatchObject({
      readable: true,
    });
  });

  it("GivenARecentRead_WhenReadAgain_ThenTheCodeHostIsNotCalledUntilTheCacheExpires", async () => {
    const t = await setup();
    const read = vi.spyOn(t.host, "readFile");
    await t.service.read(t.project.id, "product", "user:andy-uid");
    const calls = read.mock.calls.length;
    await t.service.read(t.project.id, "product", "user:andy-uid");
    expect(read.mock.calls.length).toBe(calls);
    t.tick(SECTIONS_CACHE_MS);
    await t.service.read(t.project.id, "product", "user:andy-uid");
    expect(read.mock.calls.length).toBe(calls * 2);
  });

  it("GivenNoRepoOrNoCodeHostOrAFailingHost_WhenRead_ThenUnreadableWithTheReason", async () => {
    const t = await setup([]);
    expect(await t.service.read(t.project.id, "product", "user:andy-uid")).toEqual({
      readable: false,
      problem: "project TRL has no repo",
    });
    const none = new SectionService(t.tracker, null, () => T0);
    expect(await none.read(t.project.id, "product", "user:andy-uid")).toMatchObject({
      readable: false,
    });
    const u = await setup();
    vi.spyOn(u.host, "readFile").mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await u.service.read(u.project.id, "product", "user:andy-uid")).toMatchObject({
      readable: false,
      problem: expect.stringContaining("boom"),
    });
  });

  it("GivenFeaturesAndGlossaryFolders_WhenProductIsRead_ThenRowsAndTermsAndTheDocsAreCachedLonger", async () => {
    const t = await setup();
    t.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({
        sections: { "product.features": "docs/features/", "product.glossary": "docs/glossary/" },
      }),
    );
    t.host.files.set("docs/features/board.md", "# Board\n\nLanes.\n\n**How to use:** open it.");
    t.host.files.set("docs/glossary/README.md", "# Glossary\n\nLint notes.");
    t.host.files.set("docs/glossary/work/README.md", "---\norder: 1\n---\n# Work");
    t.host.files.set("docs/glossary/work/ticket.md", "---\nterm: Ticket\n---\nOne unit of work.");
    const read = vi.spyOn(t.host, "readFile");
    const view = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    const by = Object.fromEntries(view.sections.map((s) => [s.id, s]));
    expect(by["product.features"]).toMatchObject({
      state: "present",
      skipped: [],
      truncated: false,
      features: [{ title: "Board", howItWorks: "Lanes.", howToUse: "open it.", wellFormed: true }],
    });
    expect(by["product.glossary"]).toMatchObject({
      skipped: [],
      glossary: [{ title: "Work", terms: [{ term: "Ticket", meaning: "One unit of work." }] }],
    });
    expect(read.mock.calls.some((c) => c[1] === "docs/glossary/README.md")).toBe(false);
    const docReads = () => read.mock.calls.filter((c) => c[1] === "docs/features/board.md").length;
    t.tick(SECTIONS_CACHE_MS);
    await t.service.read(t.project.id, "product", "user:andy-uid");
    expect(docReads()).toBe(1);
    t.tick(SECTION_DOCS_CACHE_MS);
    await t.service.read(t.project.id, "product", "user:andy-uid");
    expect(docReads()).toBe(2);
  });

  it("GivenTheRepoTreeCantBeRead_WhenProductIsRead_ThenTheGlossaryNamesTheFolderSkippedAndThePageShows", async () => {
    const t = await setup();
    t.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({ sections: { "product.glossary": "docs/glossary/" } }),
    );
    t.host.files.set("docs/glossary/README.md", "# Glossary");
    vi.spyOn(t.host, "listTree").mockRejectedValue(new Error("boom"));
    const view = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!view.readable) throw new Error(view.problem);
    expect(view.sections.find((s) => s.id === "product.glossary")).toMatchObject({
      glossary: [],
      skipped: ["docs/glossary/"],
    });
  });

  it("GivenAMalformedGlossaryFile_WhenReadTwiceWithinTheDocsCache_ThenTheDocsAreNotReadAgain", async () => {
    const t = await setup();
    t.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({ sections: { "product.glossary": "docs/glossary/" } }),
    );
    t.host.files.set("docs/glossary/README.md", "# Glossary");
    t.host.files.set("docs/glossary/work/README.md", "# Work");
    t.host.files.set("docs/glossary/work/ticket.md", "---\nterm: Ticket\n---\nOne unit.");
    t.host.files.set("docs/glossary/work/broken.md", "No term line.");
    t.host.files.set("docs/glossary/other/lonely.md", "---\nterm: Lonely\n---\nNo group.");
    const read = vi.spyOn(t.host, "readFile");
    const first = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!first.readable) throw new Error(first.problem);
    expect(first.sections.find((s) => s.id === "product.glossary")?.skipped).toEqual([
      "docs/glossary/other/README.md",
      "docs/glossary/other/lonely.md",
      "docs/glossary/work/broken.md",
    ]);
    const docReads = () => read.mock.calls.filter((c) => c[1].startsWith("docs/glossary/")).length;
    const calls = docReads();
    t.tick(SECTIONS_CACHE_MS);
    await t.service.read(t.project.id, "product", "user:andy-uid");
    expect(docReads()).toBe(calls);
  });

  it("GivenAFailedFeatureDocRead_WhenReadAgain_ThenTheDocsAreReadAgain", async () => {
    const t = await setup();
    t.host.files.set(
      SECTION_MAP_PATH,
      JSON.stringify({ sections: { "product.features": "docs/features/" } }),
    );
    t.host.files.set("docs/features/board.md", "# Board\n\nLanes.\n\n**How to use:** open it.");
    const real = t.host.readFile.bind(t.host);
    const read = vi
      .spyOn(t.host, "readFile")
      .mockImplementation((repo: string, path: string) =>
        path === "docs/features/board.md"
          ? Promise.reject(new Error("rate limited"))
          : real(repo, path),
      );
    const first = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!first.readable) throw new Error(first.problem);
    expect(first.sections.find((s) => s.id === "product.features")?.skipped).toEqual([
      "docs/features/board.md",
    ]);
    read.mockRestore();
    t.tick(SECTIONS_CACHE_MS);
    const second = await t.service.read(t.project.id, "product", "user:andy-uid");
    if (!second.readable) throw new Error(second.problem);
    expect(second.sections.find((s) => s.id === "product.features")).toMatchObject({
      skipped: [],
      features: [{ title: "Board" }],
    });
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    const t = await setup();
    await expect(t.service.read("nope", "product", "user:andy-uid")).rejects.toThrow("not found");
  });
});

describe("staleSections (AI-778)", () => {
  const now = new Date("2026-12-14T00:00:00.000Z");
  const view = (id: SectionId, at: string | null, over = {}) => ({
    id,
    state: "present" as const,
    kind: "file" as const,
    lastConfirmed: at ? { at, by: { kind: "owner" as const } } : null,
    ...over,
  });
  it("GivenMixedSections_WhenListed_ThenOnlyUnconfirmedOrOlderThan30DaysOldestFirst", () => {
    const out = staleSections(
      [
        view("product.users", "2026-12-10T00:00:00.000Z"),
        view("product.goals", "2026-11-01T00:00:00.000Z"),
        view("product.glossary", null),
        view("product.features", null, { state: "missing" }),
        view("architecture.decisions", null, { kind: "folder" }),
      ],
      now,
    );
    expect(out).toEqual([
      { id: "product.glossary", confirmedAt: null },
      { id: "product.goals", confirmedAt: "2026-11-01T00:00:00.000Z" },
    ]);
  });
});
