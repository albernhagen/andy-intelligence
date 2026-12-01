import { Fragment } from "react";

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/g;
/** Trailing punctuation that ends a sentence, not the link ("see https://x.com/a."). */
const TRAILING = /[.,;:!?)\]}]+$/;

/**
 * Plain text with its `http(s)` links made clickable (AI-419). For untrusted text (agent output,
 * Andy's notes): React escapes the rest, only absolute http(s) URLs become links, and each opens
 * in a new tab without opener, referrer or follow, showing the full URL so Andy sees where it goes.
 */
export function Linkify({ children }: { children: string }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of children.matchAll(URL_IN_TEXT)) {
    const url = m[0].replace(TRAILING, "");
    const at = m.index;
    if (!isHttpUrl(url)) continue;
    parts.push(children.slice(last, at));
    parts.push(
      <a
        key={at}
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="break-all underline"
      >
        {url}
      </a>,
    );
    last = at + url.length;
  }
  parts.push(children.slice(last));
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>{p}</Fragment>
      ))}
    </>
  );
}

function isHttpUrl(text: string): boolean {
  try {
    const { protocol } = new URL(text);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
