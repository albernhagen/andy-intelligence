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

/**
 * Big picture first (AI-951): agents built the code, so the reader often doesn't know what a
 * ticket, question or ask touches. Every prompt that writes one of those opens it with what it
 * is and what it changes for the product and the architecture; the technical detail follows.
 * The procedure's rule 2 says the same.
 */
export const BIG_PICTURE_RULE = `Open every ticket body, question context and request for the owner's attention with the big picture, in one or two plain sentences for someone who didn't write the code: what part of the product it is about and what a user would notice, then what it changes in the architecture (which component, stored data or flow; say "no architecture change" when none). Technical detail (files, functions, fields, error text) comes after that, never first.`;

/**
 * Ticket references say what the ticket is (AI-1037): "Leave it to AI-735" means nothing to a
 * reader who doesn't hold every key in mind. Every prompt that carries BIG_PICTURE_RULE carries
 * this too; the web links each key with its hover card, so the words only need to say enough to
 * pick an option without opening it. The procedure's rule 4 says the same.
 */
export const TICKET_KEY_RULE = `When you name another ticket by its key (e.g. AI-735), follow the key with a few plain words on what that ticket does, the first time in each question, option, recommendation or paragraph: "AI-735 (open the PR from the agent's patch when the sandbox refuses a file)", never a bare key. Option labels and recommendation answers must make sense on their own: "Leave the patch-to-PR path to AI-735", not "Leave it to AI-735".`;
