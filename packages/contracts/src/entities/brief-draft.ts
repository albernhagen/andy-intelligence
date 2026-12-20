import { z } from "zod";
import { Timestamp } from "./common";
import {
  DRAFT_QUESTION_LIMITS,
  DraftAnswer,
  DraftQuestion,
  SETTLED_ANSWERS_MAX,
  SettledAnswer,
} from "./question-format";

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
  listItem: 500,
  listItems: 15,
  research: 20_000,
  sources: 30,
  source: 500,
  questions: 10,
  question: 500,
  /**
   * Hosts the agent may fetch: those Andy links in his notes, his answers and discovery, first
   * ones first (ADR-0028). Fits a long list of links; past it, the rest aren't opened.
   */
  fetchHosts: 50,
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
  /** Ideas for after version one (AI-937); optional so drafts from before it still parse. */
  futureIdeas: List.optional(),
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
  /**
   * What the agent needs Andy to decide (AI-502, ADR-0198): open decisions in the draft question
   * format, each required or optional; the draft already uses each recommendation.
   */
  questions: z.array(DraftQuestion).max(L.questions),
});
export type BriefDraftOutput = z.infer<typeof BriefDraftOutput>;

/** `POST …/brief/draft`: start a draft-brief task. Feedback redrafts the stored draft. */
export const BriefDraftTaskRequest = z.strictObject({
  notes: text(L.notes),
  feedback: text(L.feedback).optional(),
});
export type BriefDraftTaskRequest = z.infer<typeof BriefDraftTaskRequest>;

/**
 * A stored draft's output. Drafts stored before AI-502 hold one-line string questions, which
 * Andy can't answer as decisions: they read back as no questions (the draft's answers and
 * research stand; a redraft asks again in the new format).
 */
const StoredBriefDraftOutput = BriefDraftOutput.extend({
  questions: z.preprocess(
    (v) => (Array.isArray(v) ? v.filter((q) => typeof q !== "string") : v),
    BriefDraftOutput.shape.questions,
  ),
});

/** The latest draft, stored on the project until a brief PR is opened with it. */
export const BriefDraft = z.object({
  output: StoredBriefDraftOutput,
  runId: z.string().min(1),
  /** Also the stamp an answer names (`DraftAnswerRequest.draftedAt`): a redraft changes it. */
  draftedAt: Timestamp,
  /**
   * AI-502: Andy's answers to `output.questions`, by index, one per question at most. Answering
   * the last required one redrafts the brief with them. The default keeps older drafts.
   */
  answers: z.array(DraftAnswer).max(DRAFT_QUESTION_LIMITS.questions).default([]),
  /** AI-559: answers from earlier drafts, which every redraft's prompt carries. */
  settled: z.array(SettledAnswer).max(SETTLED_ANSWERS_MAX).default([]),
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

/** File extensions that look like a TLD in bare text ("brief.md", "next.js"): never a host. */
const FILE_LIKE = new Set(
  "md mdx txt json yml yaml toml ini cfg conf ts tsx js jsx mjs cjs vue svelte py pyc ipynb go rs rb php java kt kts gradle cs c h cpp swift dart tf sh bat ps1 css scss html htm xml svg png jpg jpeg gif webp mp3 mp4 mov wav pdf doc docx xls xlsx ppt pptx csv tsv lock env log sql zip tar gz bak tmp exe dll bin".split(
    " ",
  ),
);

/**
 * The hosts Andy links in his own text (notes, his answers and feedback, discovery), lowercased,
 * de-duplicated, first seen first, at most `fetchHosts`: `http(s)://` links, and bare names such
 * as `www.example.com` or `example.com/page` (AI-415). IP addresses, single labels, internal
 * suffixes, e-mail domains and file names ("brief.md") are left out, so the agent can reach only
 * public names Andy wrote down.
 */
export function fetchHostsOf(...texts: (string | null | undefined)[]): string[] {
  return linkedHostsOf(...texts).slice(0, L.fetchHosts);
}

/**
 * Every host `fetchHostsOf` would take, uncapped: `http(s)://` links from all texts first, then
 * bare names, so loose names can't push a real link past the cap. The web shows how many fall
 * past it (AI-419).
 */
export function linkedHostsOf(...texts: (string | null | undefined)[]): string[] {
  const hosts: string[] = [];
  const add = (raw: string, bare: boolean) => {
    if (raw.includes("@")) return;
    const host = raw.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    if (bare && FILE_LIKE.has(host.slice(host.lastIndexOf(".") + 1))) return;
    if (FetchHost.safeParse(host).success && !hosts.includes(host)) hosts.push(host);
  };
  const link = /https?:\/\/([^\s/?#"'<>)\]]+)/gi;
  const bareName = /(?<![\w.@/:-])((?:[a-z0-9-]+\.)+[a-z]{2,63})(?![\w@-])/gi;
  for (const text of texts) for (const m of (text ?? "").matchAll(link)) add(m[1]!, false);
  for (const text of texts) {
    // Whole links are blanked first, so their hosts and paths aren't read again as bare names.
    const rest = (text ?? "").replace(/https?:\/\/[^\s<>"'`]+/gi, " ");
    for (const m of rest.matchAll(bareName)) add(m[1]!, true);
  }
  return hosts;
}
