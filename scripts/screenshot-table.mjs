// Before-and-after report for a PR (ADR-0153, AI-464: ADR-0176, AI-970: ADR-0398). The screenshot
// report (scripts/screenshot-report.mjs) publishes the screens CI rendered differently on the PR
// than on its base as a pull request artifact: a Markdown table, one row per screen, the base's
// render beside the PR's. The images are local files when the table is built; GitHub's
// `gh pr-artifact publish --attach` uploads them and swaps in their attachment URLs. The PR
// description keeps one line between the markers that points to the artifact. Image names come
// from a PR's run: only safe names are printed or linked.

export const START = "<!-- before-after:start -->";
export const END = "<!-- before-after:end -->";
/** Hidden in the link section: the artifact's number, so a later run can delete it. */
const NUMBER_MARK = /<!-- before-after:artifact (\d{1,9}) -->/;

/** An image name safe to print and to put in a URL. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.png$/;
const SHA = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;

/** The local file name a screen's `side` image is staged under before upload. */
export const stagedName = (side, name) => `${side}-${name}`;

/**
 * The artifact's Markdown, or null when no screen changed. `screens` is `{ name, isNew }`, where a
 * new screen has no before image; images are named by `stagedName`. `note` is shown above.
 */
export function buildReport({ screens, note = "" }) {
  const rows = screens
    .filter((s) => SAFE_NAME.test(s.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (rows.length === 0) return null;
  return [
    "# Before and after",
    "",
    ...(note ? [note, ""] : []),
    "| Screen | Before | After |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ name, isNew }) =>
        `| \`${name}\` | ${isNew ? "new" : `![before](${stagedName("before", name)})`} | ![after](${stagedName("after", name)}) |`,
    ),
    "",
  ].join("\n");
}

/** The PR's Artifacts tab. */
export function artifactsUrl({ owner, repo, pr }) {
  if (!OWNER.test(owner) || !REPO.test(repo)) throw new Error(`bad repo: ${owner}/${repo}`);
  if (!Number.isInteger(pr) || pr < 1) throw new Error("bad PR number");
  return `https://github.com/${owner}/${repo}/pull/${pr}/artifacts`;
}

/**
 * The description's section (markers included): one line pointing to artifact `number`, which
 * shows `count` screens rendered at `sha`.
 */
export function buildLink({ owner, repo, pr, sha, number, count }) {
  if (!SHA.test(sha)) throw new Error("the rendered commit must be a full SHA");
  if (!Number.isInteger(number) || number < 1) throw new Error("bad artifact number");
  const screens = count === 1 ? "1 screen looks" : `${count} screens look`;
  return [
    START,
    `**Before and after:** ${screens} different at ${sha.slice(0, 7)} than on the base; see \`before-and-after\` on the [Artifacts tab](${artifactsUrl({ owner, repo, pr })}). Information only: it fails no check.`,
    `<!-- before-after:artifact ${number} -->`,
    END,
  ].join("\n");
}

/**
 * The section saying the report could not be published, linking the run that tried. `number`,
 * the artifact an earlier run published, stays hidden in it so a later run can still delete it.
 */
export function buildFailure({ sha, runUrl, number = null }) {
  if (!SHA.test(sha)) throw new Error("the rendered commit must be a full SHA");
  const run = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(runUrl ?? "")
    ? `; see [the report run](${runUrl})`
    : "";
  return [
    START,
    `**Before and after:** the changed screens at ${sha.slice(0, 7)} could not be published${run}. Information only: it fails no check.`,
    ...(Number.isInteger(number) && number > 0 ? [`<!-- before-after:artifact ${number} -->`] : []),
    END,
  ].join("\n");
}

/** The section between the markers, or "" when there is none. */
function section(body) {
  const text = String(body ?? "");
  const start = text.indexOf(START);
  const end = text.indexOf(END, start + START.length);
  return start !== -1 && end !== -1 ? text.slice(start, end) : "";
}

/** The artifact number the description's section names, or null. */
export function artifactNumberIn(body) {
  const match = NUMBER_MARK.exec(section(body));
  return match ? Number(match[1]) : null;
}

/** `body` with its section replaced by `next` (appended when absent; removed when null). */
export function replaceSection(body, next) {
  const text = String(body ?? "");
  const start = text.indexOf(START);
  const end = text.indexOf(END, start + START.length);
  if (start !== -1 && end !== -1) {
    const before = text.slice(0, start).replace(/\s+$/, "");
    const after = text.slice(end + END.length).replace(/^\s+/, "");
    return [before, next, after].filter(Boolean).join("\n\n");
  }
  return next ? `${text.replace(/\s+$/, "")}\n\n${next}` : text;
}
