import { z } from "zod";
import { BriefChat, BriefChatStatus } from "./brief-chat";
import { Id, Timestamp } from "./common";
import { DraftedTicket } from "./epic-breakdown";
import { IDEATE_LIMITS } from "./ideate";
import { MilestoneId } from "./milestone";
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
  /** Questions Claude may leave open in one round. */
  questions: 5,
  question: 500,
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

/** `propose_breakdown`'s input: the whole proposal, every round. Early rounds may hold no epics. */
export const MilestoneInterviewProposal = z.strictObject({
  summary: text(L.summary),
  spec: text(L.spec),
  /** What Claude still needs from Andy; empty when the proposal is ready to accept. */
  questions: z.array(text(L.question)).max(L.questions),
  epics: z.array(MilestoneInterviewEpic).max(L.epics),
});
export type MilestoneInterviewProposal = z.infer<typeof MilestoneInterviewProposal>;

/** The proposal as stored. */
export const MilestoneInterviewDraft = z.object({
  proposal: MilestoneInterviewProposal,
  /** The chat run that handed it back. */
  runId: z.string().min(1),
  draftedAt: Timestamp,
});
export type MilestoneInterviewDraft = z.infer<typeof MilestoneInterviewDraft>;

/**
 * An accept under way or stopped part way (AI-452, ADR-0182): who started it and when, the lease
 * that keeps a second accept out while one runs, and every ticket created so far, in the
 * proposal's order (each epic, then its stories), so accepting again carries on from the next.
 */
export const MilestoneInterviewAccept = z.object({
  /** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
  by: z.string().regex(/^(andy|system|agent:.+|user:.+)$/),
  startedAt: Timestamp,
  /** Until when the running accept holds the interview; null: none runs (it stopped part way). */
  leaseUntil: Timestamp.nullable(),
  ticketIds: z.array(Id).max(L.epics * (L.stories + 1)),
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
  epics: z.array(Created.extend({ stories: z.array(Created) })),
});
export type MilestoneInterviewAcceptResult = z.infer<typeof MilestoneInterviewAcceptResult>;

/** Spread into `Project`: null until Andy's first message, and again once he starts over. */
export const projectMilestoneInterviewFields = {
  milestoneInterview: MilestoneInterview.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectMilestoneInterviewPatch = {
  milestoneInterview: MilestoneInterview.nullable().optional(),
};

/** The JSON Schema of `propose_breakdown`'s input, for the model (checked again with the Zod schema). */
export function milestoneInterviewProposalJsonSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = z.toJSONSchema(MilestoneInterviewProposal, {
    io: "input",
  });
  delete schema.$schema;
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
