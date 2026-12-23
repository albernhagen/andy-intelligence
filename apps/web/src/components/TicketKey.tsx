import { createContext, useContext, useMemo } from "react";
import { Link } from "@tanstack/react-router";
import { projectOfKey } from "@andy/domain";
import { useProjects } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { TicketPreview } from "@/components/TicketPreview";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Ticket keys are links (AI-475): wherever the UI shows a key like `AI-423`, it opens that ticket.
 * Every ticket-key link goes through `TicketKey`, so they look and behave the same, and each shows
 * a preview card on hover or focus (AI-956) so a cut-off title can be read without a click.
 */

/** Hover this long before the preview opens, so moving the pointer across a list opens nothing. */
const PREVIEW_DELAY_MS = 400;

/** A ticket key: a project key (a capital, then up to 9 capitals or digits), a dash, a number. */
export const TICKET_KEY_PATTERN = /\b([A-Z][A-Z0-9]{0,9})-(\d+)\b/g;

/** `KEY: title` links underline on hover, like other list links; a bare key is always underlined. */
const TITLED_CLASS = "underline-offset-2 hover:underline";
const BARE_CLASS =
  "tabular-nums underline decoration-dotted underline-offset-2 hover:decoration-solid";

/**
 * A link to a ticket, labelled with its key, or `KEY: title` when `title` is given (the key
 * muted). `projectId` defaults to the key's own project; the ticket route moves a key to its
 * project's path anyway. A click does not reach a clickable row the link sits in.
 */
export function TicketKey({
  ticketKey,
  projectId,
  title,
  className,
  keyClassName,
  "aria-label": ariaLabel,
  navOpen,
}: {
  ticketKey: string;
  projectId?: string | undefined;
  title?: string | null;
  className?: string;
  /** With `title`: classes for the key part (default muted). */
  keyClassName?: string;
  "aria-label"?: string;
  /** The detail's open target for the inbox's `o` / Enter keys (`data-nav-open`). */
  navOpen?: boolean;
}) {
  const project = projectId ?? projectOfKey(ticketKey) ?? "";
  const link = (
    <Link
      to="/p/$projectId/t/$ticketRef"
      params={{ projectId: project, ticketRef: ticketKey }}
      onClick={(e) => e.stopPropagation()}
      data-ticket-key={ticketKey}
      data-nav-open={navOpen || undefined}
      aria-label={ariaLabel}
      className={cn(title ? TITLED_CLASS : BARE_CLASS, className)}
    >
      {title ? (
        <>
          <span className={keyClassName ?? "text-muted-foreground tabular-nums"}>{ticketKey}:</span>{" "}
          {title}
        </>
      ) : (
        ticketKey
      )}
    </Link>
  );
  return (
    <Tooltip delayDuration={PREVIEW_DELAY_MS}>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      {/* Not interactive: the link itself opens the ticket, and the card never covers a click. */}
      <TooltipContent className="pointer-events-none w-80 max-w-[calc(100vw-2rem)] px-3 py-2">
        <TicketPreview ticketKey={ticketKey} projectId={project} title={title} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The project keys that free text may link (`Linkify`, `Markdown`): only keys whose project
 * exists become links, so look-alikes such as `UTF-8` or `SHA-256` stay text. Empty outside
 * the app shell (a bare render), where nothing is linked.
 */
const ProjectKeysContext = createContext<ReadonlySet<string>>(new Set());

export function ProjectKeysProvider({ children }: { children: React.ReactNode }) {
  const { data } = useProjects();
  const keys = useMemo(() => new Set((data ?? []).map((p) => p.key)), [data]);
  return <ProjectKeysContext.Provider value={keys}>{children}</ProjectKeysContext.Provider>;
}

export function useProjectKeys(): ReadonlySet<string> {
  return useContext(ProjectKeysContext);
}

/** Splits text into strings and the ticket keys of known projects in it, in order. */
export function splitTicketKeys(
  text: string,
  projectKeys: ReadonlySet<string>,
): (string | { ticketKey: string })[] {
  if (projectKeys.size === 0) return [text];
  const parts: (string | { ticketKey: string })[] = [];
  let last = 0;
  for (const m of text.matchAll(TICKET_KEY_PATTERN)) {
    if (!projectKeys.has(m[1]!)) continue;
    parts.push(text.slice(last, m.index), { ticketKey: m[0] });
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return parts.filter((p) => p !== "");
}
