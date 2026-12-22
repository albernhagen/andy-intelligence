// Types for extensions.mjs, so the API's TypeScript can import it (AI-795).
export const EXTENSIONS: { path: string; kind: "workflow" | "lefthook" }[];
export const MAX_CLASHES: number;
/** A workflow's job IDs and job-level `name:` values (the check names GitHub shows). */
export function workflowJobNames(text: string): Set<string>;
/** The check names a workflow's jobs report: `name:` when set, else the job ID (AI-795). */
export function workflowCheckNames(text: string): Set<string>;
