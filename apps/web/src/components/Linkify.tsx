import { Fragment } from "react";
import { splitTicketKeys, TicketKey, useProjectKeys } from "@/components/TicketKey";

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/g;
/** Trailing punctuation that ends a sentence, not the link ("see https://x.com/a."). */
const TRAILING = /[.,;:!?)\]}]+$/;

/**
 * Plain text with its `http(s)` links made clickable (AI-419). For untrusted text (agent output,
 * Andy's notes): React escapes the rest, only absolute http(s) URLs become links, and each opens
 * in a new tab without opener, referrer or follow, showing the full URL so Andy sees where it goes.
 * Ticket keys of known projects (`AI-423`) become ticket links too (AI-475).
 */
export function Linkify({ children }: { children: string }) {
  const projectKeys = useProjectKeys();
  const parts: React.ReactNode[] = [];
  const text = (t: string) => {
    for (const p of splitTicketKeys(t, projectKeys))
      parts.push(typeof p === "string" ? p : <TicketKey ticketKey={p.ticketKey} />);
  };
  let last = 0;
  for (const m of children.matchAll(URL_IN_TEXT)) {
    const url = m[0].replace(TRAILING, "");
    const at = m.index;
    if (!isHttpUrl(url)) continue;
    text(children.slice(last, at));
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
  text(children.slice(last));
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
