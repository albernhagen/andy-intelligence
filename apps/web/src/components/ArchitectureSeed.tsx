import { ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Loading, QueryError } from "@/components/Status";
import { errorText } from "@/lib/api";
import { showsError } from "@/lib/live";
import { useArchitectureStatus, useSeedArchitecture } from "@/lib/baseline-queries";

/** Colour never carries meaning alone (design.md): each badge says its state in words. */
const MARKERS = {
  present: { text: "Present", variant: "success" },
  missing: { text: "Missing", variant: "attention" },
  stale: { text: "Out of date", variant: "attention" },
} as const;

/**
 * The project's architecture foundation (AI-494), in Project settings → Setup: the overview,
 * the first ADR and the AGENTS.md Architecture block review agents judge against. Approving the
 * plan opens the PR on its own; Open architecture PR is for projects set up before that (MEDI)
 * and for a refreshed AGENTS.md block. MCP: `architecture_status`, `seed_architecture`.
 */
export function ArchitectureSeed({ projectId }: { projectId: string }) {
  const status = useArchitectureStatus(projectId);
  const seed = useSeedArchitecture(projectId);
  if (status.isPending) return <Loading />;
  if (status.data === undefined || showsError(status))
    return (
      <QueryError
        error={status.error}
        what="the architecture foundation"
        onRetry={() => void status.refetch()}
      />
    );
  const data = status.data;
  const result = seed.data;
  return (
    <section aria-labelledby="architecture-heading" className="space-y-2">
      <h3 id="architecture-heading" className="heading-section">
        Architecture foundation
      </h3>
      <p className="text-xs text-muted-foreground">
        An overview, a first ADR and the layering, testing and ADR rules in AGENTS.md, rendered from
        the brief, so build and review agents have a design to follow and judge against.
      </p>
      {!data.readable ? (
        <p className="text-sm text-muted-foreground">Can't read the repo: {data.problem}</p>
      ) : (
        <>
          <ul
            aria-label="Architecture files"
            className="divide-y divide-border rounded-md border border-border"
          >
            {data.files.map((f) => {
              const marker = MARKERS[f.state];
              return (
                <li key={f.path} className="flex flex-wrap items-baseline gap-2 px-3 py-2 text-sm">
                  <Badge variant={marker.variant}>{marker.text}</Badge>
                  <code className="text-xs">{f.path}</code>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              // One PR per visit: the files stay missing on the default branch until it merges.
              disabled={data.blocked !== null || seed.isPending || result?.status === "opened"}
              title={data.blocked ?? "Open one PR with what is missing"}
              onClick={() => seed.mutate()}
            >
              {seed.isPending ? "Opening…" : "Open architecture PR"}
            </Button>
            {data.blocked !== null && result === undefined && (
              <span className="text-xs text-muted-foreground">No PR: {data.blocked}.</span>
            )}
            {result?.status === "opened" && (
              <a
                href={result.pullRequest.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-sm underline"
              >
                PR #{result.pullRequest.number} opened <ExternalLink className="size-3" />
              </a>
            )}
            {result?.status === "nothing_to_do" && (
              <span className="text-xs text-muted-foreground">No PR: {result.reason}.</span>
            )}
            {seed.error && (
              <span className="text-xs text-destructive">{errorText(seed.error)}</span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
