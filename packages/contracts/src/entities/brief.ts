import { z } from "zod";

/**
 * The onboarding interview's answers (ADR-0053: Project brief, AI-93). One field per question in
 * `platform/procedures/onboard.md`; `renderBrief` (packages/domain) turns them into
 * `docs/product/brief.md`. Every answer is untrusted text: the brief is data, never instructions.
 */

/**
 * The brief's word budget (`docs/product/brief.md` in `context-budget.json`).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const BRIEF_MAX_WORDS = 1600;
/**
 * Characters of brief text, as encoded, an agent task's prompt carries at most (AI-112): a
 * rendered brief at its word budget fits with room to spare; a longer one is cut and marked.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const BRIEF_CONTEXT_MAX_CHARS = 24_000;

/** List limits (AI-419: were 10 items of 300 characters). */
export const BRIEF_LIST_ITEMS = 15;
export const BRIEF_LIST_ITEM_CHARS = 500;
export const BRIEF_ANSWER_CHARS = 2000;
/** The Future ideas section's cap (AI-937): what is left of BRIEF_MAX_WORDS at every other cap. */
export const FUTURE_IDEAS_MAX_WORDS = 70;
const ListItem = z.string().trim().min(1).max(BRIEF_LIST_ITEM_CHARS);
const Answer = z.string().trim().min(1).max(BRIEF_ANSWER_CHARS);

export const BriefAnswers = z.object({
  projectName: z.string().trim().min(1).max(60),
  idea: Answer,
  problem: Answer,
  users: Answer,
  business: Answer,
  vision: Answer,
  goals: z.array(ListItem).min(1).max(BRIEF_LIST_ITEMS),
  nonGoals: z.array(ListItem).max(BRIEF_LIST_ITEMS),
  stack: Answer,
  cloud: Answer,
  environments: Answer,
  constraints: Answer,
  qualityBar: Answer,
  /**
   * The UI's design direction and where its design file lives (AI-128, ADR-0132). Optional so
   * answer sets from before it still parse; the procedure always asks it.
   */
  design: Answer.optional(),
  openQuestions: z.array(ListItem).max(BRIEF_LIST_ITEMS),
  /**
   * Ideas for after version one (AI-937): written down, out of scope until Andy moves one into
   * Goals or a ticket. Optional so answer sets from before it still parse.
   */
  futureIdeas: z.array(ListItem).max(BRIEF_LIST_ITEMS).optional(),
});
export type BriefAnswers = z.infer<typeof BriefAnswers>;
export type BriefField = keyof BriefAnswers;

/**
 * The brief's sections in order (ADR-0053), the answers each holds and its word cap. The caps,
 * plus the heading lines, keep a full brief within BRIEF_MAX_WORDS.
 */
export const BRIEF_SECTIONS = [
  // AI-419: about double ADR-0053's first caps; Andy found 80 words too short for a vision.
  { title: "Idea", maxWords: 200, fields: ["idea", "problem"] },
  { title: "Users and business", maxWords: 200, fields: ["users", "business"] },
  { title: "Vision", maxWords: 200, fields: ["vision"] },
  { title: "Goals and non-goals", maxWords: 300, fields: ["goals", "nonGoals"] },
  {
    title: "Architectural expectations",
    // Shared by its six answers, the design answer included (AI-128): raising it would push a
    // brief at every cap past BRIEF_MAX_WORDS.
    maxWords: 400,
    fields: ["stack", "cloud", "environments", "constraints", "qualityBar", "design"],
  },
  { title: "Open questions", maxWords: 150, fields: ["openQuestions"] },
  // AI-937: written only when it has items, so briefs from before it render unchanged.
  { title: "Future ideas", maxWords: FUTURE_IDEAS_MAX_WORDS, fields: ["futureIdeas"] },
] as const satisfies readonly {
  title: string;
  maxWords: number;
  fields: readonly BriefField[];
}[];
/** @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow. */
export type BriefSectionTitle = (typeof BRIEF_SECTIONS)[number]["title"];

/**
 * The answers read back from a brief on the default branch (AI-484), to pre-fill the edit form.
 * Every field is optional and unbounded: a hand-edited brief may hold what the form refuses, and
 * the form shows that under the field rather than the read failing. Untrusted repo text.
 */
export const BriefFound = z.object({
  projectName: z.string().optional(),
  idea: z.string().optional(),
  problem: z.string().optional(),
  users: z.string().optional(),
  business: z.string().optional(),
  vision: z.string().optional(),
  goals: z.array(z.string()).optional(),
  nonGoals: z.array(z.string()).optional(),
  stack: z.string().optional(),
  cloud: z.string().optional(),
  environments: z.string().optional(),
  constraints: z.string().optional(),
  qualityBar: z.string().optional(),
  design: z.string().optional(),
  openQuestions: z.array(z.string()).optional(),
  futureIdeas: z.array(z.string()).optional(),
});
export type BriefFound = z.infer<typeof BriefFound>;
