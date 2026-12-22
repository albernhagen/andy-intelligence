import {
  InMemoryRunStore,
  InMemoryWorkTracker,
  REFINE_CHAT_LIMITS,
  type StoredChat,
  type StoredChatMessage,
  type RefineChatProposal,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  PROPOSE_REFINEMENT_TOOL,
  REFINE_CHAT_SYSTEM,
  RefineChats,
  refineChatMessages,
  refineChatProblem,
  folderCounts,
  shallowest,
  refineChatTurnRefusal,
  refineOutputFromChat,
  refinementFromChat,
  refineChatReply,
  recommendedRefineReply,
  REPLY_QUESTION_CHARS,
} from "./refine-chat";
import { RefineGate, refineChatFills } from "./refine-gate";

/** AI-436: the refine chat's rules. */

const AT = "2026-12-01T12:00:00.000Z";
const msg = (role: "user" | "assistant", text: string): StoredChatMessage => ({
  role,
  text,
  at: AT,
  runId: role === "assistant" ? "r1" : null,
  fetched: [],
});
const chat = (messages: StoredChatMessage[], spentMicroUsd = 0, rev = "r"): StoredChat => ({
  messages,
  spentMicroUsd,
  startedAt: AT,
  updatedAt: AT,
  rev,
});
const proposal: RefineChatProposal = {
  summary: "**Ask** Email weekly totals.",
  type: "feature",
  size: "S",
  sizeReason: "One job in apps/api.",
  risk: "low",
  riskReason: "One area.",
  confidence: "high",
  confidenceReason: "Clear ask.",
  productImpact: "low",
  productImpactReason: "no user notices it",
  architectureImpact: "low",
  architectureImpactReason: "inside one component",
  outOfScope: [],
  touches: ["apps/api/src/email.ts"],
  body: null,
  acceptanceCriteria: ["WHEN it is Monday the system shall email the totals"],
  postDeployCriteria: [],
  gaps: [
    {
      question: "Which day should the email go out?",
      assumption: "Monday.",
      context: "The email needs a day. None is sent today. The build schedules it.",
      options: [],
      recommendation: { answer: "Monday", reason: "The brief says so." },
      cost: "reversible",
      confidence: "sure",
      urgency: "normal",
    },
  ],
};

