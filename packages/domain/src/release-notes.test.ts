import {
  InMemoryCodeHost,
  InMemoryReleaseNoteStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type CodeHostEvent,
  type Project,
  type PullRequest,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ReleaseNoteRecorder,
  WhatsNewReader,
  buildReleaseNote,
  gateMergeMode,
  isDrift,
  mergedByText,
  milestoneStatus,
  packageCodeLines,
  packageOf,
  releaseNoteLinks,
  renderWhatChangedLines,
  renderWhatsNewText,
  repoUrlOf,
  sectionForLink,
  whatChangedOf,
  whatsNewWindow,
} from "./release-notes";

const REPO = "albernhagen/andy-intelligence";
const REPO_URL = `https://github.com/${REPO}`;
const NOW = new Date("2026-11-20T12:00:00.000Z");
const BLOCK = "https://x/p/ai/t/AI-1\n\nWhat changed: Andy sees a page.\nHow it works: A route.";

const pr = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  number: 70,
  state: "merged",
  draft: false,
  title: "AI-1: something",
  bodyFirstLine: "",
  fromFork: false,
  intoDefaultBranch: true,
  headRef: "AI-1/something",
  headSha: "abc",
  baseRef: "main",
  url: `${REPO_URL}/pull/70`,
  ...overrides,
});

const merged = (overrides: Partial<PullRequest> = {}, action = "closed"): CodeHostEvent => ({
  kind: "pull_request",
  deliveryId: "d-1",
  projectId: "ai",
  repo: REPO,
  action,
  receivedAt: NOW.toISOString(),
  pullRequest: pr(overrides),
});

describe("releaseNoteLinks", () => {
  it("GivenDocsAndCode_WhenLinked_ThenFeatureAdrRunbookInOrderAndIndexesSkipped", () => {
    const links = releaseNoteLinks(
      [
        { path: "docs/runbooks/whats-new.md" },
        { path: "apps/api/src/app.ts" },
        { path: "docs/architecture/adr/0121-release-notes.md" },
        { path: "docs/features/whats-new.md" },
        { path: "docs/features/README.md" },
        { path: "docs/architecture/adr/README.md" },
      ],
      REPO_URL,
    );
    expect(links.map((l) => l.kind)).toEqual(["feature", "adr", "runbook"]);
    expect(links[0]?.url).toBe(`${REPO_URL}/blob/HEAD/docs/features/whats-new.md`);
  });

  it("GivenManyDocs_WhenLinked_ThenCappedAtTen", () => {
    const files = Array.from({ length: 15 }, (_, i) => ({ path: `docs/runbooks/r${i}.md` }));
    expect(releaseNoteLinks(files, REPO_URL)).toHaveLength(10);
  });

  it("GivenAUrlThatIsNotAPr_WhenRepoRead_ThenNull", () => {
    expect(repoUrlOf(`${REPO_URL}/pull/7`)).toBe(REPO_URL);
    expect(repoUrlOf("https://example.com/x")).toBeNull();
  });
});

describe("buildReleaseNote", () => {
  const input = (body: string) => ({
    projectId: "ai",
    pr: { number: 70, url: `${REPO_URL}/pull/70`, title: "AI-1: something" },
    details: { body, mergedBy: "albernhagen", mergedAt: "2026-11-20T10:00:00.000Z" },
    ticket: { key: "AI-1", title: "Something", risk: "low" as const },
    files: [],
    recordedAt: NOW.toISOString(),
  });

  it("GivenABlock_WhenBuilt_ThenANoteWithItsFields", () => {
    expect(buildReleaseNote(input(BLOCK))).toMatchObject({
      id: "pr-70",
      source: "note",
      whatChanged: "Andy sees a page.",
      howItWorks: "A route.",
      needsYou: null,
      ticketKey: "AI-1",
      risk: "low",
      mergedBy: "albernhagen",
      mergedAt: "2026-11-20T10:00:00.000Z",
    });
  });

  it("GivenACatchUpLineAfterTheNote_WhenBuilt_ThenHowItWorksOmitsIt", () => {
    const body = "What changed: Andy sees a page.\nHow it works: A route.\nCatch-up: none";
    expect(buildReleaseNote(input(body)).howItWorks).toBe("A route.");
  });

  it("GivenNoBlock_WhenBuilt_ThenNoNoteWithTheTitleKept", () => {
    expect(buildReleaseNote(input("## Summary\nStuff."))).toMatchObject({
      source: "no_note",
      whatChanged: null,
      prTitle: "AI-1: something",
    });
  });

  it("GivenNoBlockAndABackfillSentence_WhenBuilt_ThenBackfilled", () => {
    const note = buildReleaseNote({
      ...input("Stuff."),
      fallback: { source: "backfill", whatChanged: "Stuff." },
    });
    expect(note).toMatchObject({ source: "backfill", whatChanged: "Stuff.", howItWorks: null });
  });
});

