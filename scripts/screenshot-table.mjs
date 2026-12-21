// Before and after, for a PR (ADR-0153, AI-464: ADR-0176, AI-970: ADR-0391). The screenshot report
// (scripts/screenshot-report.mjs) builds it from the screens CI rendered differently on the PR
// than on its base. `buildPage` writes the HTML document published as the PR's "Before and after"
// pull request artifact: one row per screen, the base's render beside the PR's, each image inline
// as a `data:` URL, so nothing is stored on a branch. `buildLink` writes the one line the PR
// description keeps, between the markers, linking to the PR's Artifacts tab. Image names come
// from a PR's run: only safe names are printed, and every printed value is HTML-escaped.

export const START = "<!-- before-after:start -->";
export const END = "<!-- before-after:end -->";
export const TITLE = "Before and after";

/** An image name safe to print and to put in a URL. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.png$/;
const URL_PREFIX = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*\//;

const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const dataUrl = (png) => `data:image/png;base64,${png.toString("base64")}`;

/**
 * The artifact's HTML, or null when no screen has a safe name. `screens` is
 * `{ name, before: Buffer | null, after: Buffer }`, where a new screen has no before image.
 * `note` is a line shown above the table. No script, no outside URL.
 */
export function buildPage({ screens, note = "" }) {
  const rows = screens
    .filter((s) => SAFE_NAME.test(s.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (rows.length === 0) return null;
  const img = (side, name, png) =>
    `<img alt="${side}: ${escapeHtml(name)}" src="${dataUrl(png)}" style="max-width:100%">`;
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${TITLE}</title>`,
    "<style>table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px;vertical-align:top;text-align:left}</style>",
    "</head><body>",
    `<h2>${TITLE}</h2>`,
    ...(note ? [`<p>${escapeHtml(note)}</p>`] : []),
    "<table><thead><tr><th>Screen</th><th>Before</th><th>After</th></tr></thead><tbody>",
    ...rows.map(
      ({ name, before, after }) =>
        `<tr><td><code>${escapeHtml(name)}</code></td><td>${before ? img("before", name, before) : "new"}</td><td>${img("after", name, after)}</td></tr>`,
    ),
    "</tbody></table>",
    "</body></html>",
  ].join("\n");
}

/** The description's section (markers included): one line linking to the artifact. */
export function buildLink({ url, screens, shortSha }) {
  if (!URL_PREFIX.test(url)) throw new Error("the link must be to a PR on github.com");
  if (!Number.isInteger(screens) || screens < 1) throw new Error("no changed screen to link");
  if (!/^[0-9a-f]{7}$/.test(shortSha)) throw new Error("bad commit");
  const count = screens === 1 ? "1 changed screen" : `${screens} changed screens`;
  return [
    START,
    `**${TITLE}:** ${count} at ${shortSha}, on this PR's [Artifacts tab](${url}) (a GitHub preview: turn it on under Feature preview to see the tab). Information only: it fails no check.`,
    END,
  ].join("\n");
}

/** `body` with its section replaced by `section` (appended when absent; removed when null). */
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
