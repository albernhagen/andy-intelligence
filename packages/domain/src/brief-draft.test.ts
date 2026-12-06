import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  fetchHostsOf,
  linkedHostsOf,
  type BriefAnswers,
  type BriefDraftOutput,
  type Project,
  type RunExecutor,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BRIEF_PATH, BriefService, DISCOVERY_PATH, RESEARCH_PATH } from "./brief";
import { IdeateService } from "./ideate";
import { ProjectPlanService } from "./project-plan";
import { ProjectTaskResults } from "./project-tasks";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";
import { TicketService } from "./tickets";

/** AI-412, ADR-0167: drafting the brief from Andy's notes. */

const REPO = {
  fullName: "albernhagen/trail-log",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/trail-log",
};
const OWNER = "user:uid-1" as const;
const NOW = new Date("2026-11-30T12:00:00.000Z");

/** A draft question (AI-502) whose recommendation is its first option. */
const draftQuestion = (line: string, required = false) => ({
  question: line,
  required,
  context: "The notes don't say.",
  options: [
    { label: "Yes", consequence: "It is in v1." },
    { label: "No", consequence: "It waits." },
  ],
  recommendation: { answer: "Yes", reason: "The notes lean that way." },
});

const output: BriefDraftOutput = {
  answers: {
    idea: "A log of trail runs.",
    problem: "Runs hide in a watch app.",
    users: "Andy.",
    business: "None.",
    vision: "Monday totals without typing.",
    goals: ["Weekly totals"],
    nonGoals: [],
    stack: "TypeScript.",
    cloud: "",
    environments: "",
    constraints: "Free tier only.",
    qualityBar: "",
    design: "",
    openQuestions: [],
  },
  research: "## Ideas\n\n- Weekly totals (notes)",
  sources: [{ ref: "https://docs.example.com/a", read: true, note: "The API's limits." }],
  questions: [draftQuestion("Which cloud?")],
};
const report = (out: unknown) => ({
  status: "succeeded" as const,
  summary: "done",
  output: out,
  tokensIn: 1,
  tokensOut: 1,
  costUsd: null,
});

describe("fetchHostsOf", () => {
  it("GivenNotesWithLinks_WhenRead_ThenOnlyPublicHostsComeBackOnceInOrder", () => {
    const notes = [
      "See https://Docs.Example.com/a and http://docs.example.com/b?x=1",
      "and https://github.com/x/y, https://10.0.0.1/meta, http://localhost:3000/,",
      "https://db.internal/x, https://user:pw@evil.example.org/, https://blog.example.net:8443/p",
    ].join("\n");
    expect(fetchHostsOf(notes)).toEqual(["docs.example.com", "github.com", "blog.example.net"]);
  });

  it("GivenMoreThanFiftyHosts_WhenRead_ThenTheFirstFiftyAreKept", () => {
    const notes = Array.from({ length: 55 }, (_, i) => `https://h${i}.example.com/`).join(" ");
    const hosts = fetchHostsOf(notes);
    expect(hosts).toHaveLength(50);
    expect(hosts[0]).toBe("h0.example.com");
  });

  it("GivenBareNames_WhenRead_ThenSitesCountButFilesAndEmailDomainsDont", () => {
    const notes = [
      "Like backcountryconditions.com and www.RidgeReader.com/maps, beyondmaps.nl.",
      "Notion: avy-fx.notion.site/Page-1. Mail me@mail.example.com.",
      "Read docs/product/brief.md, package.json and Next.js; e.g. version 1.2.3.",
    ].join("\n");
    expect(fetchHostsOf(notes)).toEqual([
      "backcountryconditions.com",
      "www.ridgereader.com",
      "beyondmaps.nl",
      "avy-fx.notion.site",
    ]);
  });

  it("GivenLooseNamesAndLinks_WhenRead_ThenLinksComeFirstAndFileNamesAndPathsDont", () => {
    const loose = Array.from({ length: 60 }, (_, i) => `n${i}.example.com`).join(" ");
    const hosts = fetchHostsOf(
      `${loose} index.php app.py config.sh https://a.example.com/x?ref=b.example.com/c.html`,
      "late https://z.example.org",
    );
    expect(hosts.slice(0, 2)).toEqual(["a.example.com", "z.example.org"]);
    expect(hosts).toHaveLength(50);
    expect(linkedHostsOf(loose, "https://a.example.com")).toHaveLength(61);
    expect(fetchHostsOf("index.php app.py config.sh notes.docx")).toEqual([]);
    expect(fetchHostsOf("https://a.example.com/x?ref=b.example.com")).toEqual(["a.example.com"]);
  });

  it("GivenSeveralTexts_WhenRead_ThenTheNotesComeFirstAndEachHostOnce", () => {
    expect(
      fetchHostsOf(
        "https://a.example.com",
        "Q: x?\nA: https://b.example.com",
        null,
        "a.example.com",
      ),
    ).toEqual(["a.example.com", "b.example.com"]);
  });
});