describe("ReleaseNoteRecorder", () => {
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  let notes: InMemoryReleaseNoteStore;
  let project: Project;
  let recorder: ReleaseNoteRecorder;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: REPO_URL },
    ]);
    notes = new InMemoryReleaseNoteStore();
    project = await tracker.createProject({ name: "AI", key: "AI" });
    await tracker.createTicket(project.id, { type: "feature", title: "Something" }, "system");
    recorder = new ReleaseNoteRecorder(host, tracker, notes, () => NOW);
    host.pullRequests.set(70, {
      pullRequest: pr(),
      files: { items: [{ path: "docs/features/x.md", previousPath: null }], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
      details: { body: BLOCK, mergedBy: "albernhagen", mergedAt: "2026-11-20T10:00:00.000Z" },
    });
  });

  it("GivenAMergeIntoTheDefaultBranch_WhenRecorded_ThenTheNoteIsStoredWithTicketAndLinks", async () => {
    expect(await recorder.record(merged(), project)).toEqual({
      result: "recorded",
      source: "note",
      ticket: "AI-1",
    });
    const note = await notes.get(project.id, "pr-70");
    expect(note).toMatchObject({ ticketTitle: "Something", whatChanged: "Andy sees a page." });
    expect(note?.links.map((l) => l.path)).toEqual(["docs/features/x.md"]);
  });

  it("GivenAPrThatIsNotAMergeIntoTheDefaultBranch_WhenRecorded_ThenNothingStored", async () => {
    expect(await recorder.record(merged({ state: "open" }, "opened"), project)).toMatchObject({
      result: "ignored",
      reason: "not_merged",
    });
    expect(await recorder.record(merged({ intoDefaultBranch: false }), project)).toMatchObject({
      reason: "not_merged",
    });
    expect(await recorder.record(merged({ fromFork: true }), project)).toMatchObject({
      reason: "fork",
    });
    expect(await notes.listForProject(project.id)).toEqual([]);
  });

  it("GivenAPrWithNoTicketKey_WhenRecorded_ThenStoredWithoutTicket", async () => {
    await recorder.record(merged({ headRef: "chore/x" }), project);
    expect(await notes.get(project.id, "pr-70")).toMatchObject({ ticketKey: null, risk: null });
  });

  it("GivenTheHostReadsFail_WhenRecorded_ThenListedByTitleAsNoNoteWithTheError", async () => {
    vi.spyOn(host, "getPullRequestDetails").mockRejectedValue(new Error("502 Bad Gateway"));
    expect(await recorder.record(merged(), project)).toEqual({
      result: "recorded",
      source: "no_note",
      ticket: "AI-1",
      readError: "502 Bad Gateway",
    });
    expect(await notes.get(project.id, "pr-70")).toMatchObject({ source: "no_note", links: [] });
  });

  it("GivenChangedFilesWithLineCounts_WhenRecorded_ThenTheNoteHasCodeLinesPerPackage", async () => {
    host.pullRequests.get(70)!.files = {
      items: [
        { path: "packages/domain/src/a.ts", previousPath: null, additions: 5, deletions: 20 },
        { path: "packages/domain/src/a.test.ts", previousPath: null, additions: 90, deletions: 0 },
      ],
      complete: true,
    };
    await recorder.record(merged(), project);
    expect((await notes.get(project.id, "pr-70"))?.codeLines).toEqual([
      { package: "packages/domain", added: 5, removed: 20 },
    ]);
  });

  it("GivenTheHostReadsFail_WhenRecorded_ThenCodeLinesAreUnknownNotEmpty", async () => {
    vi.spyOn(host, "listChangedFiles").mockRejectedValue(new Error("502 Bad Gateway"));
    await recorder.record(merged(), project);
    expect((await notes.get(project.id, "pr-70"))?.codeLines).toBeNull();
  });

  it("GivenTheGateMergedThePr_WhenRecorded_ThenTheNoteNamesTheMode", async () => {
    const runs = new InMemoryRunStore(() => NOW);
    const ticket = (await tracker.getTicketByKey(project.id, "AI-1"))!;
    const run = await runs.create({
      projectId: project.id,
      ticketId: ticket.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    await runs.update(
      run.id,
      {
        links: { pullRequest: `${REPO_URL}/pull/70` },
        mergeMode: "all-clean",
        mergeVerdict: "merge",
        mergeAttemptedSha: "abc",
      },
      ["queued"],
    );
    recorder = new ReleaseNoteRecorder(host, tracker, notes, () => NOW, runs);

    await recorder.record(merged(), project);

    expect(await notes.get(project.id, "pr-70")).toMatchObject({ mergedByMode: "all-clean" });
  });

  it("GivenAPersonMergedThePr_WhenRecorded_ThenTheNoteHasNoMode", async () => {
    recorder = new ReleaseNoteRecorder(host, tracker, notes, () => NOW, new InMemoryRunStore());
    await recorder.record(merged(), project);
    expect(await notes.get(project.id, "pr-70")).toMatchObject({
      mergedBy: "albernhagen",
      mergedByMode: null,
    });
  });

  it("GivenThePrIsUnknownToTheHost_WhenRecorded_ThenListedByTitleAsNoNote", async () => {
    host.pullRequests.clear();
    expect(await recorder.record(merged(), project)).toMatchObject({ source: "no_note" });
    expect(await notes.get(project.id, "pr-70")).toMatchObject({
      prTitle: "AI-1: something",
      mergedAt: NOW.toISOString(),
      whatChanged: null,
    });
  });
});

