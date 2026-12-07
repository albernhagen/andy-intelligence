import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { outsideInbox } from "@andy/domain";
import { Button } from "@/components/ui/button";
import { useNextActions } from "@/lib/next-actions";
import { InlineMarkdown } from "@/components/Markdown";

/**
 * The board's "What's next" card (AI-445): what Andy does next in this project, in order, each
 * with one button that opens where it is done: a red default branch, the next setup step
 * (AI-373), the milestone to approve (AI-430), and blocked tickets. Steps the inbox lists (its
 * items, epics to break down) are left out (AI-545): the inbox is where those are done. The
 * first action's button is the primary one. Nothing else to do: it says so in one line.
 * Shows nothing while loading or when the read fails (the board below has its own error).
 *
 * On a phone it sits below the board's stage, so the first ticket stays near the top (AI-337),
 * and is one line: the first action with its title cut to fit, and a "+N" button for the rest.
 */
export function WhatsNext({ projectId }: { projectId: string }) {
  const next = useNextActions(projectId);
  const [open, setOpen] = useState(false);
  if (!next.data) return null;
  const actions = outsideInbox(next.data.actions);
  if (actions.length === 0)
    return (
      <section
        aria-label="What's next"
        className="px-1 text-sm text-muted-foreground max-sm:order-last"
      >
        What's next: nothing outside the inbox.
      </section>
    );
  const more = actions.length - 1;
  return (
    <section
      aria-label="What's next"
      className="rounded-lg border border-border bg-raised px-3 py-2 max-sm:order-last max-sm:py-0.5"
    >
      <h3 className="text-xs font-medium text-muted-foreground max-sm:sr-only">What's next</h3>
      <ul className="divide-y divide-border">
        {actions.map((a, i) => (
          <li
            key={a.kind}
            className={`flex items-center justify-between gap-x-4 gap-y-1 py-1.5 max-sm:gap-x-2 max-sm:py-1 sm:flex-wrap ${
              i > 0 && !open ? "max-sm:hidden" : ""
            }`}
          >
            <p className={`min-w-0 text-sm ${open ? "" : "max-sm:truncate"}`}>
              <span className="font-medium">{a.title}</span>
              {a.detail && (
                <span className="text-muted-foreground">
                  {" "}
                  · <InlineMarkdown>{a.detail}</InlineMarkdown>
                </span>
              )}
            </p>
            <span className="flex shrink-0 items-center gap-2">
              <Button
                asChild
                size="sm"
                variant={i === 0 ? "default" : "outline"}
                className="h-11 sm:h-8"
              >
                {a.href.startsWith("https://") ? (
                  // AI-505: a step done on the code host (main's checks) opens there.
                  <a href={a.href} target="_blank" rel="noopener noreferrer">
                    {a.linkLabel}
                  </a>
                ) : (
                  <InAppLink href={a.href}>{a.linkLabel}</InAppLink>
                )}
              </Button>
              {i === 0 && more > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-11 min-w-11 px-2 sm:hidden"
                  aria-expanded={open}
                  aria-label={open ? "Show fewer next actions" : `Show ${more} more next actions`}
                  onClick={() => setOpen(!open)}
                >
                  {open ? "Less" : `+${more}`}
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A link inside the app; a `?query` (the board's `?view=blocked`, AI-542) goes as its search. */
function InAppLink({ href, children }: { href: string; children: string }) {
  const [path, query] = href.split("?", 2);
  const search = query ? Object.fromEntries(new URLSearchParams(query)) : undefined;
  return (
    <Link to={path} search={search as never}>
      {children}
    </Link>
  );
}
