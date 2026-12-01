// Before-and-after table in a PR description (ADR-0153, AI-464: ADR-0176). The screenshot report
// (scripts/screenshot-report.mjs) builds it from the screens CI rendered differently on the PR
// than on its base: one row per screen, the base's render beside the PR's. Both are files on the
// storage branch, linked by raw URL and pinned to a commit SHA, so a row stays true after the PR
// branch is deleted. Image names come from a PR's run: only safe names are printed or linked.

export const START = "<!-- before-after:start -->";
export const END = "<!-- before-after:end -->";
const HEADING = "## Before and after";

/** An image name safe to print and to put in a URL. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.png$/;
const SHA = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;
const FOLDER = /^(?!.*\.\.)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** The raw file URL of `path` at commit `sha`. */
export function rawUrl({ owner, repo }, sha, path) {
  return `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${path}`;
}

/**
 * The table section (markers included), or null when no screen changed. `sha` is the storage
 * commit that holds `<folder>/before/<name>` and `<folder>/after/<name>`; `screens` is
 * `{ name, isNew }`, where a new screen has no before image.
 * `note` is a line shown above the table.
 */
export function buildTable({ owner, repo, sha, folder, screens, note = "" }) {
  if (!OWNER.test(owner) || !REPO.test(repo)) throw new Error(`bad repo: ${owner}/${repo}`);
  if (!SHA.test(sha)) throw new Error("the storage commit must be a full SHA");
  if (!FOLDER.test(folder)) throw new Error(`bad folder: ${folder}`);
  const rows = screens
    .filter((s) => SAFE_NAME.test(s.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (rows.length === 0) return null;
  const url = (side, name) => rawUrl({ owner, repo }, sha, `${folder}/${side}/${name}`);
  return [
    START,
    HEADING,
    "",
    ...(note ? [note, ""] : []),
    "| Screen | Before | After |",
    "| --- | --- | --- |",
    ...rows.map(
      ({ name, isNew }) =>
        `| \`${name}\` | ${isNew ? "new" : `![before](${url("before", name)})`} | ![after](${url("after", name)}) |`,
    ),
    END,
  ].join("\n");
}

/** `body` with its table replaced by `table` (appended when absent; removed when null). */
export function replaceSection(body, table) {
  const text = String(body ?? "");
  const start = text.indexOf(START);
  const end = text.indexOf(END, start + START.length);
  if (start !== -1 && end !== -1) {
    const before = text.slice(0, start).replace(/\s+$/, "");
    const after = text.slice(end + END.length).replace(/^\s+/, "");
    return [before, table, after].filter(Boolean).join("\n\n");
  }
  return table ? `${text.replace(/\s+$/, "")}\n\n${table}` : text;
}