describe("gateMergeMode", () => {
  const pr70 = { url: `${REPO_URL}/pull/70`, headSha: "abc" };
  const run = (over: object) =>
    ({
      links: { pullRequest: pr70.url },
      mergeVerdict: "merge",
      mergeAttemptedSha: "abc",
      mergeError: null,
      mergeMode: "low-risk",
      ...over,
    }) as never;

  it("GivenTheGatesMergeOfTheMergedHead_WhenRead_ThenItsMode", () => {
    expect(gateMergeMode([run({})], pr70)).toBe("low-risk");
  });

  it("GivenAnotherHeadAFailedCallOrAWait_WhenRead_ThenAPersonMergedIt", () => {
    expect(gateMergeMode([run({ mergeAttemptedSha: "old" })], pr70)).toBeNull();
    expect(gateMergeMode([run({ mergeError: "405" })], pr70)).toBeNull();
    expect(gateMergeMode([run({ mergeVerdict: "wait" })], pr70)).toBeNull();
    expect(gateMergeMode([run({ links: {} })], pr70)).toBeNull();
  });

  it("GivenANote_WhenTextIsMade_ThenItSaysTheModeOrThePerson", () => {
    expect(mergedByText({ mergedBy: "bot", mergedByMode: "all-clean" })).toBe(
      "merged by the mode (all-clean)",
    );
    expect(mergedByText({ mergedBy: "albernhagen", mergedByMode: null })).toBe(
      "merged by albernhagen",
    );
    expect(mergedByText({ mergedBy: null, mergedByMode: null })).toBe("merged by unknown");
  });
});

describe("whatsNewWindow", () => {
  it("GivenNothing_WhenComputed_ThenTheLast14Days", () => {
    const w = whatsNewWindow(NOW);
    expect(w.to).toEqual(NOW);
    expect(w.from.toISOString()).toBe("2026-11-06T12:00:00.000Z");
  });

  it("GivenASinceBeyond90DaysAndAFutureUntil_WhenComputed_ThenClamped", () => {
    const w = whatsNewWindow(NOW, "2020-01-01T00:00:00Z", "2030-01-01T00:00:00Z");
    expect(w.to).toEqual(NOW);
    expect(w.from.toISOString()).toBe("2026-08-22T12:00:00.000Z");
  });
});

