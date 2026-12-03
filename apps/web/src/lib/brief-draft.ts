import {
  BRIEF_ANSWER_CHARS,
  BRIEF_LIST_ITEM_CHARS,
  BRIEF_LIST_ITEMS,
  BriefAnswers,
  type BriefDraftAnswers,
  type BriefFound,
} from "@andy/contracts";
import { briefSectionWords } from "@andy/domain";

/**
 * The brief form's model (AI-373): the onboarding interview's answers (`onboard.md`, the same
 * `BriefAnswers` MCP `submit_brief` takes) asked as four short pages. Lists are typed one item
 * per line. The draft is kept in this browser as Andy types (a per-viewer convenience), so
 * "Save and finish later" loses nothing; the brief itself is stored only when it is submitted.
 */

export type BriefDraft = Record<DraftField, string>;

export type DraftField =
  | "idea"
  | "problem"
  | "users"
  | "business"
  | "vision"
  | "goals"
  | "nonGoals"
  | "stack"
  | "cloud"
  | "environments"
  | "constraints"
  | "qualityBar"
  | "design"
  | "openQuestions";

export interface DraftQuestion {
  field: DraftField;
  label: string;
  placeholder: string;
  optional?: boolean;
  /** Typed one item per line. */
  list?: boolean;
}

export interface BriefPage {
  title: string;
  questions: DraftQuestion[];
}

export const BRIEF_PAGES: readonly BriefPage[] = [
  {
    title: "What are you building, and for whom?",
    questions: [
      { field: "idea", label: "The idea", placeholder: "In a sentence or two" },
      { field: "problem", label: "The problem it solves", placeholder: "What hurts today" },
      { field: "users", label: "Who uses it", placeholder: "Me first, then…" },
      { field: "business", label: "Business", placeholder: "Revenue intent, or none" },
    ],
  },
  {
    title: "What is true when version one is done?",
    questions: [
      { field: "vision", label: "Vision", placeholder: "What a good day with it looks like" },
      {
        field: "goals",
        label: "Goals, most important first",
        placeholder: "One per line",
        list: true,
      },
      {
        field: "nonGoals",
        label: "Non-goals",
        placeholder: "Optional: one per line",
        optional: true,
        list: true,
      },
    ],
  },
  {
    title: "How should it be built?",
    questions: [
      { field: "stack", label: "Stack", placeholder: "Languages, frameworks" },
      { field: "cloud", label: "Cloud", placeholder: "Where it runs" },
      { field: "environments", label: "Environments", placeholder: "Dev, prod…" },
      { field: "qualityBar", label: "Quality bar", placeholder: "Tests, reviews, uptime" },
      {
        field: "design",
        label: "Design",
        placeholder: "Optional: direction, or where the design file lives",
        optional: true,
      },
    ],
  },
  {
    title: "Anything it must not do or cost?",
    questions: [
      {
        field: "constraints",
        label: "Constraints",
        placeholder: "Limits, budget, things to avoid",
      },
      {
        field: "openQuestions",
        label: "Open questions",
        placeholder: "Optional: one per line",
        optional: true,
        list: true,
      },
    ],
  },
];

export const EMPTY_DRAFT: BriefDraft = {
  idea: "",
  problem: "",
  users: "",
  business: "",
  vision: "",
  goals: "",
  nonGoals: "",
  stack: "",
  cloud: "",
  environments: "",
  constraints: "",
  qualityBar: "",
  design: "",
  openQuestions: "",
};

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** The questions on a page still unanswered (optional ones never are). */
export function missingOn(page: BriefPage, draft: BriefDraft): DraftQuestion[] {
  return page.questions.filter((q) => !q.optional && draft[q.field].trim() === "");
}

export interface SectionWords {
  title: string;
  words: number;
  maxWords: number;
}

/**
 * Each answer's section with its words and cap, counted as the submit check counts them
 * (AI-419), so the form shows an over-cap section while Andy types, not when he proposes.
 */
export function sectionWordsOf(draft: BriefDraft): Record<DraftField, SectionWords> {
  const answers = {
    projectName: "",
    ...draft,
    goals: lines(draft.goals),
    nonGoals: lines(draft.nonGoals),
    openQuestions: lines(draft.openQuestions),
    design: draft.design.trim() ? draft.design : undefined,
  } as BriefAnswers;
  const out = {} as Record<DraftField, SectionWords>;
  for (const { title, words, maxWords, fields } of briefSectionWords(answers)) {
    for (const f of fields) out[f as DraftField] = { title, words, maxWords };
  }
  return out;
}

/**
 * Why one answer can't be submitted as typed (AI-419): too many list items, an item or an answer
 * too long, or its section over its word cap. Null when it fits. Shown under the field.
 */
export function fieldProblem(q: DraftQuestion, draft: BriefDraft): string | null {
  const text = draft[q.field];
  if (q.list) {
    const items = lines(text);
    if (items.length > BRIEF_LIST_ITEMS) {
      return `${items.length} items; at most ${BRIEF_LIST_ITEMS}, one per line.`;
    }
    const long = items.findIndex((i) => i.length > BRIEF_LIST_ITEM_CHARS);
    if (long >= 0) {
      return `Line ${long + 1} is ${items[long]!.length} characters; at most ${BRIEF_LIST_ITEM_CHARS}.`;
    }
  } else if (text.trim().length > BRIEF_ANSWER_CHARS) {
    return `${text.trim().length} characters; at most ${BRIEF_ANSWER_CHARS}.`;
  }
  const w = sectionWordsOf(draft)[q.field];
  if (w.words > w.maxWords) {
    return `${w.title} is ${w.words} words; cut ${w.words - w.maxWords} to fit its cap of ${w.maxWords}. Detail can go in the research file.`;
  }
  return null;
}

