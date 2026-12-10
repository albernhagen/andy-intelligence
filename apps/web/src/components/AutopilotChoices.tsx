import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useDigest } from "@/lib/queries";

/**
 * What Autopilot chose for Andy in the last 24 hours (AI-721, from the digest): each choice, the
 * recommendation it followed, its item's page and Undo in Settings → Automation.
 */
export function AutopilotChoices({ projectId }: { projectId: string }): ReactNode {
  const digest = useDigest(projectId, 24);
  const choices = digest.data?.autopilot ?? [];
  if (choices.length === 0) return null;
  return (
    <section aria-label="Autopilot's choices" className="space-y-2 rounded-lg bg-raised p-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        Autopilot's choices
        <Badge className="tabular-nums">{choices.length}</Badge>
      </h3>
      <ul className="space-y-1.5 text-sm">
        {choices.map((c) => (
          <li key={c.actionId}>
            <InAppLink href={c.href}>
              {c.what}: {c.subject}
            </InAppLink>
            {c.undone && <span className="text-muted-foreground"> (you undid it)</span>}
            <span className="block text-xs text-muted-foreground">{c.reason}</span>
          </li>
        ))}
      </ul>
      <Button asChild variant="outline" size="sm" className="h-11 sm:h-8">
        <Link to="/p/$projectId/settings" params={{ projectId }} hash="automation">
          Review or undo in Settings
        </Link>
      </Button>
    </section>
  );
}

/** An app path with an optional `#section`, through the router. */
function InAppLink({ href, children }: { href: string; children: ReactNode }): ReactNode {
  const [to, hash] = href.split("#");
  return (
    <Link to={to} hash={hash} className="underline-offset-2 hover:underline">
      {children}
    </Link>
  );
}