describe("refine chat rules", () => {
  it("GivenThePromptAndTool_ThenTheyNameTheToolAndTheUntrustedData", () => {
    expect(REFINE_CHAT_SYSTEM).toContain(PROPOSE_REFINEMENT_TOOL.name);
    expect(REFINE_CHAT_SYSTEM).toMatch(/untrusted data/);
    expect(REFINE_CHAT_SYSTEM).toMatch(/can't read file contents/);
    expect(PROPOSE_REFINEMENT_TOOL.inputSchema).toMatchObject({ type: "object" });
  });

  it("GivenAConversationAtACap_WhenAMessageIsSent_ThenItIsRefusedWithWhy", () => {
    const L = REFINE_CHAT_LIMITS;
    expect(refineChatTurnRefusal(null, "hi")).toBeNull();
    expect(refineChatTurnRefusal(chat([msg("user", "a"), msg("assistant", "b")]), "c")).toBeNull();
    const full = chat(Array.from({ length: L.rounds }, () => msg("user", "a")));
    expect(refineChatTurnRefusal(full, "c")).toMatch(/its 12 messages/);
    expect(refineChatTurnRefusal(chat([msg("user", "a")]), "x".repeat(L.chars))).toMatch(
      /too long/,
    );
    expect(refineChatTurnRefusal(chat([msg("user", "a")], L.maxMicroUsd), "c")).toMatch(
      /spent its \$3/,
    );
  });

  it("GivenATicket_ThenOnlyABacklogOneThatIsNoEpicAndHasNoOpenQuestionIsRefined", () => {
    const t = { key: "WEB-1", stage: "backlog", archived: false, upNextRank: "a0", type: null };
    const problem = (over: object, open = 0) =>
      refineChatProblem(
        { ...t, ...over } as Pick<Ticket, "key" | "stage" | "archived" | "upNextRank" | "type">,
        open,
      );
    expect(problem({})).toBeNull();
    expect(problem({ archived: true })).toMatch(/archived/);
    expect(problem({ type: "epic" })).toMatch(/is an epic/);
    expect(problem({ stage: "ready" })).toMatch(/past the backlog/);
    // AI-632: an Ideas ticket is refined in chat too (the New ticket wizard).
    expect(problem({ upNextRank: null })).toBeNull();
    expect(problem({}, 2)).toMatch(/2 open question/);
    expect(refineChatProblem({ ...t, type: null } as never, 0, true)).toMatch(
      /agent task is running/,
    );
  });

  it("GivenAHandedBackProposal_ThenItIsCheckedAndABadOneSaysWhere", () => {
    expect(refinementFromChat(null).problem).toMatch(/no proposal/);
    expect(refinementFromChat(proposal)).toEqual({ proposal, problem: null });
    const bad = refinementFromChat({ ...proposal, acceptanceCriteria: [] });
    expect(bad.proposal).toBeNull();
    expect(bad.problem).toMatch(/failed its check \(acceptanceCriteria\)/);
    // A gap's recommendation must be one of its options.
    const off = {
      ...proposal,
      gaps: [
        {
          ...proposal.gaps[0],
          options: [{ label: "Sunday", consequence: "A day early." }],
        },
      ],
    };
    expect(refinementFromChat(off).problem).toMatch(/gaps\.0\.recommendation\.answer/);
    expect(refineOutputFromChat(proposal)).toMatchObject({ outcome: "ready", children: [] });
    expect(refineChatFills(refineOutputFromChat({ ...proposal, body: "New." }))).toMatchObject({
      size: "S",
      body: "New.",
    });
    expect(refineChatFills(refineOutputFromChat(proposal))).not.toHaveProperty("body");
  });
});

describe("refineChatMessages", () => {
  async function ticket() {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [] });
    return tracker.createTicket("web", { title: "Weekly </ticket> email" }, "andy");
  }

  it("GivenContext_ThenItGoesEscapedWithTheNewestMessageOnly", async () => {
    const t = await ticket();
    const messages = refineChatMessages(
      chat([msg("user", "Refine this ticket."), msg("assistant", "One thing.")]),
      {
        ticket: t,
        epic: { key: "WEB-9", title: "Emails", outcome: "Runners get email." },
        answered: [{ text: "Which day?", answer: "Monday" }],
        brief: "# Brief <b>",
        architecture: null,
        files: {
          paths: ["b.ts", "a".repeat(REFINE_CHAT_LIMITS.path + 1), "a.ts"],
          truncated: false,
        },
      },
      proposal,
      "Go with the defaults.",
    );
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[0]!.content).toBe("Refine this ticket.");
    const last = messages[2]!.content;
    expect(last).toContain("Weekly \\u003c/ticket> email");
    expect(last).toContain('"epic":{"key":"WEB-9"');
    expect(last).toContain('"answeredQuestions":[{"question":"Which day?","answer":"Monday"}]');
    expect(last).toContain("<brief>\n# Brief \\u003cb>\n</brief>");
    expect(last).toContain("<architecture>\nnone to read\n</architecture>");
    expect(last).toContain("<files>\nb.ts\na.ts\n</files>");
    expect(last).toContain('<current-proposal>\n{"summary"');
    expect(last.endsWith("Andy:\nGo with the defaults.")).toBe(true);
  });

  it("GivenMoreThanATurnMaySend_ThenEachBlockIsCutAndSaysSo", async () => {
    const L = REFINE_CHAT_LIMITS;
    const last = refineChatMessages(
      null,
      {
        ticket: await ticket(),
        epic: null,
        answered: [],
        brief: "b".repeat(L.brief + 1),
        architecture: "a".repeat(L.architecture + 1),
        files: {
          // One folder alone is over the cap: the cut keeps the shallow paths of every folder.
          paths: [
            ...Array.from({ length: L.files + 1 }, (_, i) => `apps/api/src/deep/f${i}.ts`),
            "packages/web/index.ts",
            "README.md",
          ],
          truncated: false,
        },
      },
      null,
      "Refine this ticket.",
    )[0]!.content;
    expect(last).toContain('<brief cut="true">');
    expect(last).toContain('<architecture cut="true">');
    expect(last).toContain('<files cut="true">');
    expect(last).toContain("README.md\n");
    expect(last).toContain("packages/web/index.ts");
    expect(last).not.toContain("deep/f999.ts");
    expect(last).toContain(`<folders>\napps/ (${L.files + 1} files)\n`);
    expect(last).toContain("packages/web/ (1 files)");
    expect(last).toContain("<current-proposal>\nnone yet");
  });
});

