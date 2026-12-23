import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { splitTicketKeys, TicketKey, useProjectKeys } from "@/components/TicketKey";

/**
 * Markdown for untrusted ticket text: descriptions, comments and questions, partly agent-written
 * (ADR-0059: UX foundation, row "Markdown"; threat model, SPA row). Safe by construction:
 * - react-markdown builds React elements and never raw HTML: without `rehype-raw` (never add
 *   it), HTML in the source shows as literal text.
 * - Only http, https and mailto URLs survive `safeUrl`; any other link renders as plain text.
 * - No image is ever loaded: an image becomes a link labelled with its alt text.
 * - Links open in a new tab, without an opener or referrer, and show their host.
 * - Ticket keys of known projects (`AI-423`) in plain text become in-app ticket links (AI-475).
 * - GitHub-flavoured markdown (AI-543): tables, strikethrough, task lists and bare URLs as links.
 * Use it for every piece of free text the UI shows; `InlineMarkdown` for one-line spots.
 */
export function Markdown({ children, className, breaks = false }: MarkdownProps) {
  const projectKeys = useProjectKeys();
  return (
    <div
      className={cn(
        "space-y-2 wrap-anywhere",
        breaks && "[&_li]:whitespace-pre-line [&_p]:whitespace-pre-line",
        "[&_table]:block [&_table]:overflow-x-auto [&_table]:text-xs [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-medium [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1",
        "[&_del]:text-muted-foreground [&_li:has(>input)]:list-none [&_li>input]:mr-1",
        "[&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5 [&_li]:my-0.5",
        "[&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_h4]:font-medium",
        "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-xs",
        "[&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-2 [&_pre_code]:p-0",
        "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
        "[&_hr]:border-border",
        className,
      )}
    >
      <ReactMarkdown
        urlTransform={markdownUrl}
        components={COMPONENTS}
        remarkPlugins={[remarkGfm, [remarkTicketKeys, projectKeys]]}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

interface MarkdownProps {
  children: string;
  className?: string;
  /** Keep single line breaks, as chat and typed notes mean them (GitHub comments do too). */
  breaks?: boolean;
}

/** Inline-only elements: anything else (headings, lists, code blocks…) unwraps to its text. */
const INLINE_ELEMENTS = ["p", "a", "code", "em", "strong", "del", "br", "img"];
const INLINE_TEXT_ELEMENTS = ["p", "code", "em", "strong", "del", "br"];

/**
 * One-line markdown for rows, headlines and reasons (AI-543): `code`, emphasis and links render;
 * block structure flattens into the line, so it sits in a sentence or a flex row. Same safety as
 * `Markdown`.
 */
export function InlineMarkdown({
  children,
  className,
  noLinks = false,
}: Omit<MarkdownProps, "breaks"> & {
  /** Inside a link or button (titles on cards): links and ticket keys stay plain text. */
  noLinks?: boolean;
}) {
  const projectKeys = useProjectKeys();
  return (
    <span
      className={cn(
        "wrap-anywhere [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-[0.85em]",
        className,
      )}
    >
      <ReactMarkdown
        urlTransform={markdownUrl}
        components={INLINE_COMPONENTS}
        allowedElements={noLinks ? INLINE_TEXT_ELEMENTS : INLINE_ELEMENTS}
        unwrapDisallowed
        remarkPlugins={noLinks ? [remarkGfm] : [remarkGfm, [remarkTicketKeys, projectKeys]]}
      >
        {children}
      </ReactMarkdown>
    </span>
  );
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** The URL if it is absolute http(s) or mailto, else "" (relative, javascript:, data: …). */
export function safeUrl(url: string): string {
  try {
    return ALLOWED_PROTOCOLS.has(new URL(url).protocol) ? url : "";
  } catch {
    return "";
  }
}

/** The href of a ticket-key link `remarkTicketKeys` made: `ticket:AI-1`. */
const TICKET_HREF = "ticket:";
const WHOLE_KEY = /^[A-Z][A-Z0-9]{0,9}-\d+$/;

function markdownUrl(url: string): string {
  return url.startsWith(TICKET_HREF) && WHOLE_KEY.test(url.slice(TICKET_HREF.length))
    ? url
    : safeUrl(url);
}

/** Minimal mdast: only what the ticket-key pass reads and writes. */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

/** Nodes whose text is not prose: code, and text that is already a link. */
const NO_KEYS = new Set(["code", "inlineCode", "link", "linkReference", "definition", "html"]);

/** A remark plugin: ticket keys of known projects in text become `ticket:` links. */
function remarkTicketKeys(projectKeys: ReadonlySet<string>) {
  const walk = (node: MdNode) => {
    if (!node.children || NO_KEYS.has(node.type)) return;
    node.children = node.children.flatMap((child): MdNode[] => {
      if (child.type !== "text" || child.value === undefined) {
        walk(child);
        return [child];
      }
      return splitTicketKeys(child.value, projectKeys).map((p) =>
        typeof p === "string"
          ? { type: "text", value: p }
          : {
              type: "link",
              url: TICKET_HREF + p.ticketKey,
              children: [{ type: "text", value: p.ticketKey }],
            },
      );
    });
  };
  return (tree: MdNode) => walk(tree);
}

function SafeLink({ href, children }: { href?: string | undefined; children: React.ReactNode }) {
  if (!href) return <span>{children}</span>;
  if (href.startsWith(TICKET_HREF)) return <TicketKey ticketKey={href.slice(TICKET_HREF.length)} />;
  const url = new URL(href);
  return (
    <>
      <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="underline">
        {children}
      </a>
      {url.host && <span className="ml-1 text-xs text-muted-foreground">({url.host})</span>}
    </>
  );
}

// Headings are capped at the design's sizes (design.md: "Type"); `node` is dropped from props.
const heading = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") =>
  function Heading({ children }: { children?: React.ReactNode }) {
    return <Tag className="text-sm">{children}</Tag>;
  };

const COMPONENTS: Components = {
  a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
  img: ({ src, alt }) => (
    <SafeLink href={typeof src === "string" ? src : undefined}>{alt || "image"}</SafeLink>
  ),
  h1: heading("h1"),
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  h5: heading("h5"),
  h6: heading("h6"),
};

/** Paragraphs become spaced spans, so inline text stays on its line. */
const INLINE_COMPONENTS: Components = {
  ...COMPONENTS,
  p: ({ children }) => <span className="[&+span]:ml-1">{children}</span>,
};
