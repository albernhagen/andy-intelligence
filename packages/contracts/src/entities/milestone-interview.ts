import { z } from "zod";
import { BriefChat, BriefChatStatus } from "./brief-chat";
import { Id, Timestamp } from "./common";
import { BreakdownOverview, BreakdownQuestion, DraftedTicket } from "./epic-breakdown";
import { IDEATE_LIMITS } from "./ideate";
import { MilestoneId } from "./milestone";
import { SETTLED_ANSWERS_MAX, SettledAnswer } from "./question-format";
import { siblingDependencyIssues } from "./sibling-dependencies";

/**
 * Milestone interview (AI-434, ADR-0181): Claude interviews Andy about an approved milestone, a
 * round at a time, and hands back the milestone's spec so far, its open questions and the epics
 * and stories it proposes, through the `propose_breakdown` tool. Each turn is a paid Claude API
 * call through the chat gateway (ADR-0171). The conversation and the proposal are stored on the
 * project as a draft, one interview per project at a time, and create nothing: turning the draft
 * into tickets is Andy's accept (AI-452, ADR-0182). Reply and proposal text are untrusted model output.
 */

export const MILESTONE_INTERVIEW_LIMITS = {
  /** One message from Andy: his answers to a round's questions. */
  message: 4_000,
  /** One stored reply. */
  reply: 8_000,
  /** Andy's messages in one interview; then he starts over (ADR-0028). */
  rounds: 20,
  /** Characters across the stored conversation; then he starts over. */
  chars: 100_000,
  /** Spend across one interview, micro-USD ($5), below the daily cap. */
  maxMicroUsd: 5_000_000,
  /** One turn's output cap: a short reply and the whole proposal (the gateway's most). */
  maxOutputTokens: 16_000,
  /** The brief's characters a turn sends; a longer brief is cut there and Claude is told. */
  brief: 60_000,
  summary: 2_000,
  /** The milestone's spec so far, markdown. */
  spec: 8_000,
  /**
   * Open decisions Claude may ask in one round (AI-485: was 5 plain lines), each required or
   * optional with options and a recommendation, the epic breakdown's question (AI-481).
   */
  questions: 10,
  question: 500,
  /** One answer Andy gives to one question (AI-485). */
  answer: 1_000,
  /** Epics one proposal may hold. */
  epics: 6,
  /** Stories under one proposed epic. */
  stories: 6,
  /** Existing epics of the milestone a turn names to Claude. */
  existingEpics: 20,
} as const;

const L = MILESTONE_INTERVIEW_LIMITS;
const text = (max: number) => z.string().trim().min(1).max(max);

/** One proposed epic and its stories. A story's `blockedBy` indexes its siblings under this epic. */
export const MilestoneInterviewEpic = z
  .strictObject({
    title: text(IDEATE_LIMITS.title),
    /** One sentence: what is true when the epic is done (ADR-0108). */
    outcome: text(IDEATE_LIMITS.outcome),
    body: text(IDEATE_LIMITS.body),
    acceptanceCriteria: z.array(text(IDEATE_LIMITS.criterion)).min(1).max(IDEATE_LIMITS.criteria),
    stories: z.array(DraftedTicket).min(1).max(L.stories),
  })
  .superRefine((epic, ctx) => {
    for (const message of siblingDependencyIssues(epic.stories)) {
      ctx.addIssue({ code: "custom", path: ["stories"], message });
    }
  });
export type MilestoneInterviewEpic = z.infer<typeof MilestoneInterviewEpic>;

/**
 * An open decision Claude asks Andy (AI-485, ADR-0191): the epic breakdown's question (AI-481),
 * required or optional, with options, their consequences and Claude's pick, which the proposal
 * already uses. Answering the last required one redrafts with every answer so far.
 */
export const MilestoneInterviewQuestion = BreakdownQuestion;
export type MilestoneInterviewQuestion = BreakdownQuestion;

const LEGACY_DEFAULT = "Keep the default";

/**
 * A plain question line stored before AI-485, read as an optional question whose answers are
 * "keep the default" or Andy's own words, so an interview under way at the upgrade keeps it.
 * Stored as it was (the stored schema allows both), converted where it is read.
 */
export function asInterviewQuestion(
  q: MilestoneInterviewQuestion | string,
): MilestoneInterviewQuestion {
  if (typeof q !== "string") return q;
  return {
    question: q,
    required: false,
    context: "Asked before questions had options: answer in your own words, or keep the default.",
    options: [
      { label: LEGACY_DEFAULT, consequence: "The proposal keeps Claude's default." },
      { label: "Something else", consequence: "Type your answer; Claude redrafts with it." },
    ],
    recommendation: { answer: LEGACY_DEFAULT, reason: "The default Claude named in the question." },
  };
}