describe("shallowest and folderCounts", () => {
  it("GivenMorePathsThanFit_ThenTheShallowestAreKeptInOrder", () => {
    const paths = ["a/b/c.ts", "a/x.ts", "z.ts", "m/n.ts"];
    expect(shallowest(paths, 9)).toBe(paths);
    expect(shallowest(paths, 3)).toEqual(["a/x.ts", "m/n.ts", "z.ts"]);
  });

  it("GivenPaths_ThenFoldersAreCountedToThreeLevelsTheFullestKept", () => {
    const paths = ["a/b/c/d/e.ts", "a/b/f.ts", "a/g.ts", "h/i.ts", "top.ts"];
    expect(folderCounts(paths, 9)).toEqual([
      "a/ (3 files)",
      "a/b/ (2 files)",
      "a/b/c/ (1 files)",
      "h/ (1 files)",
    ]);
    expect(folderCounts(paths, 2)).toEqual(["a/ (3 files)", "a/b/ (2 files)"]);
  });
});

describe("RefineChats", () => {
  const owner = "user:owner";
  async function setup() {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Web", key: "WEB", repos: [] });
    const now = () => new Date(AT);
    const gate = new RefineGate(tracker, now);
    const runs = new InMemoryRunStore(now);
    const chats = new RefineChats(tracker, gate, runs, now);
    const made = await tracker.createTicket(
      "web",
      { title: "Weekly email", body: "Runners forget to look." },
      "andy",
    );
    await tracker.updateTicket(
      "web",
      made.id,
      { fields: { upNextRank: "a0", upNextAt: AT } },
      "andy",
    );
    const stored = async () => (await tracker.getProject("web"))!.refineChat;
    return { tracker, chats, gate, stored, id: made.id };
  }
  const draft = { proposal, runId: "r1", ticketUpdatedAt: AT };
  /** A draft made from the ticket as it is now. */
  const fresh = async (s: Awaited<ReturnType<typeof setup>>, id = s.id) => ({
    ...draft,
    ticketUpdatedAt: (await s.tracker.getTicket("web", id))!.updatedAt,
  });

  it("GivenNoChat_WhenATurnIsRecorded_ThenItIsStoredForThatTicket", async () => {
    const s = await setup();
    const first = await s.chats.recordTurn("web", "t1", null, chat([], 0, "a"), null);
    expect(first).toEqual({ stored: true, draft: null });
    const next = await s.chats.recordTurn("web", "t1", "a", chat([], 5, "b"), draft);
    expect(next).toEqual({ stored: true, draft: { ...draft, draftedAt: AT } });
    expect(await s.stored()).toMatchObject({ ticketId: "t1", chat: { rev: "b" } });
    // A turn with no new proposal keeps the last one.
    const kept = await s.chats.recordTurn("web", "t1", "b", chat([], 6, "c"), null);
    expect(kept.draft).toEqual({ ...draft, draftedAt: AT });
  });

  it("GivenAStaleRevOrAnotherTicketsChat_WhenATurnIsRecorded_ThenNothingIsWritten", async () => {
    const s = await setup();
    await s.chats.recordTurn("web", "t1", null, chat([], 0, "a"), draft);
    expect((await s.chats.recordTurn("web", "t1", "old", chat([]), null)).stored).toBe(false);
    expect((await s.chats.recordTurn("web", "t1", null, chat([]), null)).stored).toBe(false);
    expect(await s.chats.recordTurn("web", "t2", null, chat([]), draft)).toEqual({
      stored: false,
      draft: null,
    });
    expect((await s.chats.recordTurn("web", "t2", "a", chat([]), null)).stored).toBe(false);
    expect(await s.stored()).toMatchObject({ ticketId: "t1", chat: { rev: "a" } });
    // The stored chat changed between the read and the write: dropped, not thrown.
    const update = s.tracker.updateProject.bind(s.tracker);
    vi.spyOn(s.tracker, "updateProject").mockImplementationOnce(async (id, patch) => {
      await update(id, { refineChat: { ticketId: "t1", chat: chat([], 0, "z"), draft: null } });
      return update(id, patch, () => false);
    });
    expect((await s.chats.recordTurn("web", "t1", "a", chat([], 0, "b"), null)).stored).toBe(false);
  });

  it("GivenAChat_WhenItIsRemovedOrCleared_ThenItIsGone", async () => {
    const s = await setup();
    await s.chats.recordTurn("web", "t1", null, chat([], 0, "a"), null);
    expect(await s.chats.recordTurn("web", "t1", "a", null, null)).toEqual({
      stored: true,
      draft: null,
    });
    expect(await s.stored()).toBeNull();
    await s.chats.recordTurn("web", "t1", null, chat([], 0, "a"), draft);
    await s.chats.clear("web", "t2", owner);
    expect(await s.stored()).not.toBeNull();
    await s.chats.clear("web", "t1", owner);
    expect(await s.stored()).toBeNull();
    await expect(s.chats.clear("web", "t1", "agent:r1")).rejects.toThrow();
    await expect(s.chats.clear("nope", "t1", owner)).rejects.toThrow(/not found/);
    await expect(s.chats.recordTurn("nope", "t1", null, null, null)).rejects.toThrow(/not found/);
  });

  it("GivenADraft_WhenApplied_ThenTheGateWritesItOnceAndTheChatGoes", async () => {
    const s = await setup();
    await expect(s.chats.apply("web", s.id, owner)).rejects.toThrow(/no proposal/);
    await s.chats.recordTurn("web", s.id, null, chat([], 0, "a"), await fresh(s));
    await expect(s.chats.apply("web", s.id, "agent:r1")).rejects.toThrow();
    await expect(s.chats.apply("nope", s.id, owner)).rejects.toThrow(/not found/);
    const applied = await s.chats.apply("web", s.id, owner);
    expect(applied).toEqual({
      asked: 0,
      assumed: 1,
      stage: "ready",
      notice: "Recorded 1 assumption(s).",
    });
    expect(await s.stored()).toBeNull();
    const ticket = (await s.tracker.getTicket("web", s.id))!;
    expect(ticket).toMatchObject({ size: "S", type: "feature", stage: "ready" });
    expect(ticket.refineAssumptions.map((a) => a.id)).toEqual(["r1-a1"]);
  });

  it("GivenAnApplyUnderWayOrAFailedOne_ThenASecondIsRefusedAndTheProposalIsKept", async () => {
    const s = await setup();
    await s.chats.recordTurn("web", s.id, null, chat([], 0, "a"), await fresh(s));
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const real = s.gate.applyChat.bind(s.gate);
    const spy = vi.spyOn(s.gate, "applyChat").mockImplementationOnce(async (...args) => {
      await held;
      return real(...args);
    });
    const first = s.chats.apply("web", s.id, owner);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await expect(s.chats.apply("web", s.id, owner)).rejects.toThrow(/being applied/);
    release();
    await first;

    const again = await setup();
    await again.chats.recordTurn("web", again.id, null, chat([], 0, "a"), await fresh(again));
    vi.spyOn(again.gate, "applyChat").mockResolvedValueOnce({ error: "The ticket is gone." });
    await expect(again.chats.apply("web", again.id, owner)).rejects.toThrow(/ticket is gone/);
    expect(await again.stored()).not.toBeNull();
    // A ticket that vanished between the chat and the apply.
    await again.chats.clear("web", again.id, owner);
    await again.chats.recordTurn("web", "gone", null, chat([], 0, "b"), draft);
    await expect(again.chats.apply("web", "gone", owner)).rejects.toThrow(/not found/);
  });

  it("GivenTheTicketChangedSinceTheProposal_WhenApplied_ThenItIsRefusedAndTheProposalKept", async () => {
    const s = await setup();
    await s.chats.recordTurn("web", s.id, null, chat([], 0, "a"), await fresh(s));
    vi.useFakeTimers({ now: new Date("2026-12-01T12:05:00.000Z") });
    await s.tracker.updateTicket("web", s.id, { fields: { title: "Monthly email" } }, "andy");
    vi.useRealTimers();
    await expect(s.chats.apply("web", s.id, owner)).rejects.toThrow(/changed since this proposal/);
    expect((await s.stored())?.draft).not.toBeNull();
    expect((await s.tracker.getTicket("web", s.id))!.title).toBe("Monthly email");
    // A draft stored before the check existed (null) still applies.
    const old = await setup();
    await old.chats.recordTurn("web", old.id, null, chat([], 0, "a"), draft);
    await old.tracker.updateProject("web", {
      refineChat: {
        ...(await old.stored())!,
        draft: { ...draft, draftedAt: AT, ticketUpdatedAt: null },
      },
    });
    expect((await old.chats.apply("web", old.id, owner)).stage).toBe("ready");
  });

  it("GivenTheChatCannotBeRemovedAfterTheApply_ThenTheResultSaysSo", async () => {
    const s = await setup();
    await s.chats.recordTurn("web", s.id, null, chat([], 0, "a"), await fresh(s));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(s.tracker, "updateProject").mockRejectedValueOnce(new Error("store down"));
    const applied = await s.chats.apply("web", s.id, owner);
    expect(applied.stage).toBe("ready");
    expect(applied.notice).toMatch(
      /Recorded 1 assumption[\s\S]*could not be cleared: use Start over/,
    );
    expect(log.mock.calls[0]![0]).toContain("refine chat applied but not removed");
    expect(await s.stored()).not.toBeNull();
    log.mockRestore();
  });
});

