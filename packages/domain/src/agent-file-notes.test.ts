import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_FILE_LIMITS,
  AgentFileEdit,
  AgentFilesCatchUp,
  InMemoryCodeHost,
  InMemoryConfigChangeStore,
  InMemoryImproveRunStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  RUN_PROMPT_MAX,
  RunReportRequest,
  type Project,
  type Run,
  type Stage,
} from "@andy/contracts";
import { AgentFileNotes } from "./agent-file-notes";
import { branchFor } from "./builds";
import { ChangeRecords } from "./change-records";
import { improvePrompt } from "./improve-prompt";
import { ImproveService } from "./improve-weekly";
import { RunService } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const REPO = {
  fullName: "albernhagen/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/medi",
};
const NOW = new Date("2026-12-23T12:00:00.000Z");
const note = { file: "apps/api/AGENTS.md", edit: "+ and forecasts" };

let tracker: InMemoryWorkTracker;
let changes: InMemoryConfigChangeStore;
let notes: AgentFileNotes;
let project: Project;

const ticket = (title: string) =>
  tracker.createTicket(
    project.id,
    {
      type: "feature",
      title,
      body: "b",
      acceptanceCriteria: ["WHEN opened THE SYSTEM SHALL show it"],
      size: "S",
      sizeReason: "one screen",
    },
    "andy",
  );
const move = (id: string, to: Stage) =>
  tracker.updateTicket(project.id, id, { stage: { to, forced: true, reason: "test" } }, "andy");
const waiting = async () => (await changes.listAgentFileNotes(project.id)).map((c) => c.entityId);

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  tracker = new InMemoryWorkTracker(() => NOW);
  changes = new InMemoryConfigChangeStore();
  notes = new AgentFileNotes({ changes, tracker, now: () => NOW });
  project = await tracker.createProject({ name: "MEDI", key: "MEDI", repos: [REPO.fullName] });
});

describe("AgentFileNotes (AI-1575)", () => {
  const run = (id: string, ticketId: string | null = null) => ({
    id,
    projectId: project.id,
    ticketId,
  });

  it("GivenAReplayedReport_WhenRecordedTwice_ThenEachFileIsStoredOnceEvenAfterItWasSettled", async () => {
    await notes.record(run("r1"), [note, { ...note, file: "CLAUDE.md" }], 7);
    await notes.record(run("r1"), [note, { ...note, file: "CLAUDE.md" }], 7);
    expect((await waiting()).sort()).toEqual(["CLAUDE.md", note.file]);

    await notes.handled(project.id, "improve1", ["agent-file-r1-1", "agent-file-r1-2"]);
    await notes.record(run("r1"), [note], 7);
    expect(await waiting()).toEqual([]);
  });

  it("GivenTheWaitingCap_WhenMoreAreRecorded_ThenNoneIsStoredPastIt", async () => {
    for (let i = 0; i < AGENT_FILE_LIMITS.waiting - 1; i++) {
      await notes.record(run(`r${i}`), [note], 7);
    }
    await notes.record(run("last"), [note, note], 7);
    await notes.record(run("over"), [note], 7);
    expect(await waiting()).toHaveLength(AGENT_FILE_LIMITS.waiting);
  });

  it("GivenAStoreThatFails_WhenRecorded_ThenTheTasksReportIsNotFailed", async () => {
    vi.spyOn(changes, "append").mockRejectedValue(new Error("down"));
    await expect(notes.record(run("r1"), [note], 7)).resolves.toBeUndefined();
  });

  it("GivenTicketsAtDifferentStages_WhenReady_ThenOnlyMergedWorkIsGivenAndCancelledWorkIsDropped", async () => {
    const [merged, open, cancelled] = [await ticket("m"), await ticket("o"), await ticket("c")];
    await notes.record(run("r1", merged.id), [note], 7);
    await notes.record(run("r2", open.id), [note], 8);
    await notes.record(run("r3", cancelled.id), [note], 9);
    await notes.record(run("r4", "gone"), [note], 10);
    await move(merged.id, "done");
    await move(cancelled.id, "cancelled");

    expect(await notes.ready(project.id)).toEqual([
      { id: "agent-file-r1-1", ...note, ticketKey: merged.key, pullRequest: 7 },
    ]);
    expect((await changes.listAgentFileNotes(project.id)).map((c) => c.id).sort()).toEqual([
      "agent-file-r1-1",
      "agent-file-r2-1",
    ]);
  });

  it("GivenMoreNotesThanOneCatchUpTakes_WhenReady_ThenTheRestKeepWaiting", async () => {
    for (let i = 0; i <= AGENT_FILE_LIMITS.perCatchUp; i++) {
      await notes.record(run(`r${i}`), [note], 7);
    }
    expect(await notes.ready(project.id)).toHaveLength(AGENT_FILE_LIMITS.perCatchUp);
    expect(await waiting()).toHaveLength(AGENT_FILE_LIMITS.perCatchUp + 1);
  });
});

