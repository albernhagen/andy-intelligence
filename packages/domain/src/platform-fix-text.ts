/**
 * Text shared by the tickets the platform-fix path files (`platform-fixes.ts`, `stall-fixes.ts`):
 * the signature and project lines that dedupe and cap them, and evidence quoted as inert data.
 */

/** Characters of the evidence line a fix ticket quotes (it is one line already, ≤ 200). */
const EVIDENCE_MAX = 200;

export const signatureLine = (signature: string) => `Platform signature: ${signature}`;
export const projectLine = (projectId: string) => `Failed in project: ${projectId}`;

/** The body holds `line` as a whole line, not inside another (task text sits on its own line). */
export const hasLine = (body: string, line: string) => body.split("\n").includes(line);

/** A short FNV-1a hash of `text`, 8 hex digits: keeps task text out of a signature. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** One line of task text as inert prose: no backticks, brackets or angle brackets, capped. */
export function inertLine(text: string): string {
  const line = text
    .replace(/[`<>[\]]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > EVIDENCE_MAX ? `${line.slice(0, EVIDENCE_MAX - 1)}…` : line;
}