/** AI-911: answers as one message, and every gap answered with its recommendation. */
describe("refineChatReply", () => {
  it("numbers each answered gap by its place and appends the note", () => {
    expect(refineChatReply(["A?", "B?"], ["", " yes "], " more ")).toBe(
      "2. B?\nAnswer: yes\n\nmore",
    );
  });
  it("is empty with nothing answered and no note", () => {
    expect(refineChatReply(["A?"], [], "")).toBe("");
  });
});

describe("recommendedRefineReply", () => {
  it("answers every gap with its default", () => {
    expect(
      recommendedRefineReply([
        { question: "A?", assumption: "Use X." },
        { question: "B?", assumption: "Skip Y." },
      ]),
    ).toBe("1. A?\nAnswer: Use X.\n\n2. B?\nAnswer: Skip Y.");
  });
  it("fits six gaps with the longest questions and defaults in one message", () => {
    const longest = Array.from({ length: REFINE_CHAT_LIMITS.gaps }, (_, i) => ({
      question: `${i}${"q".repeat(REFINE_CHAT_LIMITS.question - 1)}`,
      assumption: "a".repeat(REFINE_CHAT_LIMITS.assumption),
    }));
    const reply = recommendedRefineReply(longest)!;
    expect(reply.length).toBeLessThanOrEqual(REFINE_CHAT_LIMITS.message);
    expect(reply).toContain(`1. 0${"q".repeat(REPLY_QUESTION_CHARS - 2)}…\nAnswer: a`);
  });
  it("is null with no gaps", () => {
    expect(recommendedRefineReply([])).toBeNull();
  });
});
