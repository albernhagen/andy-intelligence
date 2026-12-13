import { z } from "zod";

/**
 * Autonomy (AI-776): one project setting for how much runs without Andy, in three levels from
 * least to most hands-off. A level is a set of values for the automation switches, so it is never
 * stored: the project's switches say which level it is on, or `custom` when one differs. Not the
 * older `AutonomyLevel` (a ticket override nothing reads). Level names for people live in
 * `AUTONOMY_TEXT` (packages/domain/src/autonomy.ts) only.
 */
export const ProjectAutonomy = z.enum(["manual", "automatic", "autopilot"]);
export type ProjectAutonomy = z.infer<typeof ProjectAutonomy>;

/** `PUT /api/projects/{projectId}/autonomy`: the level to set. */
export const AutonomyChoice = z.object({ level: ProjectAutonomy });
export type AutonomyChoice = z.infer<typeof AutonomyChoice>;
