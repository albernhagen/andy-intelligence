import { z } from "zod";

/**
 * A project's default worker (ADR-0082). `ask` means nobody yet: Andy has to pick before anything
 * can build it. Never `session`: a session holds one ticket at a time (AI-1267).
 */
export const DefaultWorker = z.enum(["agent", "me", "ask"]);
export type DefaultWorker = z.infer<typeof DefaultWorker>;

/**
 * Who does a ticket's work, resolved. `session` (AI-1267): a project session builds it by hand,
 * so no build starts and nothing waits on Andy.
 */
export const Worker = z.enum([...DefaultWorker.options, "session"]);
export type Worker = z.infer<typeof Worker>;

/** What one ticket can pick. Andy picks agent or me; a session picks `session` (MCP). */
export const WorkerChoice = z.enum(["agent", "me", "session"]);
export type WorkerChoice = z.infer<typeof WorkerChoice>;

/** A ticket's worker as read: the result, and the two inputs it came from. */
export const WorkerView = z.object({
  worker: Worker,
  /** The ticket's own pick; null when it follows the project's default. */
  override: WorkerChoice.nullable(),
  projectDefault: DefaultWorker,
  /** Set when a switch to an agent still leaves the build waiting: why (AI-1192). */
  blocked: z.string().nullable().optional(),
});
export type WorkerView = z.infer<typeof WorkerView>;

/** `worker: null` clears the ticket's pick, so it follows the project's default again. */
export const SetWorker = z.object({ worker: WorkerChoice.nullable() });
export type SetWorker = z.infer<typeof SetWorker>;
