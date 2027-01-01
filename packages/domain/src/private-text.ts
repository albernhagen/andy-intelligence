import { DocsFilePath, type PendingSectionChange } from "@andy/contracts";
import { BRIEF_PATH } from "./brief-render";
import { SECTION_MAP_PATH, pathParts, resolveLayout } from "./sections";

/**
 * AI-1463 (ADR-0729): what may be private in text about to be published. Pattern matching: it
 * catches the common shapes, not a secret written some other way.
 */

/** Keys and tokens known by their shape. Global, for redaction; test with `search`. */
export const TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bya29\.[0-9A-Za-z_-]{20,}/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
];

/**
 * `text` with each token-shaped part replaced (AI-1555): what the platform shows instead of it
 * when it publishes a ticket's title. The stored ticket keeps its text. The placeholder is shorter
 * than any token shape, so redacting never makes a title longer.
 */
export const redactTokens = (text: string): string =>
  TOKEN_PATTERNS.reduce((out, pattern) => out.replace(pattern, "[redacted]"), text);

export const EMAIL_PATTERN =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;

/**
 * A value given to a secret's name, a bearer or basic token, or a password in a URL. The name may
 * sit inside a longer one (`dbPassword`, `SECRET_KEY`). An assigned value needs a digit, so prose
 * passes and so does a password of letters only.
 */
const ASSIGNED: readonly RegExp[] = [
  /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization)[\w-]{0,40}["'`]?\s*[:=]\s*["'`]?(?=[^\s"'`,;]*\d)[^\s"'`,;]{8,}/i,
  /\bbearer\s+(?=[a-z._~+/-]*\d)[a-z0-9._~+/-]{16,}/i,
  /\bauthorization["'`]?\s*[:=]\s*["'`]?basic\s+[a-z0-9+/]{8,}/i,
  /:\/\/[^\s/:@]*:[^\s/@]+@/,
];

/** A long run of letters and digits: a random key when it mixes lower case, upper case and digits. */
const LONG_RUN = /[A-Za-z0-9+]{32,}/g;
const isRandom = (run: string) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);

const holdsSecretOrEmail = (text: string) =>
  [...TOKEN_PATTERNS, ...ASSIGNED, EMAIL_PATTERN].some((p) => text.search(p) >= 0) ||
  (text.match(LONG_RUN) ?? []).some(isRandom);

/**
 * A URL with a scheme, a `www.` address, or a `//host.tld` link. The scheme's length is bounded,
 * so a long run of letters stays cheap to scan and nothing before a scheme hides it.
 */
const LINK =
  /[a-z][a-z0-9+.-]{0,40}:\/\/([^\s/\\?#"'`<>()|]*)|(?<![a-z0-9.@/-])(www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+)|(?<=^|[\s("'<=])\/\/((?:[a-z0-9-]+\.)+[a-z0-9-]+)/gim;

/** The hosts the text links to, lower case, without user or port. */
export function urlHosts(text: string): Set<string> {
  const hosts = new Set<string>();
  for (const [, authority, www, relative] of text.matchAll(LINK)) {
    const host = (authority ?? www ?? relative ?? "")
      .slice((authority?.lastIndexOf("@") ?? -1) + 1)
      .toLowerCase()
      .replace(/[.,;:!*_~\]}]+$/, "")
      .replace(/:\d+$/, "");
    if (host) hosts.add(host);
  }
  return hosts;
}

/**
 * Whether a pending change's text holds a secret or an email address, or links to a host that the
 * repo's docs don't already link to. "The docs" are the files behind the Product and Architecture
 * sections and the brief, as `read` returns them from the default branch: a fixed, small set, read
 * only when there is a link to judge. A read that throws passes through: the caller sends nothing.
 */
export async function mayHoldPrivateText(
  changes: readonly Pick<PendingSectionChange, "path" | "markdown">[],
  read: (file: string) => Promise<string | null>,
): Promise<boolean> {
  if (changes.some((c) => holdsSecretOrEmail(c.markdown))) return true;
  const linked = [...urlHosts(changes.map((c) => c.markdown).join("\n"))];
  if (linked.length === 0) return false;
  const { paths } = resolveLayout(await read(SECTION_MAP_PATH));
  const backing = [...Object.values(paths), ...changes.map((c) => c.path)]
    .map(pathParts)
    .filter((p) => p.kind !== "folder" && DocsFilePath.safeParse(p.file).success)
    .map((p) => p.file);
  const texts = await Promise.all([...new Set([BRIEF_PATH, ...backing])].map(read));
  const known = urlHosts(texts.join("\n"));
  return linked.some((host) => !known.has(host));
}
