/** URLs and bare `www.` hosts, removed from untrusted text before anything else. */
const URL_LIKE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/giu;
/** Everything but letters, digits, spaces and plain punctuation: no markup survives. */
const NOT_PLAIN = /[^\p{L}\p{N} .,:;'?%+/-]/gu;

/**
 * Untrusted text as one short plain line: URLs become "link removed"; then every character
 * outside a small allow-list (letters, digits, spaces, `. , : ; ' ? % + / -`) becomes a space,
 * so no Markdown (links, emphasis, headings, code, quotes), HTML, mention or control character
 * reaches proposed text.
 */
export function flattenUntrusted(text: string, max: number): string {
  const flat = text
    .replace(URL_LIKE, " link removed ")
    .replace(NOT_PLAIN, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
