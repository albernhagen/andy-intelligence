import type { Run } from "@andy/contracts";

/** After these words the executor's sandbox check quotes its model (AI-1430), cut by length. */
const MODEL_QUOTE = /(the model replied:|the check ran a different command:).*/s;

/**
 * The failure's signature, which one platform fix is filed per (ADR-0237): its cause and its
 * evidence with numbers, quotes and case folded and the sandbox check model's quoted words
 * dropped, so the same block on another ticket (another size, run or reply) finds the same fix.
 * A short FNV-1a hash: the line itself is task text and stays out of the key.
 */
export function platformSignature(failure: NonNullable<Run["failure"]>): string {
  const folded = `${failure.cause}:${failure.evidence}`
    .toLowerCase()
    .replace(MODEL_QUOTE, "$1")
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
