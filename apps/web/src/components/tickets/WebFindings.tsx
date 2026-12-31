import type { Ticket } from "@andy/contracts";
import { useTicketSave } from "@/components/InlineEdit";
import { Button } from "@/components/ui/button";
import { httpsHref } from "@/components/Runs";

/** The section's title, as its toast names it. */
const TITLE = "Found on the web";

/**
 * AI-1472 (ADR-0743): the facts refine found on the web, each with its source, as the build gets
 * them. Untrusted text, so shown plain. Remove drops them all, with Undo in the toast.
 */
export function WebFindings({ ticket: t }: { ticket: Ticket }) {
  const s = useTicketSave(t, TITLE);
  if (!t.webFindings || t.webFindings.length === 0) return null;
  return (
    <section aria-label={TITLE} className="space-y-2">
      <h3 className="heading-section">{TITLE}</h3>
      <p className="max-w-prose text-xs text-muted-foreground">
        Refine looked these up. The build gets them with their sources; it can&apos;t search itself.
      </p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {t.webFindings.map((f) => (
          <li key={`${f.url}:${f.claim}`} className="wrap-anywhere">
            {f.claim}{" "}
            <a
              href={httpsHref(f.url)}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
            >
              {new URL(f.url).hostname}
            </a>
          </li>
        ))}
      </ul>
      <Button
        size="sm"
        variant="outline"
        disabled={s.pending}
        onClick={() => s.save({ webFindings: null })}
      >
        Remove
      </Button>
      {s.error}
    </section>
  );
}
