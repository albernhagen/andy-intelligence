import {
  BRIEF_SECTIONS,
  WorkTrackerError,
  type BriefFound,
  type BriefAnswers,
  type BriefSectionTitle,
  type CodeHost,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import { parseBrief } from "./brief-parse";
import { requireCan } from "./permissions";

/**
 * Renders the onboarding interview's answers as `docs/product/brief.md` (ADR-0053: Project
 * brief, AI-93). A plain template: no model call. Each section is checked against its word cap
 * so the brief stays within its context budget; the first section over its cap is reported.
 */

export type BriefRender =
  | { ok: true; markdown: string }
  | { ok: false; section: BriefSectionTitle; words: number; maxWords: number };

/** Words as `scripts/context-budget.mjs` counts them. */
export function countWords(text: string): number {
  return (text.match(/\S+/g) ?? []).length;
}

/**
 * One answer as one line of plain text: whitespace collapsed, and a leading `#` escaped, so an
 * answer can't add a heading or break the brief's fixed sections.
 */
export function plainAnswer(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.startsWith("#") ? `\\${line}` : line;
}

/** The Design line when the answers have none: the baseline's design file is the default. */
export const DESIGN_NOT_STATED = "not stated yet; the design file is `design.md` at the repo root.";

const bullets = (items: string[]) => items.map((i) => `- ${plainAnswer(i)}`).join("\n");

const SECTION_BODIES: Record<BriefSectionTitle, (a: BriefAnswers) => string> = {
  Idea: (a) => `${plainAnswer(a.idea)}\n\n${plainAnswer(a.problem)}`,
  "Users and business": (a) =>
    `- **Users:** ${plainAnswer(a.users)}\n- **Business:** ${plainAnswer(a.business)}`,
  Vision: (a) => plainAnswer(a.vision),
  "Goals and non-goals": (a) => {
    const goals = a.goals.map((g, i) => `${i + 1}. ${plainAnswer(g)}`).join("\n");
    const nonGoals =
      a.nonGoals.length === 0 ? "Non-goals: none stated." : `Non-goals:\n\n${bullets(a.nonGoals)}`;
    return `Goals, in priority order:\n\n${goals}\n\n${nonGoals}`;
  },
  "Architectural expectations": (a) =>
    [
      `- **Stack:** ${plainAnswer(a.stack)}`,
      `- **Cloud:** ${plainAnswer(a.cloud)}`,
      `- **Environments:** ${plainAnswer(a.environments)}`,
      `- **Constraints:** ${plainAnswer(a.constraints)}`,
      `- **Quality bar:** ${plainAnswer(a.qualityBar)}`,
      `- **Design:** ${a.design ? plainAnswer(a.design) : DESIGN_NOT_STATED}`,
    ].join("\n"),
  "Open questions": (a) => (a.openQuestions.length === 0 ? "None yet." : bullets(a.openQuestions)),
  "Future ideas": (a) => `${FUTURE_IDEAS_NOTE}\n\n${bullets(a.futureIdeas ?? [])}`,
};

/** The Future ideas section's first line (AI-937): agents read the brief, so say what it is not. */
export const FUTURE_IDEAS_NOTE = "Not in scope until moved into Goals or a ticket.";

/** Whether a section is written: Future ideas only when it has items (AI-937). */
const written = (title: BriefSectionTitle, a: BriefAnswers) =>
  title !== "Future ideas" || (a.futureIdeas?.length ?? 0) > 0;

/** Each section's words and cap, as `renderBrief` counts them: the form shows them live (AI-419). */
export function briefSectionWords(
  answers: BriefAnswers,
): { title: BriefSectionTitle; words: number; maxWords: number; fields: readonly string[] }[] {
  return BRIEF_SECTIONS.map(({ title, maxWords, fields }) => ({
    title,
    words: written(title, answers) ? countWords(SECTION_BODIES[title](answers)) : 0,
    maxWords,
    fields,
  }));
}

export function renderBrief(answers: BriefAnswers): BriefRender {
  const parts = [
    `# Project brief — ${plainAnswer(answers.projectName)}`,
    "The product and domain context agents read (ADR-0053: Project brief). Written by the onboarding interview (`platform/procedures/onboard.md`); change it through a PR.",
  ];
  for (const { title, maxWords } of BRIEF_SECTIONS) {
    if (!written(title, answers)) continue;
    const body = SECTION_BODIES[title](answers);
    const words = countWords(body);
    if (words > maxWords) return { ok: false, section: title, words, maxWords };
    parts.push(`## ${title}`, body);
  }
  return { ok: true, markdown: `${parts.join("\n\n")}\n` };
}

/** Where the brief lives in a project repo (ADR-0053). */
export const BRIEF_PATH = "docs/product/brief.md";

/**
 * The brief on the default branch, or why there is none to read. `noBrief` (AI-590): the repo was
 * read and has no brief, as opposed to a read that failed.
 */
export type MergedBrief = { text: string } | { problem: string; noBrief?: true };

/** Whether the brief is on the default branch, for the setup path (AI-373). */
export type BriefStatus =
  { readable: true; onDefaultBranch: boolean } | { readable: false; problem: string };
/**
 * How long a brief status read is reused per project and instance (ADR-0028): each read costs
 * up to two code-host calls, and the setup page polls. A merged brief shows within a minute.
 */
export const BRIEF_STATUS_CACHE_MS = 60_000;
/** Projects whose status is cached per instance; past it the cache starts over. */
const BRIEF_STATUS_CACHE_MAX = 200;

/**
 * The brief for MCP `read_brief` (AI-484): the file on the default branch and its answers read
 * back. Unreadable with the reason when there is no repo or GitHub isn't connected.
 */
export type BriefCurrent =
  | { readable: false; problem: string }
  | {
      readable: true;
      repo: string;
      defaultBranch: string;
      /** The file's text; null when the brief isn't on the default branch yet. */
      markdown: string | null;
      answers: BriefFound | null;
      /** The answers render back to this very file. */
      exact: boolean;
    };

/** No brief on the default branch yet: the Product page writes it (AI-960). */
const NO_BRIEF =
  "the brief isn't on the default branch yet: write it on the Product page and send it";

/**
 * Reads the project brief, `docs/product/brief.md` (ADR-0053). The Product page writes it through
 * its docs PR (AI-744, AI-960); this service only reads it.
 */
export class BriefService {
  /** `status` answers per project, so polling can't multiply code-host reads (ADR-0028). */
  private readonly statusCache = new Map<string, { at: number; status: BriefStatus }>();
  /** `current` answers per project, cached as `status` is (ADR-0028). */
  private readonly currentCache = new Map<string, { at: number; current: BriefCurrent }>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date,
  ) {}

  /**
   * The brief on the default branch (AI-432: the plan chat reads it), or why there is none to
   * read. Two code-host reads, uncached: callers are capped (one chat turn each). No actor check:
   * the caller's own rule applies.
   */
  async merged(projectId: string): Promise<MergedBrief> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    if (!this.codeHost) return { problem: "GitHub is not connected" };
    const repoName = project.repos[0];
    if (!repoName) return { problem: `project ${project.key} has no repo` };
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return { problem: `the App isn't installed on ${repoName}` };
      const text = await this.codeHost.readFile(repo.fullName, BRIEF_PATH, repo.defaultBranch);
      if (text === null || text.trim() === "") return { problem: NO_BRIEF, noBrief: true };
      return { text };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }

  /**
   * The brief for MCP `read_brief` (AI-484): the file on the default branch and its answers read
   * back. Owner only. At most two code-host reads, reused for BRIEF_STATUS_CACHE_MS.
   */
  async current(projectId: string, actor: EventActor): Promise<BriefCurrent> {
    requireCan(actor, "submit_brief", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const nowMs = this.now().getTime();
    const cached = this.currentCache.get(projectId);
    if (cached && nowMs - cached.at < BRIEF_STATUS_CACHE_MS) return cached.current;
    const current = await this.readCurrent(project);
    if (this.currentCache.size >= BRIEF_STATUS_CACHE_MAX) this.currentCache.clear();
    this.currentCache.set(projectId, { at: nowMs, current });
    return current;
  }

  private async readCurrent(project: {
    id: string;
    key: string;
    repos: string[];
  }): Promise<BriefCurrent> {
    if (!this.codeHost) return { readable: false, problem: "GitHub is not connected" };
    const repoName = project.repos[0];
    if (!repoName) return { readable: false, problem: `project ${project.key} has no repo` };
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return { readable: false, problem: `the App isn't installed on ${repoName}` };
      const markdown = await this.codeHost.readFile(repo.fullName, BRIEF_PATH, repo.defaultBranch);
      const parsed = markdown === null ? null : parseBrief(markdown);
      return {
        readable: true,
        repo: repo.fullName,
        defaultBranch: repo.defaultBranch,
        markdown,
        answers: parsed?.answers ?? null,
        exact: parsed?.exact ?? false,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "brief read failed",
          component: "brief",
          projectId: project.id,
          error: message,
        }),
      );
      return { readable: false, problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }

  /**
   * The brief's state for the setup path (AI-373): whether `docs/product/brief.md` is on the
   * default branch. Owner only. A repo that can't be read is reported, never read as "no brief".
   */
  async status(projectId: string, actor: EventActor): Promise<BriefStatus> {
    requireCan(actor, "submit_brief", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const nowMs = this.now().getTime();
    const cached = this.statusCache.get(projectId);
    if (cached && nowMs - cached.at < BRIEF_STATUS_CACHE_MS) return cached.status;
    const status = await this.readStatus(projectId, project);
    if (this.statusCache.size >= BRIEF_STATUS_CACHE_MAX) this.statusCache.clear();
    this.statusCache.set(projectId, { at: nowMs, status });
    return status;
  }

  /** At most two code-host reads: the repo and the brief. */
  private async readStatus(
    projectId: string,
    project: { key: string; repos: string[] },
  ): Promise<BriefStatus> {
    if (!this.codeHost) return { readable: false, problem: "GitHub is not connected" };
    const repoName = project.repos[0];
    if (!repoName) return { readable: false, problem: `project ${project.key} has no repo` };
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return { readable: false, problem: `the App isn't installed on ${repoName}` };
      const brief = await this.codeHost.readFile(repo.fullName, BRIEF_PATH, repo.defaultBranch);
      return { readable: true, onDefaultBranch: brief !== null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "brief status read failed",
          component: "brief",
          projectId,
          error: message,
        }),
      );
      // Clipped, as the setup checklist clips code-host errors; the full text is in the log.
      return { readable: false, problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }
}
