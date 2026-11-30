import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Brief drafting (AI-412, ADR-0167): Andy's raw notes (ideas, links, pasted docs) in; a
 * `draft-brief` agent task reads them, the repo and pages on the hosts his notes link, and
 * returns a draft of every brief answer, a longer research summary, what it read and questions
 * for him. The draft fills the brief form; Andy edits it, can redraft with feedback, and submits
 * the brief as before. `platform/procedures/draft-brief.schema.json` is the agent's copy of
 * BriefDraftOutput; this schema is the check. All draft text is untrusted agent text.
 */

export const BRIEF_DRAFT_LIMITS = {
  /** Andy's notes: long lists of ideas and pasted docs fit; the prompt cap is 100,000. */
  notes: 60_000,
  feedback: 4000,
  answer: 2000,
  listItem: 300,
  listItems: 10,
  research: 20_000,
  sources: 30,
  source: 500,
  questions: 10,
  question: 500,
  /** Hosts the agent may fetch: those of links in the notes, first ones first (ADR-0028). */
  fetchHosts: 20,
} as const;

const L = BRIEF_DRAFT_LIMITS;
const text = (max: number) => z.string().trim().min(1).max(max);
/** An answer the agent couldn't settle is empty: the form then asks Andy for it. */
const Answer = z.string().trim().max(L.answer);
const List = z.array(text(L.listItem)).max(L.listItems);

export const BriefDraftAnswers = z.strictObject({
  idea: Answer,
  problem: Answer,
  users: Answer,
  business: Answer,
  vision: Answer,
  goals: List,
  nonGoals: List,
  stack: Answer,
  cloud: Answer,
  environments: Answer,
  constraints: Answer,
  qualityBar: Answer,
  design: Answer,
  openQuestions: List,
});
export type BriefDraftAnswers = z.infer<typeof BriefDraftAnswers>;

export const BriefDraftSource = z.strictObject({
  /** A link from the notes, a repo path, or "notes". */
  ref: text(L.source),
  read: z.boolean(),
  /** What it gave the brief, or why it couldn't be read. */
  note: text(L.source),
});
export type BriefDraftSource = z.infer<typeof BriefDraftSource>;

export const BriefDraftOutput = z.strictObject({
  answers: BriefDraftAnswers,
  /** Markdown: everything the notes and sources said that the brief's caps leave out. */
  research: text(L.research),
  sources: z.array(BriefDraftSource).max(L.sources),
  /** What the agent needs Andy to decide; shown beside the draft. */
  questions: z.array(text(L.question)).max(L.questions),
});
export type BriefDraftOutput = z.infer<typeof BriefDraftOutput>;

/** `POST …/brief/draft`: start a draft-brief task. Feedback redrafts the stored draft. */
export const BriefDraftTaskRequest = z.strictObject({
  notes: text(L.notes),
  feedback: text(L.feedback).optional(),
});
export type BriefDraftTaskRequest = z.infer<typeof BriefDraftTaskRequest>;

/** The latest draft, stored on the project until a brief PR is opened with it. */
export const BriefDraft = z.object({
  output: BriefDraftOutput,
  runId: z.string().min(1),
  draftedAt: Timestamp,
});
export type BriefDraft = z.infer<typeof BriefDraft>;

/** Spread into `Project`: null until a draft-brief task records one. */
export const projectBriefDraftFields = {
  briefDraft: BriefDraft.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectBriefDraftPatch = {
  briefDraft: BriefDraft.nullable().optional(),
};

const HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const INTERNAL = /\.(internal|local|localhost|localdomain|lan|home\.arpa|intranet|corp)$/;
export const FetchHost = z
  .string()
  .max(253)
  .regex(HOST)
  .refine((h) => !INTERNAL.test(h), "internal host");

/** Spread into `Run`: a draft-brief task's fetchable hosts; empty for other steps. */
export const runFetchHostFields = {
  fetchHosts: z.array(FetchHost).max(L.fetchHosts).default([]),
};

/**
 * The hosts of `http(s)` links in Andy's notes, lowercased, de-duplicated, first seen first,
 * at most `fetchHosts`. IP addresses, single labels and internal suffixes are left out, so the
 * agent can reach only public names Andy wrote down.
 */
export function fetchHostsOf(notes: string): string[] {
  const hosts: string[] = [];
  for (const m of notes.matchAll(/https?:\/\/([^\s/?#"'<>)\]]+)/gi)) {
    let host = m[1]!.toLowerCase();
    if (host.includes("@")) continue;
    host = host.replace(/:\d+$/, "").replace(/\.$/, "");
    if (!FetchHost.safeParse(host).success || hosts.includes(host)) continue;
    hosts.push(host);
    if (hosts.length >= L.fetchHosts) break;
  }
  return hosts;
}
