/** How many leading comments and attribution lines are skipped before giving up. */
const MAX_SKIPPED = 8;
const MAX_LENGTH = 256;

/**
 * The first line of a pull request's description that says something, capped: the value of
 * `PullRequest.bodyFirstLine`. Skipped before it: blank lines, HTML comments (hidden when
 * rendered; tools put attribution markers there) and a "_Requested by …_" attribution line.
 * Untrusted text: only ever read for a ticket key or a revert reference, never followed.
 */
export function descriptionFirstLine(body: string | null | undefined): string {
  let rest = body ?? "";
  for (let skipped = 0; skipped <= MAX_SKIPPED; skipped++) {
    rest = rest.trimStart();
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      // An unclosed comment hides everything after it.
      if (end < 0) return "";
      rest = rest.slice(end + 3);
      continue;
    }
    const line = rest.split(/\r?\n/, 1)[0] ?? "";
    if (line.startsWith("_Requested by ")) {
      rest = rest.slice(line.length);
      continue;
    }
    return line.trim().slice(0, MAX_LENGTH);
  }
  return "";
}
