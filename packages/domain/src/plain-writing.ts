/**
 * How every prompt that writes prose a person reads asks for plain writing (AI-686): PR
 * descriptions, summaries, replies, ticket bodies, digests. The long form, with the banned-word
 * table and examples, is `platform/procedures/plain-writing.md`; agents in managed repos read it
 * as `docs/plain-writing.md`. Keep the two saying the same thing.
 */

/** Words that mark text as machine-written filler; the procedure's Banned table lists the same. */
export const PLAIN_WRITING_BANNED = [
  "seamless",
  "robust",
  "comprehensive",
  "leverage",
  "utilize",
  "streamline",
  "enhance",
  "empower",
  "elevate",
  "holistic",
  "cutting-edge",
  "delve",
  "crucial",
  "pivotal",
] as const;

/** The rule, as one line each prompt adds to its instructions. */
export const PLAIN_WRITING_RULE = `Write every text a person reads in plain words for a staff engineer who doesn't know this project: lead with the point; short sentences; say each thing once (no closing summary, no restating the title); specific numbers, names and errors over "various improvements"; explain an internal term, ID or code name in a few plain words the first time it appears, or use a plain phrase instead; no hype or filler words (${PLAIN_WRITING_BANNED.join(", ")}), no em-dash or arrow chains, no emoji, no praise.`;