describe("milestoneStatus and WhatsNewReader", () => {
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let base: Ticket;

  const ticket = (n: number, overrides: Partial<Ticket>): Ticket => ({
    ...base,
    id: `t-${n}`,
    key: `AI-${n}`,
    title: `T${n}`,
    rank: String(n).padStart(4, "0"),
    ...overrides,
  });

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    project = await tracker.createProject({ name: "AI", key: "AI" });
    base = await tracker.createTicket(project.id, { type: "feature", title: "x" }, "system");
  });

  const tickets = () => [
    ticket(2, { type: "epic", parentId: null, title: "M2" }),
    ticket(1, { type: "epic", parentId: null, title: "M1" }),
    ticket(10, { parentId: "t-1", stage: "done" }),
    ticket(11, { parentId: "t-1", stage: "done", archived: true }),
    ticket(20, { parentId: "t-2", stage: "ready_for_review" }),
    ticket(21, { parentId: "t-2", stage: "in_progress", needsAttention: true }),
    ticket(22, { parentId: "t-2", stage: "backlog" }),
    ticket(23, { parentId: "t-2", stage: "cancelled" }),
    ticket(3, { type: "epic", parentId: "t-2", title: "Sub" }),
    ticket(30, { parentId: "t-3", stage: "ready" }),
    ticket(40, { parentId: null, stage: "done" }),
  ];

  it("GivenEpicsAndStories_WhenCounted_ThenPerTopLevelEpicInRankOrder", () => {
    expect(milestoneStatus(tickets())).toEqual([
      { key: "AI-1", title: "M1", done: 2, inReview: 0, inProgress: 0, notStarted: 0, needsYou: 0 },
      { key: "AI-2", title: "M2", done: 0, inReview: 1, inProgress: 1, notStarted: 2, needsYou: 1 },
    ]);
  });

  it("GivenNotesInTheWindow_WhenRead_ThenStatusNeedsYouAndNotesWithEpics", async () => {
    vi.spyOn(tracker, "listTickets").mockResolvedValue(tickets());
    const notes = new InMemoryReleaseNoteStore();
    const note = (n: number, ticketKey: string | null, mergedAt: string) =>
      buildReleaseNote({
        projectId: project.id,
        pr: { number: n, url: `${REPO_URL}/pull/${n}`, title: `PR ${n}` },
        details: { body: n === 2 ? "" : BLOCK, mergedBy: null, mergedAt },
        ticket: ticketKey ? { key: ticketKey, title: "x", risk: null } : null,
        files: [],
        recordedAt: mergedAt,
      });
    await notes.put(note(1, "AI-30", "2026-11-19T10:00:00.000Z"));
    await notes.put(note(2, null, "2026-11-20T10:00:00.000Z"));
    await notes.put(note(3, "AI-10", "2026-10-01T10:00:00.000Z"));
    const reader = new WhatsNewReader(tracker, notes);
    const w = await reader.read(project.id, whatsNewWindow(NOW));
    expect(w.notes.map((n) => [n.prNumber, n.epicKey])).toEqual([
      [2, null],
      [1, "AI-2"],
    ]);
    expect(w.needsYou).toEqual({ count: 1, tickets: [{ key: "AI-21", title: "T21" }] });
    expect(w.truncated).toBe(false);
    const filtered = await reader.read(project.id, whatsNewWindow(NOW), "AI-2");
    expect(filtered.notes.map((n) => n.prNumber)).toEqual([1]);
    const text = renderWhatsNewText(w);
    expect(text).toContain(
      "- AI-2: M2 · 0 done, 1 in review, 1 in progress, 2 not started · 1 need you",
    );
    expect(text).toContain("- Done: AI-1: M1");
    expect(text).toContain("PR 2 (no note) · no ticket · PR #2 · merged by unknown");
    // AI-218: the project's saved mode leads the read and the text.
    await tracker.updateProject(project.id, { mergeMode: "low-risk" });
    const withMode = await reader.read(project.id, whatsNewWindow(NOW));
    expect(withMode.mergeMode).toBe("low-risk");
    expect(renderWhatsNewText(withMode)).toContain("Merge mode: low-risk");
    expect(renderWhatsNewText({ ...withMode, mergeMode: null })).toContain(
      "Merge mode: not set (nothing merges on its own)",
    );
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    const reader = new WhatsNewReader(tracker, new InMemoryReleaseNoteStore());
    await expect(reader.read("nope", whatsNewWindow(NOW))).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

// ── AI-784: What changed ─────────────────────────────────────────────────────

describe("section links and drift (AI-784)", () => {
  it("GivenSectionFilesAndInfra_WhenLinked_ThenProductArchitectureAndInfraKinds", () => {
    const links = releaseNoteLinks(
      [
        { path: "infra/control-plane/main.tf" },
        { path: "docs/architecture/components.md" },
        { path: "docs/architecture/history/m1.md" },
        { path: "docs/product/features.md" },
      ],
      REPO_URL,
    );
    expect(links.map((l) => l.kind)).toEqual(["product", "architecture", "infra"]);
  });

  it("GivenAFeatureThatChangedCodeButNoSection_WhenChecked_ThenDrift", () => {
    const code = [{ path: "apps/api/src/app.ts" }, { path: "apps/api/src/app.test.ts" }];
    expect(isDrift({ type: "feature" }, code)).toBe(true);
    expect(isDrift({ type: "feature" }, [...code, { path: "docs/features/x.md" }])).toBe(false);
  });

  it("GivenABugOnlyTestsOrNoTicket_WhenChecked_ThenNotDrift", () => {
    expect(isDrift({ type: "bug" }, [{ path: "apps/api/src/app.ts" }])).toBe(false);
    expect(isDrift({ type: "feature" }, [{ path: "apps/api/src/app.test.ts" }])).toBe(false);
    expect(isDrift(null, [{ path: "apps/api/src/app.ts" }])).toBe(false);
  });

  it("GivenAFeaturePrWithCodeOnly_WhenBuilt_ThenTheNoteIsMarkedDrift", () => {
    const note = buildReleaseNote({
      projectId: "ai",
      pr: { number: 71, url: `${REPO_URL}/pull/71`, title: "AI-2: thing" },
      details: { body: BLOCK, mergedBy: null, mergedAt: NOW.toISOString() },
      ticket: { key: "AI-2", title: "Thing", risk: null, type: "feature" },
      files: [{ path: "packages/domain/src/thing.ts" }],
      recordedAt: NOW.toISOString(),
    });
    expect(note.drift).toBe(true);
  });

  it("GivenLinkKinds_WhenMapped_ThenTheirSections", () => {
    expect(sectionForLink("feature", "docs/features/x.md")).toBe("product.features");
    expect(sectionForLink("product", "docs/product/users.md")).toBe("product.users");
    expect(sectionForLink("product", "docs/product/brief.md")).toBe("product.overview");
    expect(sectionForLink("adr", "docs/architecture/adr/0001-x.md")).toBe("architecture.decisions");
    expect(sectionForLink("architecture", "docs/architecture/data.md")).toBe("architecture.data");
    expect(sectionForLink("infra", "infra/x/main.tf")).toBe("architecture.components");
  });
});

describe("whatChangedOf (AI-784)", () => {
  const note = (prNumber: number, paths: string[]) =>
    buildReleaseNote({
      projectId: "ai",
      pr: { number: prNumber, url: `${REPO_URL}/pull/${prNumber}`, title: `AI-${prNumber}: t` },
      details: { body: BLOCK, mergedBy: null, mergedAt: NOW.toISOString() },
      ticket: { key: `AI-${prNumber}`, title: "t", risk: null, type: "feature" },
      files: paths.map((path) => ({ path })),
      recordedAt: NOW.toISOString(),
    });

  it("GivenNotes_WhenGrouped_ThenProductTechBothAndDriftWithoutAModelCall", () => {
    const changes = whatChangedOf([
      note(1, ["docs/features/a.md", "apps/web/src/a.tsx"]),
      note(2, ["docs/architecture/adr/0300-x.md"]),
      note(3, ["docs/product/users.md", "infra/x/main.tf"]),
      note(4, ["apps/api/src/b.ts"]),
      note(5, ["README.md"]),
    ]);
    expect(changes.product.map((e) => [e.prNumber, e.kind, e.sectionId])).toEqual([
      [1, "feature", "product.features"],
      [3, "product", "product.users"],
    ]);
    expect(changes.tech.map((e) => [e.prNumber, e.kind, e.page])).toEqual([
      [2, "decision", "architecture"],
      [3, "infra", "architecture"],
    ]);
    expect(changes.drift.map((d) => d.prNumber)).toEqual([4]);
    expect(changes.product[0]).toMatchObject({
      text: "Andy sees a page.",
      detail: "A route.",
      paths: ["docs/features/a.md"],
    });
  });

  it("GivenAStoredNoteEndingInCatchUp_WhenGrouped_ThenTheDetailOmitsIt", () => {
    const stored = { ...note(1, ["docs/features/a.md"]), howItWorks: "A route. Catch-up: none" };
    expect(whatChangedOf([stored]).product[0]?.detail).toBe("A route.");
  });

  it("GivenManyEntries_WhenRenderedForTheEmail_ThenThreeEachAndACount", () => {
    const changes = whatChangedOf([1, 2, 3, 4, 5].map((n) => note(n, [`docs/features/f${n}.md`])));
    const lines = renderWhatChangedLines(changes, 3);
    expect(lines[0]).toBe("Product changes (5)");
    expect(lines).toContain("- and 2 more");
    expect(lines).toContain("Tech changes (0)");
    expect(lines.filter((l) => l.startsWith("- Feature:"))).toHaveLength(3);
  });
});

describe("code lines per package (AI-1034)", () => {
  const file = (
    path: string,
    additions?: number,
    deletions?: number,
    previousPath = null as string | null,
  ) => ({
    path,
    previousPath,
    ...(additions === undefined ? {} : { additions, deletions }),
  });

  it("GivenPaths_WhenPackaged_ThenWorkspaceChildTopFolderOrRoot", () => {
    expect(packageOf("packages/domain/src/a.ts")).toBe("packages/domain");
    expect(packageOf("apps/web/src/main.tsx")).toBe("apps/web");
    expect(packageOf("scripts/x.mjs")).toBe("scripts");
    expect(packageOf("packages/x.ts")).toBe("packages");
    expect(packageOf("vite.config.ts")).toBe(".");
    expect(packageOf("/odd.ts")).toBe(".");
  });

  it("GivenSourceTestsAndDocs_WhenCounted_ThenOnlyNonTestSourceSummedPerPackage", () => {
    const lines = packageCodeLines({
      items: [
        file("packages/domain/src/a.ts", 10, 3),
        file("packages/domain/src/b.ts", 1, 40),
        file("packages/domain/src/a.test.ts", 100, 0),
        file("apps/api/src/c.ts", 7, 0),
        file("docs/features/x.md", 50, 0),
      ],
      complete: true,
    });
    expect(lines).toEqual([
      { package: "apps/api", added: 7, removed: 0 },
      { package: "packages/domain", added: 11, removed: 43 },
    ]);
  });

  it("GivenASourceFileWithoutCounts_WhenCounted_ThenItsPackageIsUnknownNotZero", () => {
    const lines = packageCodeLines({
      items: [
        file("packages/domain/src/a.ts", 10, 3),
        file("packages/domain/src/b.ts"),
        file("apps/api/src/c.ts", 2, 1),
      ],
      complete: true,
    });
    expect(lines).toEqual([
      { package: "apps/api", added: 2, removed: 1 },
      { package: "packages/domain", added: null, removed: null },
    ]);
  });

  it("GivenASourceFileMovedBetweenPackages_WhenCounted_ThenBothPackagesAreUnknown", () => {
    const lines = packageCodeLines({
      items: [file("packages/b/src/x.ts", 0, 0, "packages/a/src/x.ts")],
      complete: true,
    });
    expect(lines).toEqual([
      { package: "packages/a", added: null, removed: null },
      { package: "packages/b", added: null, removed: null },
    ]);
  });

  it("GivenAPartialListOrTooManyPackages_WhenCounted_ThenNull", () => {
    expect(packageCodeLines({ items: [file("apps/api/a.ts", 1, 1)], complete: false })).toBeNull();
    const many = Array.from({ length: 51 }, (_, i) => file(`top${i}/a.ts`, 1, 0));
    expect(packageCodeLines({ items: many, complete: true })).toBeNull();
  });
});