const proposalFields = {
  /**
   * AI-637: the milestone at a glance, read before any epic: what is true when it is done, why it
   * matters now, how the epics get there. Older drafts have none; the web then leads with `summary`.
   */
  overview: BreakdownOverview.optional(),
  summary: text(L.summary),
  spec: text(L.spec),
  epics: z.array(MilestoneInterviewEpic).max(L.epics),
};

/**
 * `propose_breakdown`'s input: the whole proposal, every round. Early rounds may hold no epics.
 * `questions`: what Claude still needs from Andy (AI-485: each a decision with options, required
 * or optional); empty when the proposal is ready to accept.
 */
export const MilestoneInterviewProposalInput = z
  .strictObject({
    ...proposalFields,
    questions: z.array(MilestoneInterviewQuestion).max(L.questions),
  })
  .refine((p) => new Set(p.questions.map((q) => q.question)).size === p.questions.length, {
    // Answers are matched to questions by their line.
    path: ["questions"],
    message: "each question must be asked once",
  });

/** The proposal as stored: `MilestoneInterviewProposalInput`, plus plain question lines from before AI-485. */
export const MilestoneInterviewProposal = z.strictObject({
  ...proposalFields,
  questions: z.array(z.union([MilestoneInterviewQuestion, text(L.question)])).max(L.questions),
});
export type MilestoneInterviewProposal = z.infer<typeof MilestoneInterviewProposal>;

/** Andy's answer to one of the draft's questions (AI-485), kept until the next turn sends it. */
export const MilestoneInterviewAnswer = z.object({
  /** The question line it answers, as the draft asks it. */
  question: text(L.question),
  answer: text(L.answer),
  answeredAt: Timestamp,
  /** Where he answered: `AnsweredVia` (defined in ./index, which imports this file). */
  answeredVia: z.enum(["ui", "mcp"]),
});
export type MilestoneInterviewAnswer = z.infer<typeof MilestoneInterviewAnswer>;

/** The proposal as stored. */
export const MilestoneInterviewDraft = z.object({
  proposal: MilestoneInterviewProposal,
  /** The chat run that handed it back. */
  runId: z.string().min(1),
  draftedAt: Timestamp,
  /**
   * AI-485: Andy's answers to this draft's questions, one per question. The next turn sends them
   * to Claude; answering the last required one starts that turn. Older drafts: none.
   */
  answers: z.array(MilestoneInterviewAnswer).max(L.questions).default([]),
  /**
   * AI-576: answers earlier drafts' questions got, which the turns since sent to Claude. Accepting
   * stores them, with this draft's own answers, on the milestone for its epic breakdowns.
   */
  settled: z.array(SettledAnswer).max(SETTLED_ANSWERS_MAX).default([]),
});
export type MilestoneInterviewDraft = z.infer<typeof MilestoneInterviewDraft>;

/** The milestone's spec and settled answers before an accept wrote the proposal's (AI-758). */
export const MilestoneBeforeAccept = z.object({
  spec: z.string().nullable(),
  settled: z.array(SettledAnswer).max(SETTLED_ANSWERS_MAX).nullable(),
});
export type MilestoneBeforeAccept = z.infer<typeof MilestoneBeforeAccept>;

/**
 * An accept under way or stopped part way (AI-452, ADR-0182): who started it and when, the lease
 * that keeps a second accept out while one runs, and every ticket created so far, in the
 * proposal's order (each epic, then its stories), so accepting again carries on from the next.
 */
export const MilestoneInterviewAccept = z.object({
  /** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
  by: z.string().regex(/^(andy|system|autopilot|agent:.+|user:.+)$/),
  startedAt: Timestamp,
  /** Until when the running accept holds the interview; null: none runs (it stopped part way). */
  leaseUntil: Timestamp.nullable(),
  ticketIds: z.array(Id).max(L.epics * (L.stories + 1)),
  /** AI-758: the milestone as it was when the accept started, for Undo of Autopilot's accept. */
  milestoneBefore: MilestoneBeforeAccept.nullish(),
  /** AI-758: the Autopilot action that started it, so its Undo finds this accept's copy. */
  actionId: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .nullish(),
  /**
   * AI-893: when Andy's accept was queued for the background; null once a callback takes it.
   * A queued accept counts as running for a few minutes, so the page shows progress.
   */
  queuedAt: Timestamp.nullish(),
});
export type MilestoneInterviewAccept = z.infer<typeof MilestoneInterviewAccept>;

