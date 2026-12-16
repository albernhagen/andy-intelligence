import { Link, useRouterState } from "@tanstack/react-router";
import { loadScope, scopeFromPath, sectionFromPath } from "@/lib/scope";
import { viewLinks } from "@/lib/shell-routes";
import { cn } from "@/lib/utils";

const LABELS = { board: "Board views", insights: "Insights views" } as const;

/**
 * The views under Board (Stages, Plan, List) or Insights (State, Metrics, Releases), AI-775: links
 * beside the page title, each to its own URL, the one on screen marked current.
 */
export function ViewTabs({ under }: { under: "board" | "insights" }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const scope = scopeFromPath(pathname) ?? loadScope();
  const views = viewLinks(scope, under, sectionFromPath(pathname));
  return (
    // On a phone the tabs stay on one row and scroll sideways (AI-902: a fourth Board view), so
    // the controls beside them don't wrap onto a new line and push the first ticket down.
    <nav
      aria-label={LABELS[under]}
      className="flex flex-wrap gap-1 text-sm max-sm:min-w-0 max-sm:flex-1 max-sm:basis-0 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:[scrollbar-width:none]"
    >
      {views.map((v) => (
        <Link
          key={v.section}
          to={v.to}
          aria-current={v.current ? "page" : undefined}
          className={cn(
            "inline-flex h-11 items-center whitespace-nowrap rounded-md px-2 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:h-8",
            v.current && "bg-muted text-foreground",
          )}
        >
          {v.label}
        </Link>
      ))}
    </nav>
  );
}
