import { z } from "zod";
import { Id } from "./common";

/**
 * Agent rules files (AI-1575, ADR-0792): the CLAUDE.md and AGENTS.md files that hold the rules for
 * agents, which only Andy merges. A build or fix edits one only when a rule or command in it
 * changes, and its result says which (`AgentFileEdit`). The executor leaves any other edit out of
 * the pull request and sends it with the report as a note (`AgentFileNote`), which waits for the
 * project's weekly catch-up of these files. All of it is agent-written: untrusted plain text.
 */

/** Caps (ADR-0028), as `AGENT_FILE_LIMITS` in scripts/executor-publish-agent-files.mjs. */
export const AGENT_FILE_LIMITS = {
  /** Edits one result states, and notes one report carries. */
  files: 10,
  path: 300,
  reason: 300,
  /** The words a left-out edit added and removed. */
  edit: 1000,
  /** Notes waiting per project; past it a new one is not stored (logged), the PR still names it. */
  waiting: 100,
  /** Notes one catch-up works on; the rest wait for the next week. */
  perCatchUp: 30,
  summary: 1000,
} as const;

/** One edit to an agent rules file that a build or fix keeps, and why. */
export const AgentFileEdit = z.strictObject({
  file: z.string().min(1).max(AGENT_FILE_LIMITS.path),
  /** `rule`: a rule agents must follow changed. `command`: a command the file names would be wrong. */
  changed: z.enum(["rule", "command"]),
  reason: z.string().min(1).max(AGENT_FILE_LIMITS.reason),
});

/** The `agentFileEdits` field of a build's or fix's result; absent in results from before AI-1575. */
export const AgentFileEdits = z.array(AgentFileEdit).max(AGENT_FILE_LIMITS.files).default([]);

/** One edit the executor left out of a pull request. */
export const AgentFileNote = z.object({
  file: z
    .string()
    .max(AGENT_FILE_LIMITS.path)
    .regex(/^(?!\/)(?:[^\n\r]*\/)?(AGENTS|CLAUDE)\.md$/i),
  /** The words it added (`+ …`) and removed (`- …`), one run per line. */
  edit: z.string().min(1).max(AGENT_FILE_LIMITS.edit),
});
export type AgentFileNote = z.infer<typeof AgentFileNote>;

/**
 * A report's `agentFileNotes`, read leniently: a malformed note is dropped, never a rejected
 * report, and at most `AGENT_FILE_LIMITS.files` are kept.
 */
export function agentFileNotesOf(value: unknown): AgentFileNote[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, AGENT_FILE_LIMITS.files).flatMap((item) => {
    const note = AgentFileNote.safeParse(item);
    return note.success ? [note.data] : [];
  });
}

/** `ConfigChange.diff` of a stored note: the left-out edit and the task and PR it came from. */
export const AgentFileNoteDiff = AgentFileNote.extend({
  runId: Id,
  ticketId: Id.nullable(),
  ticketKey: z.string().max(40).nullable(),
  pullRequest: z.number().int().positive(),
});
export type AgentFileNoteDiff = z.infer<typeof AgentFileNoteDiff>;

/**
 * What an Improve task returns about these files when its input held notes: the ids of the notes
 * it dealt with (written into a file, moved to a doc, or no longer true), the files it changed (Markdown
 * only; none when no note needed a change) and a summary for the catch-up pull request.
 */
export const AgentFilesCatchUp = z.strictObject({
  notes: z.array(z.string().min(1).max(200)).max(AGENT_FILE_LIMITS.perCatchUp),
  paths: z
    .array(
      z
        .string()
        .max(AGENT_FILE_LIMITS.path)
        .regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._@/+-]+\.md$/),
    )
    .max(30),
  summary: z.string().min(1).max(AGENT_FILE_LIMITS.summary),
});
export type AgentFilesCatchUp = z.infer<typeof AgentFilesCatchUp>;