/** The project's one interview: which milestone, the conversation (the brief chat's shape), the draft. */
export const MilestoneInterview = z.object({
  milestoneId: MilestoneId,
  chat: BriefChat,
  draft: MilestoneInterviewDraft.nullable().default(null),
  /** Set from the moment Andy accepts until every ticket exists; then the interview is removed. */
  accept: MilestoneInterviewAccept.nullable().default(null),
});
export type MilestoneInterview = z.infer<typeof MilestoneInterview>;

/** `POST …/milestones/:id/interview`: one message from Andy. */
export const MilestoneInterviewTurnRequest = z.strictObject({
  message: text(L.message),
});
export type MilestoneInterviewTurnRequest = z.infer<typeof MilestoneInterviewTurnRequest>;

/** `GET …/milestones/:id/interview`: this milestone's interview and whether chat is on. */
export const MilestoneInterviewView = z.object({
  status: BriefChatStatus,
  /** This milestone's conversation; null: none yet. */
  chat: BriefChat.nullable(),
  draft: MilestoneInterviewDraft.nullable(),
  /** Another milestone's interview is under way in this project (one at a time); else null. */
  busyWith: z.object({ milestoneId: MilestoneId, name: z.string() }).nullable(),
  /**
   * An accept that started and hasn't finished (AI-452): how many of the proposal's tickets
   * exist, and whether it is running now. Not running: accept again to create the rest.
   */
  accepting: z
    .object({
      created: z.number().int().min(0),
      total: z.number().int().min(0),
      running: z.boolean(),
    })
    .nullable()
    .default(null),
});
export type MilestoneInterviewView = z.infer<typeof MilestoneInterviewView>;

/** A finished turn: the reply, the stored conversation and the proposal it left. */
export const MilestoneInterviewTurnResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("done"),
    reply: z.string(),
    stop: z.enum(["end", "max_tokens", "paused", "refused"]),
    chat: BriefChat,
    draft: MilestoneInterviewDraft.nullable(),
    /** Why the proposal didn't change this turn (it failed its check); null otherwise. */
    draftProblem: z.string().nullable(),
  }),
  /** Chat is off (provider switch or no key). */
  z.object({ kind: z.literal("off"), reason: z.string() }),
  /** The turn failed (refused reservation, provider error); the message wasn't stored. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type MilestoneInterviewTurnResult = z.infer<typeof MilestoneInterviewTurnResult>;

/**
 * `POST …/milestones/:id/interview/answers` (AI-485): Andy answers one of the draft's questions.
 * `runId` names the draft he read; a newer draft refuses the answer. MCP may leave it out.
 */
export const MilestoneInterviewAnswerRequest = z.strictObject({
  runId: z.string().min(1).max(200).optional(),
  /** The question's 0-based place in the draft's `questions`. */
  question: z
    .number()
    .int()
    .min(0)
    .max(L.questions - 1),
  answer: text(L.answer),
  /**
   * AI-863: false stores the answer only and reports `due`; the caller starts the redraft itself
   * (the web streams it as an interview turn). Left out or true: a due redraft runs inline (MCP).
   */
  redraft: z.boolean().optional(),
});
export type MilestoneInterviewAnswerRequest = z.infer<typeof MilestoneInterviewAnswerRequest>;

/**
 * An answer recorded: the draft with it, and, when it settled the last required question (or the
 * last one, with none required), the redraft turn it started: done, off or failed. Null: no
 * redraft due yet, or the request asked for none (`redraft: false`). `due` (AI-863): this answer
 * made a redraft due, whether or not it ran here.
 */
export const MilestoneInterviewAnswerResult = z.object({
  draft: MilestoneInterviewDraft,
  redraft: MilestoneInterviewTurnResult.nullable(),
  due: z.boolean(),
});
export type MilestoneInterviewAnswerResult = z.infer<typeof MilestoneInterviewAnswerResult>;

/** A milestone interview whose draft has questions waiting for Andy (AI-485), for Needs-you. */
export const WaitingMilestoneInterview = z.object({
  projectId: Id,
  projectKey: z.string(),
  milestoneId: MilestoneId,
  milestoneName: z.string(),
  /** Questions unanswered, and how many of them are required; 0: the draft is ready to accept (AI-546). */
  open: z.number().int().min(0),
  requiredOpen: z.number().int().min(0),
  /** AI-758: what Autopilot's rule reads: when the draft was handed back, its epics, answers given. */
  draftedAt: Timestamp,
  epics: z.number().int().min(0),
  answered: z.number().int().min(0),
});
export type WaitingMilestoneInterview = z.infer<typeof WaitingMilestoneInterview>;

