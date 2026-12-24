import type {
  ConfigChange,
  ConfigChangeScope,
  ConfigProposalDiff,
  NewTicket,
  Project,
} from "@andy/contracts";
import { ruleText } from "./config-proposals-pr";
import { isBaselineFile } from "./setup-checklist";

/**
 * Platform feedback (AI-567, ADR-0214): a config proposal made on a managed project may be
 * platform-wide. Each proposal gets a scope: `project` changes its own repo's file; `platform`
 * becomes a ticket "Platform feedback from <KEY>: …" in the platform project instead, and never
 * changes the managed repo. Only system-written text reaches the ticket: the rule without its
 * reviewer examples, kind slugs, PR and task refs.
 */

/** What the classifier needs of a proposal. */
export interface ScopeInput {
  projectId: string;
  diff: ConfigProposalDiff;
}

export interface ScopeVerdict {
  scope: ConfigChangeScope;
  /** One plain line for the card and the ticket. */
  reason: string;
  /** True: the scope can't be switched (see `configChangeProposalFields.scopeLocked`). */
  locked: boolean;
}

/** The UTC day the daily cap on automatic platform feedback counts (AI-1213), as `YYYY-MM-DD`. */
export const feedbackDay = (now: Date): string => now.toISOString().slice(0, 10);

/** A proposal's source and kind across projects: the same lesson elsewhere. */
export const lessonKey = (diff: ConfigProposalDiff): string => `${diff.source}:${diff.kind}`;

/**
 * The pure rule, first match wins:
 * 1. The platform project's own proposal: `project`, locked (its repo is the platform).
 * 2. A baseline-managed target file: `platform`, locked (the next baseline update overwrites a
 *    project's edit there).
 * 3. The same lesson (source and kind) pending in another project: `platform`, since it isn't
 *    one project's habit. `elsewhere` maps a lesson to the other projects' keys.
 * 4. Otherwise `project`.
 */
export function classifyScope(
  input: ScopeInput,
  platformProjectId: string,
  elsewhere: ReadonlyMap<string, readonly string[]>,
): ScopeVerdict {
  if (input.projectId === platformProjectId) {
    return { scope: "project", reason: "The platform project's own rule.", locked: true };
  }
  if (isBaselineFile(input.diff.file)) {
    return {
      scope: "platform",
      reason: `${input.diff.file} is a platform-owned file: a project edit is overwritten by the next platform files update.`,
      locked: true,
    };
  }
  const others = elsewhere.get(lessonKey(input.diff)) ?? [];
  if (others.length > 0) {
    return {
      scope: "platform",
      reason: `Also proposed in ${others.slice(0, 3).join(", ")}: likely platform-wide.`,
      locked: false,
    };
  }
  return { scope: "project", reason: "Seen in this project only.", locked: false };
}

/**
 * Other projects' pending lessons, by lesson key: the keys of the projects (not `projectId`)
 * with a pending proposal of that source and kind. `keys` maps project ids to keys.
 */
export function lessonsElsewhere(
  pending: readonly ConfigChange[],
  projectId: string,
  keys: ReadonlyMap<string, string>,
  parse: (change: ConfigChange) => ConfigProposalDiff | null,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const change of pending) {
    if (change.projectId === null || change.projectId === projectId) continue;
    const diff = parse(change);
    if (!diff) continue;
    const key = keys.get(change.projectId) ?? change.projectId.toUpperCase();
    const list = out.get(lessonKey(diff)) ?? [];
    if (!list.includes(key)) list.push(key);
    out.set(lessonKey(diff), list);
  }
  return out;
}

/** The proposal's heading line without `## `: "Review lesson: missing-test". */
export function lessonTitle(diff: ConfigProposalDiff): string {
  const first = diff.proposedText.split("\n", 1)[0] ?? "";
  const heading = first.replace(/^#+\s*/, "").trim();
  return heading.length > 0 ? heading : diff.kind;
}

/** The ticket a platform-scoped proposal is filed as, in the platform project. */
export function platformFeedbackTicket(
  project: Pick<Project, "id" | "key">,
  change: Pick<ConfigChange, "reason" | "scopeReason">,
  diff: ConfigProposalDiff,
  appUrl: string,
): NewTicket {
  const projectPath = `${appUrl}/p/${encodeURIComponent(project.id)}`;
  const evidence =
    diff.source === "agent_tasks"
      ? diff.tasks.map(
          (t) =>
            `- Agent task ${t.ticketKey ? `on ${t.ticketKey} ` : ""}${projectPath}/runs/${encodeURIComponent(t.runId)}`,
        )
      : diff.pulls.map(
          (p) => `- ${p.repo}#${p.number}: https://github.com/${p.repo}/pull/${p.number}`,
        );
  return {
    type: "chore",
    title: `Platform feedback from ${project.key}: ${lessonTitle(diff)}`.slice(0, 200),
    body: [
      `Suggested on managed project ${project.key} (AI-567, ADR-0214). ${change.reason} It may apply to every project, so it came here instead of changing ${project.key}'s \`${diff.file}\`.`,
      `Why platform: ${change.scopeReason ?? "Andy sent it here from the Inbox."}`,
      `Proposed rule (system text):\n\n${ruleText(diff)
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n")}`,
      ...(diff.impact ? [`Impact (system text, AI-631): ${diff.impact.problem}`] : []),
      `Evidence:\n${evidence.join("\n")}`,
      `Decide where it belongs: the platform files (\`template/AGENTS.md.template\`, \`platform/procedures/\`), an ADR, or nowhere (cancel this ticket). To keep it as ${project.key}'s own rule instead, use "Keep in ${project.key}" under Sent to the platform in the Inbox: ${projectPath}/inbox`,
    ].join("\n\n"),
    acceptanceCriteria: [
      `The lesson is applied where every managed project gets it (platform files or procedure), or the ticket says why not`,
    ],
  };
}