describe("the edits a build left out (AI-1575)", () => {
  let service: RunService;

  const build = async (over: object) => {
    const t = await ticket("Forecasts");
    await move(t.id, "ready");
    const run = await service.start(project.id, t.id, "build");
    await service.context(run.id, run.executor!);
    const report = {
      status: "succeeded" as const,
      summary: "done",
      output: buildOutput,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch: branchFor(t.key, run.id),
      pullRequest: `${REPO.url}/pull/5`,
      agentFileNotes: [note],
      ...over,
    };
    await service.report(run.id, run.executor!, report);
  };

  beforeEach(async () => {
    const host = new InMemoryCodeHost([REPO]);
    const store = new InMemoryRunStore(() => NOW);
    service = new RunService(
      tracker,
      store,
      new WorkflowExecutor(host),
      () => NOW,
      null,
      null,
      host,
    );
    service.setAgentFileNotes(notes);
    await tracker.updateProject(project.id, { buildEnabled: true });
  });

  it("GivenABuildThatOpenedItsPr_WhenItReports_ThenTheNoteIsStoredWithThePr", async () => {
    await build({});
    const [stored] = await changes.listAgentFileNotes(project.id);
    expect(stored).toMatchObject({
      status: "agent_file_note",
      entityId: note.file,
      diff: { ...note, pullRequest: 5, ticketKey: "MEDI-1" },
    });
  });

  it("GivenABuildThatFailed_WhenItReports_ThenNoNoteIsStored", async () => {
    await build({ status: "failed", pullRequest: null });
    expect(await waiting()).toEqual([]);
  });

  it("GivenMalformedNotes_WhenTheReportIsRead_ThenTheyAreDroppedAndTheReportStands", () => {
    const report = { status: "succeeded", summary: null, tokensIn: 1, tokensOut: 1, costUsd: null };
    const read = (agentFileNotes: unknown) =>
      RunReportRequest.parse({ ...report, agentFileNotes }).agentFileNotes;
    expect(read([note, { file: "src/a.ts", edit: "x" }, { file: "AGENTS.md" }, 3])).toEqual([note]);
    expect(read("nope")).toEqual([]);
    expect(read(Array.from({ length: 20 }, () => note))).toHaveLength(AGENT_FILE_LIMITS.files);
    expect(
      RunReportRequest.parse({ ...report, agentFilesPullRequest: "x" }).agentFilesPullRequest,
    ).toBeUndefined();
  });
});

