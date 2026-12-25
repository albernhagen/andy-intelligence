import {
  DO_ALL_MAX,
  type AutopilotAskReason,
  type DoAllCluster,
  type DoAllPreview,
  type DoAllResult,
  type DoAllRow,
  type DoAllRun,
  type DoAllSection,
  type EventActor,
  type Project,
  type Question,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { AUTOPILOT_ASK_TEXT } from "./autopilot";
import { DomainError } from "./errors";
import { MERGE_ALL_WEB_ONLY } from "./needs-you-batch-merge";
import { recommendedOn } from "./needs-you-batch-questions";
import { needsYouGroupOf } from "./needs-you-group";
import { needsYouAdvice } from "./needs-you-reason";
import { routineClusterOf } from "./needs-you-summary";
import { requireCan } from "./permissions";

/**
 * Take recommended actions on one inbox section (AI-1222, ADR-0572). One preview lists every Do
 * all group under the section's heading (`SECTION_CLUSTERS`), acting rows first, then rows left
 * for Andy with why: a group's rule leaves it, or the row is in no group at all (no recommended
 * action, or a step only he can do). At most `DO_ALL_MAX` rows a run. A run hands each id to its
 * own group's run, which reads it again, checks the caller's access per row and skips a row that
 * changed. Merges run from the web app only: over MCP their rows are skipped (ADR-0433).
 */

export const TAKE_RECOMMENDED_LABEL = "Take recommended actions";

/** The Do all groups listed under each section, in the order the section runs them. */
export const SECTION_CLUSTERS: Record<DoAllSection, readonly DoAllCluster[]> = {
  merge: ["merge"],
  decide: ["questions", "config_proposals", "not_ready"],
  act: ["to_done"],
  failed: ["could_not_start"],
};

/** What the section reads and runs: the group Do all it widens, and the flagged tickets. */
export interface SectionBatch {
  preview(
    actor: EventActor,
    cluster: DoAllCluster,
    projectId: string | null,
  ): Promise<DoAllPreview>;
  run(
    actor: EventActor,
    cluster: DoAllCluster,
    projectId: string | null,
    ids: readonly string[],
    how: { via?: "web" | "mcp"; pins?: Readonly<Record<string, string>> | undefined },
  ): Promise<DoAllRun>;
}

export type SectionTracker = Pick<
  WorkTracker,
  "listProjects" | "getProject" | "listTickets" | "listQuestions"
>;

/** Projects one section preview reads for its left rows at most (ADR-0191). */
export const SECTION_PROJECTS_MAX = 25;

/** A group that isn't wired here (no Autopilot rule, no merge port): left out of the section. */
const offHere = (e: unknown) => e instanceof DomainError && e.code === "not_acceptable";

export async function previewSection(
  batch: SectionBatch,
  tracker: SectionTracker,
  actor: EventActor,
  section: DoAllSection,
  projectId: string | null,
): Promise<DoAllPreview> {
  const acting: DoAllRow[] = [];
  const left: DoAllRow[] = [];
  let more = 0;
  for (const cluster of SECTION_CLUSTERS[section]) {
    let p: DoAllPreview;
    try {
      p = await batch.preview(actor, cluster, projectId);
    } catch (e) {
      if (offHere(e)) continue;
      throw e;
    }
    more += p.more;
    for (const r of p.rows) (r.act ? acting : left).push({ ...r, cluster });
  }
  const covered = new Set([...acting, ...left].map((r) => r.subject.id));
  left.push(...(await judgementRows(tracker, actor, section, projectId, covered)));
  const rows = [...acting, ...left];
  return {
    cluster: null,
    section,
    label: TAKE_RECOMMENDED_LABEL,
    rows: rows.slice(0, DO_ALL_MAX),
    more: more + Math.max(0, rows.length - DO_ALL_MAX),
  };
}

/**
 * Flagged tickets listed under this section that no group covers: each stays for Andy, with why.
 * A ticket whose open questions all have a recommended answer is the questions group's.
 */
async function judgementRows(
  tracker: SectionTracker,
  actor: EventActor,
  section: DoAllSection,
  projectId: string | null,
  covered: ReadonlySet<string>,
): Promise<DoAllRow[]> {
  const projects: Project[] = projectId
    ? [await tracker.getProject(projectId)].filter((p): p is Project => p !== null)
    : (await tracker.listProjects()).slice(0, SECTION_PROJECTS_MAX);
  const out: DoAllRow[] = [];
  for (const project of projects) {
    const p = project.id;
    // Authz: the caller's access on every project read (AGENTS.md).
    requireCan(actor, "start_run", p);
    const flagged = await tracker.listTickets(p, { needsAttention: true });
    if (flagged.length === 0) continue;
    const open = new Map<string, Question[]>();
    for (const q of await tracker.listQuestions({ projectId: p, status: "open" })) {
      open.set(q.ticketId, [...(open.get(q.ticketId) ?? []), q]);
    }
    for (const t of flagged) {
      const row = leftRow(t, open.get(t.id) ?? [], section, covered);
      if (row) out.push({ ...row, projectId: p });
    }
  }
  return out;
}

/** A flagged ticket's left row, when the section lists it and no group covers it. */
function leftRow(
  t: Ticket,
  questions: readonly Question[],
  section: DoAllSection,
  covered: ReadonlySet<string>,
): Omit<DoAllRow, "projectId"> | null {
  if (t.archived || t.stage === "done" || t.stage === "cancelled") return null;
  if (covered.has(t.id) || covered.has(t.key)) return null;
  if (needsYouGroupOf(t, questions.length) !== section) return null;
  if (routineClusterOf(t, questions.length) !== null) return null;
  if (questions.length > 0 && recommendedOn(t, questions).allRecommended) return null;
  const why = leftWhy(t, questions.length);
  return {
    subject: { type: "ticket", id: t.id, title: `${t.key}: ${t.title}`.slice(0, 200) },
    act: false,
    why,
    text: AUTOPILOT_ASK_TEXT[why].slice(0, 600),
  };
}

/** Why a row in no group stays: a question to answer, a step by hand, or no recommendation. */
function leftWhy(t: Ticket, openQuestions: number): AutopilotAskReason {
  if (openQuestions > 0) return "answer_needed";
  const advice = needsYouAdvice(t);
  return advice?.kind === "system" && advice.cause === "todo" ? "hand_step" : "no_recommendation";
}

const skipped = (projectId: string | null, id: string, text: string): DoAllResult => ({
  projectId: projectId ?? "unknown",
  subject: { type: "ticket", id, title: id },
  outcome: "skipped",
  text,
  actionId: null,
});

/** A section run: the ids the preview showed, each id's group, and its pins. */
export interface SectionRun {
  section: DoAllSection;
  projectId: string | null;
  ids: readonly string[];
  via?: "web" | "mcp";
  pins?: Readonly<Record<string, string>> | undefined;
  /** Each id's group from the preview. */
  clusters?: Readonly<Record<string, DoAllCluster>> | undefined;
}

/** The ids by their group, in the section's order; ids with no group of it are skipped. */
function byGroup(req: SectionRun, skippedOut: DoAllResult[]): Map<DoAllCluster, string[]> {
  const inSection = SECTION_CLUSTERS[req.section];
  const out = new Map<DoAllCluster, string[]>(inSection.map((c) => [c, []]));
  for (const id of [...new Set(req.ids)].slice(0, DO_ALL_MAX)) {
    const cluster = req.clusters?.[id];
    const group = cluster ? out.get(cluster) : undefined;
    if (group) group.push(id);
    else
      skippedOut.push(
        skipped(
          req.projectId,
          id,
          "It wasn't in this section's list: preview again and pick it there.",
        ),
      );
  }
  return out;
}

/**
 * Runs the ids the preview showed, each through its own group's run (`clusters`). An id without
 * a group of this section is skipped; so is every merge unless the web app asked (ADR-0433). One
 * group's failure doesn't stop the rest.
 */
export async function runSection(
  batch: SectionBatch,
  actor: EventActor,
  req: SectionRun,
): Promise<DoAllRun> {
  const { projectId } = req;
  const results: DoAllResult[] = [];
  for (const [cluster, group] of byGroup(req, results)) {
    if (group.length === 0) continue;
    if (cluster === "merge" && req.via !== "web") {
      results.push(...group.map((id) => skipped(projectId, id, MERGE_ALL_WEB_ONLY)));
      continue;
    }
    try {
      const via = req.via ?? "mcp";
      const run = await batch.run(actor, cluster, projectId, group, { via, pins: req.pins });
      results.push(...run.results);
    } catch (e) {
      // Authz refusals stop the whole run, as a group's own run does.
      if (e instanceof DomainError && e.code === "forbidden") throw e;
      const text = `It couldn't: ${e instanceof Error ? e.message : String(e)}`.slice(0, 600);
      results.push(
        ...group.map((id) => ({ ...skipped(projectId, id, text), outcome: "failed" as const })),
      );
    }
  }
  return { cluster: null, section: req.section, results };
}
