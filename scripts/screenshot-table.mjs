// Before and after (ADR-0153, AI-464: ADR-0176, AI-970: ADR-0370). The screenshot report
// (scripts/screenshot-report.mjs) shows the screens CI rendered differently on a PR than on its
// base in a "Before and after" pull request artifact: one row per screen, the base's render beside
// the PR's. The images are attached to the artifact (GitHub's attachment storage); the artifact's
// Markdown names each by its attached file name. The PR description keeps one line, between
// markers, linking to the PR's Artifacts tab. Image names come from a PR's run: only safe names are
// printed or attached.

export const START = "<!-- before-after:start -->";
export const END = "<!-- before-after:end -->";

/** An image name safe to print and to use as a file name. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.png$/;
const OWNER = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;

/** The name a screen's image is attached under: `before-<name>` or `after-<name>`. */
export const attachedName = (side, name) => `${side}-${name}`;

/**
 * The artifact's Markdown, or null when no screen changed. `screens` is `{ name, isNew }`, where a
 * new screen has no before image. `note` is a line shown above the table.
 */
export function buildArtifact({ screens, note = "" }) {
  const rows = screens
    .filter((s) => SAFE_NAME.test(s.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (rows.length === 0) return null;
  const img = (side, name) => `![${side}](${attachedName(side, name)})`;
  return [
    "# Before and after",
    "",
    ...(note ? [note, ""] : []),
    "| Screen | Before | After |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ name, isNew }) =>
        `| \`${name}\` | ${isNew ? "new" : img("before", name)} | ${img("after", name)} |`,
    ),
    "",
  ].join("\n");
}

/** The description's one line (markers included) linking to the PR's Artifacts tab. */
export function buildLink({ owner, repo, number, count }) {
  if (!OWNER.test(owner) || !REPO.test(repo)) throw new Error(`bad repo: ${owner}/${repo}`);
  if (!Number.isInteger(number) || number < 1) throw new Error(`bad PR number: ${number}`);
  const screens = count === 1 ? "1 changed screen" : `${count} changed screens`;
  const url = `https://github.com/${owner}/${repo}/pull/${number}/artifacts`;
  return `${START}\n**Before and after:** ${screens} in the [Before and after artifact](${url}) (information only; the Artifacts tab is a GitHub preview).\n${END}`;
}

/** `body` with its marked section replaced by `section` (appended when absent; removed when null). */
export function replaceSection(body, section) {
  const text = String(body ?? "");
  const start = text.indexOf(START);
  const end = text.indexOf(END, start + START.length);
  if (start !== -1 && end !== -1) {
    const before = text.slice(0, start).replace(/\s+$/, "");
    const after = text.slice(end + END.length).replace(/^\s+/, "");
    return [before, section, after].filter(Boolean).join("\n\n");
  }
  return section ? `${text.replace(/\s+$/, "")}\n\n${section}` : text;
}