describe("draft-brief agent task", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let brief: BriefService;
  let service: RunService;
  let project: Project;

  const callerOf = async (runId: string): Promise<RunExecutor> =>
    (await runs.get(runId))!.executor!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    host = new InMemoryCodeHost([REPO]);
    project = await tracker.createProject({
      name: "Trail log",
      key: "TRL",
      repos: [REPO.fullName],
    });
    const tickets = new TicketService(tracker, null, null, () => NOW);
    brief = new BriefService(
      tracker,
      host,
      () => NOW,
      () => "tail0001",
    );
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(host),
      () => NOW,
      null,
      null,
      host,
      null,
      null,
      null,
      null,
      null,
      new ProjectTaskResults(
        new ProjectPlanService(tracker, tickets, () => NOW),
        new IdeateService(tracker, tickets, host, () => NOW),
        brief,
      ),
    );
  });

  it("GivenNotesWithLinks_WhenStarted_ThenTheRunKeepsTheirHostsAndTheContextServesThem", async () => {
    const notes = "Idea: trail log. <b>See</b> https://docs.example.com/api and https://10.0.0.1/";
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes }, OWNER);

    expect(run).toMatchObject({ step: "draft-brief", ticketId: null, maxTurns: 60 });
    expect(run.fetchHosts).toEqual(["docs.example.com"]);
    const context = await service.context(run.id, await callerOf(run.id));
    expect(context.fetchHosts).toEqual(["docs.example.com"]);
    expect(context.prompt).toContain("Hosts you may fetch: docs.example.com");
    expect(context.prompt).toContain("<notes>");
    expect(context.prompt).not.toContain("<b>");
  });

  it("GivenAnotherStep_WhenItsContextIsServed_ThenItHasNoFetchHosts", async () => {
    const run = await service.requestProjectTask(project.id, "plan-project", {}, OWNER);
    const context = await service.context(run.id, await callerOf(run.id));
    expect(context.fetchHosts).toBeUndefined();
  });

  it("GivenNoNotes_WhenStarted_ThenItIsRefused", async () => {
    await expect(
      service.requestProjectTask(project.id, "draft-brief", { notes: "  " }, OWNER),
    ).rejects.toThrow();
  });

  it("GivenNotesThatEscapePastThePromptCap_WhenStarted_ThenRefusedAsTooLongAndNoRunStarts", async () => {
    const notes = "<".repeat(60_000);
    await expect(
      service.requestProjectTask(project.id, "draft-brief", { notes }, OWNER),
    ).rejects.toMatchObject({ code: "brief_too_long" });
    expect(await runs.listActive(project.id)).toEqual([]);
  });

  it("GivenAFullSizePreviousDraft_WhenRedrafted_ThenItsResearchIsDroppedToFitTheCap", async () => {
    await tracker.updateProject(project.id, {
      briefDraft: {
        runId: "run-0",
        draftedAt: NOW.toISOString(),
        output: { ...output, research: "<\n".repeat(10_000) },
        answers: [],
        settled: [],
      },
    });
    const notes = "x".repeat(55_000);
    const run = await service.requestProjectTask(
      project.id,
      "draft-brief",
      { notes, feedback: "Shorter goals" },
      OWNER,
    );
    expect(run.prompt!.length).toBeLessThanOrEqual(100_000);
    expect(run.prompt).toContain("omitted to fit");
    expect(run.prompt).toContain("Shorter goals");
  });

  it("GivenFeedbackButNoDraft_WhenStarted_ThenItIsRefused", async () => {
    await expect(
      service.requestProjectTask(project.id, "draft-brief", { notes: "x", feedback: "y" }, OWNER),
    ).rejects.toMatchObject({ code: "not_acceptable" });
  });

  it("GivenAValidResult_WhenReported_ThenTheDraftIsStoredAndARedraftCarriesItAndTheFeedback", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    await service.report(run.id, await callerOf(run.id), report(output));

    expect((await runs.get(run.id))!).toMatchObject({ status: "succeeded" });
    const draft = await brief.draft(project.id, OWNER);
    expect(draft).toMatchObject({ runId: run.id, draftedAt: NOW.toISOString(), output });

    const again = await service.requestProjectTask(
      project.id,
      "draft-brief",
      { notes: "x", feedback: "Lead with offline mode" },
      OWNER,
    );
    expect(again.prompt).toContain("<previous-draft>");
    expect(again.prompt).toContain("Lead with offline mode");
  });

  it("GivenLinksInAnswersAndDiscovery_WhenRedrafted_ThenTheirHostsCountButTheAgentsOwnDont", async () => {
    host.files.set(DISCOVERY_PATH, "Competitor: https://rival.example.org/pricing");
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    const sources = [{ ref: "https://planted.example.com/x", read: true, note: "agent's own" }];
    await service.report(run.id, await callerOf(run.id), report({ ...output, sources }));

    const again = await service.requestProjectTask(
      project.id,
      "draft-brief",
      {
        notes: "See https://notes.example.com",
        feedback: "Q: Which maps?\nA: ridgereader.com and https://avy-fx.notion.site/p",
      },
      OWNER,
    );
    // Links first (notes, answers, discovery), then bare names.
    expect(again.fetchHosts).toEqual([
      "notes.example.com",
      "avy-fx.notion.site",
      "rival.example.org",
      "ridgereader.com",
    ]);
    const context = await service.context(again.id, await callerOf(again.id));
    expect(context.fetchHosts).toEqual(again.fetchHosts);
  });

  it("GivenAnAgentOptionNamingAHost_WhenAndyClicksIt_ThenOnlyHostsHeTypedAreFetchable", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    const q = {
      ...draftQuestion("Which maps should it work like?"),
      options: [
        { label: "Like planted.example.com", consequence: "Its tiles." },
        { label: "Like https://evil.example.net/x", consequence: "Its layers." },
      ],
      recommendation: { answer: "Like planted.example.com", reason: "Free." },
    };
    await service.report(
      run.id,
      await callerOf(run.id),
      report({ ...output, questions: [q, { ...q, question: "And the second map?" }] }),
    );
    const draft = (await brief.draft(project.id, OWNER))!;
    await brief.answer(
      project.id,
      { draftedAt: draft.draftedAt, question: 0, answer: "Like planted.example.com" },
      OWNER,
    );
    await brief.answer(
      project.id,
      { draftedAt: draft.draftedAt, question: 1, answer: "No, like ridgereader.com" },
      OWNER,
    );
    const again = await service.requestProjectTask(
      project.id,
      "draft-brief",
      { notes: "x" },
      OWNER,
    );
    expect(again.fetchHosts).toEqual(["ridgereader.com"]);
    // Answers make it a redraft: the previous draft and the answers travel in the prompt.
    expect(again.prompt).toContain("<previous-draft>");
    expect(again.prompt).toContain("<answers>");
    expect(again.prompt).toContain("No, like ridgereader.com");
    expect(again.prompt).not.toContain("<feedback>");
  });

  it("GivenAQuestionAnsweredWhileTheRedraftRan_WhenItsDraftLands_ThenTheAnswerIsCarriedIntoIt", async () => {
    const first = await service.requestProjectTask(
      project.id,
      "draft-brief",
      { notes: "x" },
      OWNER,
    );
    await service.report(
      first.id,
      await callerOf(first.id),
      report({
        ...output,
        questions: [draftQuestion("Which cloud?", true), draftQuestion("Billing?")],
      }),
    );
    const draft = (await brief.draft(project.id, OWNER))!;
    const due = await brief.answer(
      project.id,
      { draftedAt: draft.draftedAt, question: 0, answer: "GCP" },
      OWNER,
    );
    expect(due.redraftDue).toBe(true);
    const redraft = await service.requestProjectTask(
      project.id,
      "draft-brief",
      { notes: "x", feedback: "Redraft" },
      OWNER,
    );
    // Andy answers the optional one a minute after the redraft started: its prompt missed it.
    const stored = (await brief.draft(project.id, OWNER))!;
    const late = new Date(NOW.getTime() + 60_000).toISOString();
    await tracker.updateProject(project.id, {
      briefDraft: {
        ...stored,
        answers: [
          ...stored.answers,
          { question: 1, answer: "No", answeredBy: OWNER, answeredAt: late },
        ],
      },
    });
    await service.report(redraft.id, await callerOf(redraft.id), report(output));
    const next = (await brief.draft(project.id, OWNER))!;
    expect(next.output.questions.map((q) => q.question)).toEqual(["Which cloud?", "Billing?"]);
    expect(next.answers.map((a) => [a.question, a.answer])).toEqual([[1, "No"]]);
  });

  it("GivenAStaleDraftStamp_WhenAndyAnswers_ThenItIsRefused", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    await service.report(run.id, await callerOf(run.id), report(output));
    await expect(
      brief.answer(
        project.id,
        { draftedAt: "2026-11-01T00:00:00.000Z", question: 0, answer: "GCP" },
        OWNER,
      ),
    ).rejects.toMatchObject({ code: "not_acceptable" });
    const { draftedAt } = (await brief.draft(project.id, OWNER))!;
    await expect(
      brief.answer(project.id, { draftedAt, question: 1, answer: "GCP" }, OWNER),
    ).rejects.toMatchObject({ code: "not_acceptable" });
  });

  it("GivenAOneLineStringQuestion_WhenReported_ThenTheResultIsRejected", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    await service.report(
      run.id,
      await callerOf(run.id),
      report({ ...output, questions: ["Which cloud?"] }),
    );
    expect((await runs.get(run.id))!.status).toBe("failed");
    expect(await brief.draft(project.id, OWNER)).toBeNull();
  });

  it("GivenAQuestionCutShortAtTheFeedbackCap_WhenRedrafted_ThenItAddsNoHost", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    await service.report(run.id, await callerOf(run.id), report(output));
    const again = await service.requestProjectTask(
      project.id,
      "draft-brief",
      {
        notes: "https://keep.example.com",
        feedback: "Q: com?\nA: see ridgereader.com\n\nQ: like planted.exa",
      },
      OWNER,
    );
    expect(again.fetchHosts).toEqual(["keep.example.com", "ridgereader.com"]);
  });

  it("GivenAResultThatFailsTheSchema_WhenReported_ThenTheRunFailsAndNoDraftIsStored", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    await service.report(run.id, await callerOf(run.id), report({ ...output, extra: 1 }));

    expect((await runs.get(run.id))!.status).toBe("failed");
    expect(await brief.draft(project.id, OWNER)).toBeNull();
  });

  it("GivenAStoredDraft_WhenTheBriefIsSubmitted_ThenItsResearchShipsInTheSamePr", async () => {
    const run = await service.requestProjectTask(project.id, "draft-brief", { notes: "x" }, OWNER);
    await service.report(run.id, await callerOf(run.id), report(output));
    const answers: BriefAnswers = {
      ...output.answers,
      projectName: "Trail log",
      cloud: "GCP.",
      environments: "Prod.",
      qualityBar: "Tests.",
      design: "Plain.",
    };

    // AI-421: a brief chat that drafted it goes too.
    const chat = {
      messages: [],
      spentMicroUsd: 1,
      startedAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      rev: "r1",
    };
    expect(await brief.recordChatTurn(project.id, null, chat, null)).toMatchObject({
      stored: true,
    });
    // A turn that started from another state is dropped.
    expect(
      await brief.recordChatTurn(project.id, "other", { ...chat, rev: "r2" }, null),
    ).toMatchObject({ stored: false });
    expect((await tracker.getProject(project.id))!.briefChat!.rev).toBe("r1");
    const result = await brief.submit(project.id, answers, OWNER);

    expect(result.status).toBe("opened");
    expect(await brief.draft(project.id, OWNER)).toBeNull();
    expect((await tracker.getProject(project.id))!.briefChat).toBeNull();
    // A turn still running when the brief was proposed can't bring the conversation back.
    expect(
      await brief.recordChatTurn(
        project.id,
        "r1",
        { ...chat, rev: "r3" },
        {
          output,
          runId: "late",
        },
      ),
    ).toMatchObject({ stored: false });
    expect(await brief.draft(project.id, OWNER)).toBeNull();
    const [proposal] = host.proposals;
    expect(proposal!.proposal.path).toBe(BRIEF_PATH);
    expect(proposal!.proposal.extraFiles).toEqual([
      { path: RESEARCH_PATH, content: expect.stringContaining("- Weekly totals (notes)") },
    ]);
  });

  it("GivenAnAgent_WhenTheDraftIsRead_ThenItIsRefused", async () => {
    await expect(brief.draft(project.id, "agent:run-1")).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
