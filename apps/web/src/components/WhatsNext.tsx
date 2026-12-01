import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { useNextActions } from "@/lib/next-actions";

/**
 * The board's "What's next" card (AI-445): what Andy does next in this project, in order, each
 * with one button that opens where it is done: tickets waiting on him, the next setup step
 * (AI-373), the milestone to approve or the epic to draft tickets for (AI-430), and blocked
 * tickets. The first action's button is the primary one. Nothing to do: it says so in one line.
 * Shows nothing while loading or when the read fails (the board below has its own error).
 */
export function WhatsNext({ projectId }: { projectId: string }) {
  const next = useNextActions(projectId);
  if (!next.data) return null;
  const { actions } = next.data;
  if (actions.length === 0)
    return (
      <section aria-label="What's next" className="px-1 text-sm text-muted-foreground">
        What's next: nothing needs you.
      </section>
    );
  return (
    <section
      aria-label="What's next"
      className="rounded-lg border border-border bg-raised px-3 py-2"
    >
      <h3 className="text-xs font-medium text-muted-foreground">What's next</h3>
      <ul className="divide-y divide-border">
        {actions.map((a, i) => (
          <li
            key={a.kind}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5"
          >
            <p className="min-w-0 text-sm">
              <span className="font-medium">{a.title}</span>
              {a.detail && <span className="text-muted-foreground"> · {a.detail}</span>}
            </p>
            <Button
              asChild
              size="sm"
              variant={i === 0 ? "default" : "outline"}
              className="h-11 sm:h-8"
            >
              <Link to={a.href as string}>{a.linkLabel}</Link>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