/** One server-sent event of a streamed turn: text as it comes, then the result. */
export const MilestoneInterviewStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("result"), result: MilestoneInterviewTurnResult }),
  /** Refused after the stream opened (e.g. another turn is running). */
  z.object({ type: z.literal("error"), error: z.string() }),
]);
export type MilestoneInterviewStreamEvent = z.infer<typeof MilestoneInterviewStreamEvent>;

/** One created ticket, as an accept names it. */
const Created = z.object({ id: Id, key: z.string(), title: z.string() });

/** `POST …/milestones/:id/interview/accept`: the epics now on the milestone, each with its stories. */
export const MilestoneInterviewAcceptResult = z.object({
  /** Empty when `queued`: the tickets are created in the background. */
  epics: z.array(Created.extend({ stories: z.array(Created) })),
  /**
   * AI-893: true when the accept was claimed and queued, so the call returned before any ticket
   * exists; the interview's `accepting` shows the progress.
   */
  queued: z.boolean().default(false),
});
export type MilestoneInterviewAcceptResult = z.infer<typeof MilestoneInterviewAcceptResult>;

/**
 * The interview Autopilot last accepted, kept for its Undo (AI-758, ADR-0269): accepting removes
 * the interview, so the accept that Autopilot makes moves it here in the same write instead. Undo
 * puts it back as `milestoneInterview` and the milestone's spec and settled answers as they were.
 * One per project: the next Autopilot accept replaces it, any later accept of the same milestone
 * drops it (its Undo would restore a stale spec), and Undo without it is refused.
 */
export const AutopilotInterviewCopy = z.object({
  /** The interview as accepted; `accept.ticketIds` names every ticket the accept created. */
  interview: MilestoneInterview,
  /** The milestone's spec and settled answers before the accept wrote the proposal's. */
  before: MilestoneBeforeAccept,
  acceptedAt: Timestamp,
});
export type AutopilotInterviewCopy = z.infer<typeof AutopilotInterviewCopy>;

/** Spread into `Project`: null until Andy's first message, and again once he starts over. */
export const projectMilestoneInterviewFields = {
  milestoneInterview: MilestoneInterview.nullable().default(null),
  /** AI-758: the interview Autopilot last accepted, for its Undo; null when none. */
  autopilotInterview: AutopilotInterviewCopy.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectMilestoneInterviewPatch = {
  milestoneInterview: MilestoneInterview.nullable().optional(),
  autopilotInterview: AutopilotInterviewCopy.nullable().optional(),
};

/** The JSON Schema of `propose_breakdown`'s input, for the model (checked again with the Zod schema). */
export function milestoneInterviewProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(MilestoneInterviewProposalInput, {
    io: "input",
  });
  delete schema.$schema;
  // AI-637: a new proposal must lead with its overview; only stored (older) drafts may lack one.
  const required = (schema.required as string[] | undefined) ?? [];
  schema.required = ["overview", ...required.filter((k) => k !== "overview")];
  return schema;
}

/** Tickets an accept of `proposal` creates: its epics and their stories (AI-452). */
export function milestoneInterviewTicketCount(proposal: MilestoneInterviewProposal): number {
  return proposal.epics.length + milestoneInterviewStoryCount(proposal);
}

/** Stories a proposal holds in all; at most `epics × stories`, within one breakdown's size each. */
export function milestoneInterviewStoryCount(proposal: MilestoneInterviewProposal): number {
  return proposal.epics.reduce((n, e) => n + e.stories.length, 0);
}

/**
 * The draft's questions with their answers (AI-485), in order: unanswered ones are open. A
 * question is matched to its answer by its line.
 */
export function milestoneInterviewQuestions(
  draft: Pick<MilestoneInterviewDraft, "proposal" | "answers">,
) {
  return draft.proposal.questions.map(asInterviewQuestion).map((q) => ({
    ...q,
    answer: draft.answers.find((a) => a.question === q.question) ?? null,
  }));
}

/**
 * Whether answering the question at `index` settles the draft's last open decision, so a redraft
 * with the answers is due (AI-485; the epic breakdown's rule, AI-481): no required question is
 * open and either this one was required or none is open at all. Optional answers given first ride
 * along with the last required one; an all-optional draft waits for all of them.
 */
export function milestoneInterviewRedraftDue(
  draft: Pick<MilestoneInterviewDraft, "proposal" | "answers">,
  index: number,
): boolean {
  const asked = milestoneInterviewQuestions(draft);
  const self = asked[index];
  if (!self?.answer) return false;
  if (asked.some((q) => q.required && !q.answer)) return false;
  return self.required || asked.every((q) => q.answer);
}
