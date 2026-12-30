import type { Run } from "@andy/contracts";

/** After these words the executor's sandbox check quotes its model (AI-1430), cut by length. */
const MODEL_QUOTE = /(the model replied:|the check ran a different command:).*/s;
/** How the executor's own sandbox check reason starts; only its quotes are dropped. */
const SANDBOX_CHECK = /^the sandbox check failed\b/i;

/**
 * The failure's signature, which one platform fix is filed per (ADR-0237): its cause and its
 * evidence with numbers, quotes and case folded, so the same block on another ticket (another
 * size or run) finds the same fix. In a failed sandbox check, the check model's quoted words are
 * dropped too; any other failure's text is kept whole.
 * A short FNV-1a hash: the line itself is task text and stays out of the key.
 */
export function platformSignature(failure: NonNullable<Run["failure"]>): string {
  const line = `${failure.cause}:${failure.evidence}`.toLowerCase();
  const sandboxCheck = failure.cause === "sandbox_blocked" && SANDBOX_CHECK.test(failure.evidence);
  const folded = (sandboxCheck ? line.replace(MODEL_QUOTE, "$1") : line)
    .replace(/\d+/g, "n")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < folded.length; i++) {
    hash ^= folded.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${failure.cause}-${hash.toString(16).padStart(8, "0")}`;
}
