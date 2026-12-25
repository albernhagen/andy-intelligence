import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ToleranceLimitReview, ToleranceLimitsReview } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { unwrap, useApi } from "@/lib/api";

/**
 * The tolerance limits review (AI-1250): each limit the weekly outcome guard drops the Tolerance
 * on, over the last 12 finished weeks of every project, with a recommendation once there is
 * enough data. A limit changes only when Andy presses Accept.
 */

const value = (l: Pick<ToleranceLimitReview, "share">, n: number) =>
  l.share ? `${Math.round(n * 100)}%` : String(n);

const limitText = (l: ToleranceLimitReview, n: number | null) =>
  n === null
    ? "differs by project"
    : `${l.worse === "below" ? "at least" : "at most"} ${value(l, n)}`;

const weekLabel = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export function useToleranceReview() {
  const api = useApi();
  return useQuery({
    queryKey: ["tolerance-review"],
    queryFn: async (): Promise<ToleranceLimitsReview> =>
      unwrap(await api.GET("/api/tolerance-review")),
  });
}

export function ToleranceReview() {
  const review = useToleranceReview();
  if (review.error)
    return (
      <QueryError
        error={review.error}
        what="the tolerance limits review"
        onRetry={() => void review.refetch()}
      />
    );
  if (!review.data) return null;
  const { data } = review;
  // The last day of the last week: `to` is the Monday after it.
  const last = new Date(Date.parse(data.to) - 24 * 3_600_000).toISOString();
  return (
    <section
      aria-label="Tolerance limits review"
      className="min-w-0 space-y-2 rounded-lg border border-border bg-raised p-3"
    >
      <h3 className="heading-section">Tolerance limits review</h3>
      <p className="text-xs text-muted-foreground">
        The limits that lower a project&apos;s Tolerance, against the weeks from{" "}
        {weekLabel(data.from)} to {weekLabel(last)} in {data.projects.length}{" "}
        {data.projects.length === 1 ? "project" : "projects"}. A week whose numbers were not fully
        read counts as no value. A limit changes only when you accept its recommendation.
      </p>
      {data.partial && (
        <p className="text-xs text-muted-foreground">
          <Badge variant="attention">Partial</Badge> Only the first {data.projects.length} projects
          are counted: a read cap was reached.
        </p>
      )}
      <ul className="space-y-2">
        {data.limits.map((l) => (
          <LimitRow key={l.outcome} limit={l} minWeeks={data.minWeeks} />
        ))}
      </ul>
    </section>
  );
}

function LimitRow({ limit: l, minWeeks }: { limit: ToleranceLimitReview; minWeeks: number }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const accept = useMutation({
    mutationFn: async (limit: number) =>
      unwrap(
        await api.POST("/api/tolerance-review/accept", { body: { outcome: l.outcome, limit } }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["tolerance-review"] }),
  });
  const rec = l.recommendation;
  const crossedIn = l.crossedIn.map((c) => `${c.key} (${c.weeks})`).join(", ");
  return (
    <li className="space-y-1 border-t border-border pt-2 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">{l.label}</span>
        <span className="tabular-nums text-muted-foreground">Limit {limitText(l, l.current)}</span>
      </div>
      <p className="text-xs tabular-nums text-muted-foreground">
        {l.weeksWithValue} project-weeks with a value · crossed {l.crossings}
        {crossedIn ? ` (${crossedIn})` : ""} · {l.drops} Tolerance{" "}
        {l.drops === 1 ? "drop" : "drops"}, {l.restores} restored
      </p>
      {rec === null ? (
        <p className="text-xs text-muted-foreground">
          Not enough data: {l.weeksWithValue} of the {minWeeks} project-weeks with a value it needs.
          No recommendation yet.
        </p>
      ) : rec.action === "keep" ? (
        <p className="text-xs">
          <Badge variant="success">Keep</Badge> {rec.why}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant="attention">Change</Badge>
          <span>
            To {limitText(l, rec.limit)}. {rec.why}
          </span>
          <ActionButton
            mutation={accept}
            variables={rec.limit}
            pending="Accepting…"
            done={(d) => `Changed in ${d.projects.join(", ")}.`}
            size="sm"
            variant="outline"
          >
            Accept
          </ActionButton>
        </div>
      )}
    </li>
  );
}