/** The answers MCP `submit_brief` takes, checked by the same schema; null while incomplete. */
export function toAnswers(projectName: string, draft: BriefDraft): BriefAnswers | null {
  const parsed = BriefAnswers.safeParse({
    projectName,
    idea: draft.idea,
    problem: draft.problem,
    users: draft.users,
    business: draft.business,
    vision: draft.vision,
    goals: lines(draft.goals),
    nonGoals: lines(draft.nonGoals),
    stack: draft.stack,
    cloud: draft.cloud,
    environments: draft.environments,
    constraints: draft.constraints,
    qualityBar: draft.qualityBar,
    ...(draft.design.trim() ? { design: draft.design } : {}),
    openQuestions: lines(draft.openQuestions),
  });
  return parsed.success ? parsed.data : null;
}

const key = (projectId: string) => `brief-draft:${projectId}`;

/** The saved draft, or null. Storage can be missing or blocked: then nothing is remembered. */
export function loadDraft(projectId: string): BriefDraft | null {
  try {
    const raw = localStorage.getItem(key(projectId));
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<BriefDraft>;
    return { ...EMPTY_DRAFT, ...pickStrings(data) };
  } catch {
    return null;
  }
}

export function saveDraft(projectId: string, draft: BriefDraft): void {
  try {
    localStorage.setItem(key(projectId), JSON.stringify(draft));
  } catch {
    // A per-viewer convenience: without storage the form still works.
  }
}

export function clearDraft(projectId: string): void {
  try {
    localStorage.removeItem(key(projectId));
  } catch {
    // Nothing to clear.
  }
}

function pickStrings(data: Partial<BriefDraft>): Partial<BriefDraft> {
  const out: Partial<BriefDraft> = {};
  for (const field of Object.keys(EMPTY_DRAFT) as DraftField[]) {
    if (typeof data[field] === "string") out[field] = data[field];
  }
  return out;
}

/** A new draft from discovery's answers (`docs/product/discovery.md`), when there is no draft. */
export function draftFrom(prefill: Partial<Record<DraftField, string>>): BriefDraft {
  return { ...EMPTY_DRAFT, ...pickStrings(prefill) };
}

/** The brief PR opened from this browser, so the step can link it until it merges. */
export interface OpenedBrief {
  number: number;
  url: string;
}

const prKey = (projectId: string) => `brief-pr:${projectId}`;

export function loadOpenedBrief(projectId: string): OpenedBrief | null {
  try {
    const raw = localStorage.getItem(prKey(projectId));
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<OpenedBrief>;
    // Only a GitHub https link is rendered as the PR's href; anything else is ignored.
    return typeof data.number === "number" &&
      typeof data.url === "string" &&
      data.url.startsWith("https://github.com/")
      ? { number: data.number, url: data.url }
      : null;
  } catch {
    return null;
  }
}

export function saveOpenedBrief(projectId: string, pr: OpenedBrief): void {
  try {
    localStorage.setItem(prKey(projectId), JSON.stringify(pr));
  } catch {
    // The step still says a PR was opened until the page reloads.
  }
}

/**
 * The form draft from an agent's brief draft (AI-412): every answer it settled replaces the
 * form's; one it left empty keeps what the form had. Lists become one item per line.
 */
export function fromAgentDraft(form: BriefDraft, answers: BriefDraftAnswers): BriefDraft {
  const out = { ...form };
  for (const field of Object.keys(EMPTY_DRAFT) as DraftField[]) {
    const value = answers[field];
    const text = Array.isArray(value) ? value.join("\n") : value;
    if (text.trim() !== "") out[field] = text;
  }
  return out;
}

/** Andy's notes and the draft-brief task started from this browser (per-viewer conveniences). */
const notesKey = (projectId: string) => `brief-notes:${projectId}`;
const draftRunKey = (projectId: string) => `brief-draft-run:${projectId}`;

function load(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}

function save(k: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(k);
    else localStorage.setItem(k, value);
  } catch {
    // Without storage the step still works until the page reloads.
  }
}

export const loadNotes = (projectId: string) => load(notesKey(projectId)) ?? "";
export const saveNotes = (projectId: string, notes: string) => save(notesKey(projectId), notes);
export const loadDraftRun = (projectId: string) => load(draftRunKey(projectId));
export const saveDraftRun = (projectId: string, runId: string | null) =>
  save(draftRunKey(projectId), runId);

/**
 * The feedback a redraft sends (AI-412): Andy's answers to the agent's questions, each under
 * its question, then his free-text feedback. Unanswered questions are left out; the whole is cut
 * to the feedback cap.
 */
export function composeFeedback(
  feedback: string,
  questions: readonly string[],
  answers: Readonly<Record<string, string>>,
  max: number,
): string {
  const answered = questions
    .filter((q) => (answers[q] ?? "").trim() !== "")
    .map((q) => `Q: ${q}\nA: ${answers[q]!.trim()}`);
  const parts = [
    ...(answered.length > 0 ? [`Answers to your questions:\n\n${answered.join("\n\n")}`] : []),
    ...(feedback.trim() ? [feedback.trim()] : []),
  ];
  return parts.join("\n\n").slice(0, max);
}

/**
 * The edit form's draft from a brief read back off the default branch (AI-484): lists one item
 * per line, missing answers empty, so the form shows what is still to fill.
 */
export function draftFromFound(found: BriefFound | null): BriefDraft {
  const out: BriefDraft = { ...EMPTY_DRAFT };
  if (!found) return out;
  for (const field of Object.keys(EMPTY_DRAFT) as DraftField[]) {
    const value = found[field];
    if (typeof value === "string") out[field] = value;
    else if (Array.isArray(value)) out[field] = value.join("\n");
  }
  return out;
}