describe("the weekly catch-up of agent rules files (AI-1575)", () => {
  let now: Date;
  let service: ImproveService;
  let prompts: string[];

  const task = (over: Partial<Run> = {}) =>
    ({
      id: `improve${prompts.length}`,
      projectId: project.id,
      step: "improve",
      status: "running",
      createdAt: now.toISOString(),
      blockers: [],
      ...over,
    }) as unknown as Run;

  beforeEach(async () => {
    now = NOW;
    prompts = [];
    service = new ImproveService({
      tracker,
      store: new InMemoryImproveRunStore(),
      runs: {
        listActive: () => Promise.resolve([]),
        listEndedBetween: () => Promise.resolve({ runs: [], complete: true }),
      },
      reviews: null,
      agentFileNotes: notes,
      start: (_projectId, prompt) => {
        prompts.push(prompt);
        return Promise.resolve(task());
      },
      now: () => now,
    });
    const t = await ticket("Forecasts");
    await move(t.id, "done");
    await notes.record({ id: "r1", projectId: project.id, ticketId: t.id }, [note], 5);
  });

  const catchUp = (over: object = {}) => ({
    fixes: [],
    agentFiles: {
      notes: ["agent-file-r1-1"],
      paths: [note.file],
      summary: "Moved the package list to its doc.",
      ...over,
    },
  });

  it("GivenNotes_WhenThePassRunsTwiceInAWeek_ThenOneTaskGetsThemAndTheNextWeekAnother", async () => {
    await service.pass();
    await service.pass();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"agentFileNotes":[{"id":"agent-file-r1-1"');

    now = new Date(NOW.getTime() + 7 * 86_400_000);
    await service.pass();
    expect(prompts).toHaveLength(2);
  });

  it("GivenTheCatchUpPrOpened_WhenTheResultIsStored_ThenItsNotesStopWaitingAndNoFixIsCounted", async () => {
    await service.pass();
    const applied = await service.applyRun(task(), catchUp(), [], 44);
    expect(applied).toMatchObject({ summary: expect.stringContaining("PR #44, Andy merges") });
    expect(applied).toMatchObject({ summary: expect.stringContaining("0 fix(es) proposed") });
    expect(await waiting()).toEqual([]);
  });

  it("GivenTheCatchUpPrDidNotOpen_WhenTheResultIsStored_ThenItsNotesKeepWaiting", async () => {
    await service.pass();
    const applied = await service.applyRun(task(), catchUp(), [], null);
    expect(applied).toMatchObject({ summary: expect.stringContaining("wait for next week") });
    expect(await waiting()).toEqual([note.file]);
  });

  it("GivenNotesThatNeedNoChange_WhenTheResultIsStored_ThenTheyStopWaitingWithoutAPr", async () => {
    await service.pass();
    await service.applyRun(task(), catchUp({ paths: [] }), [], null);
    expect(await waiting()).toEqual([]);
  });

  it("GivenNotesThatCannotBeRead_WhenThePassRuns_ThenTheImproveTaskStillStarts", async () => {
    vi.spyOn(changes, "listAgentFileNotes").mockRejectedValue(new Error("down"));
    expect((await service.pass())[0]).toMatchObject({ outcome: "started" });
    expect(prompts[0]).not.toContain("agentFileNotes");
  });

  it("GivenNotesTooLongForThePrompt_WhenBuilt_ThenTheirTextGoesAndTheFilesStay", () => {
    const long = Array.from({ length: 30 }, (_, i) => ({
      id: `n${i}`,
      file: "AGENTS.md",
      edit: "<".repeat(AGENT_FILE_LIMITS.edit),
      ticketKey: "MEDI-1",
      pullRequest: 5,
    }));
    const prompt = improvePrompt({
      project,
      repo: REPO.fullName,
      platformRepo: "o/platform",
      week: "2026-12-21",
      inputs: [],
      candidates: [],
      agentFileNotes: long,
    });
    expect(prompt.length).toBeLessThanOrEqual(RUN_PROMPT_MAX);
    expect(prompt).toContain('"id":"n29"');
    expect(prompt).toContain("</improve-data>");
    expect(prompt).not.toContain('"edit"');
  });

  it("GivenTheCatchUpPrMerges_WhenRecorded_ThenNoChangeRecordOrTicketIsWritten", async () => {
    const get = vi.fn();
    const records = new ChangeRecords({
      runs: { get },
    } as unknown as ConstructorParameters<typeof ChangeRecords>[0]);
    const pr = {
      number: 44,
      state: "merged",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: "improve/improve1/agent-files",
      url: `${REPO.url}/pull/44`,
    } as Parameters<ChangeRecords["merged"]>[2];
    expect(await records.merged(project, REPO.fullName, pr, null, NOW.toISOString())).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("the agent's copies of the schemas (AI-1575)", () => {
  interface ObjectSchema {
    properties: Record<string, { items: ObjectSchema; maxItems: number } & ObjectSchema>;
    required: string[];
  }
  const schema = (step: string) => {
    const file = new URL(`../../../platform/procedures/${step}.schema.json`, import.meta.url);
    return JSON.parse(readFileSync(file, "utf8")) as ObjectSchema;
  };

  it.each(["build", "fix"])("GivenThe %s schema_WhenCompared_ThenItAsksForTheReason", (step) => {
    const edits = schema(step).properties.agentFileEdits!;
    expect(schema(step).required).toContain("agentFileEdits");
    expect(edits.maxItems).toBe(AGENT_FILE_LIMITS.files);
    expect([...edits.items.required].sort()).toEqual(Object.keys(AgentFileEdit.shape).sort());
  });

  it("GivenTheImproveSchema_WhenCompared_ThenTheCatchUpIsOptionalWithTheSameFields", () => {
    const improve = schema("improve");
    expect(improve.required).not.toContain("agentFiles");
    const fields = improve.properties.agentFiles!;
    expect([...fields.required].sort()).toEqual(Object.keys(AgentFilesCatchUp.shape).sort());
  });
});
