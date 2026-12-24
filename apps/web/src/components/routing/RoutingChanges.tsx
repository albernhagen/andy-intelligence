import type { ConfigChange } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { ActionButton, type ButtonMutation } from "@/components/ui/action-button";
import { useRevertRoutingChange, useRoutingChanges } from "@/lib/routing-queries";
import { dateTime } from "@/lib/format";
import { routingPartName } from "./routing-diff";

/**
 * Global routing's change log (AI-275): what each save changed, who, when and why, with Revert.
 * A revert writes the before values back through the normal save (validated and logged as a new
 * change); it is refused, with the reason, when a later change touched the same parts. A
 * project's routing changes are in its settings page's Changes list.
 */
export function RoutingChanges({ onReverted }: { onReverted: () => void }) {
  const changes = useRoutingChanges();
  const revert = useRevertRoutingChange();
  return (
    <section aria-label="Global changes" className="space-y-2">
      <h3 className="heading-section">Changes</h3>
      {changes.isError && (
        <QueryError
          error={changes.error}
          what="the routing changes"
          onRetry={() => void changes.refetch()}
        />
      )}
      {changes.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">No global routing changes yet.</p>
      )}
      {changes.data && changes.data.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {changes.data.map((c) => (
            <ChangeRow
              key={c.id}
              change={c}
              revert={revert}
              onReverted={onReverted}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function ChangeRow({
  change,
  revert,
  onReverted,
}: {
  change: ConfigChange;
  /** The revert write, shared by every row: the clicked row shows its pending and error. */
  revert: ButtonMutation<unknown, string>;
  onReverted: () => void;
}) {
  return (
    <li aria-label={`Change ${change.id}`} className="flex items-start gap-2 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p>Routing: {Object.keys(change.diff).map(routingPartName).join(", ")} changed</p>
        <p className="text-xs text-muted-foreground">
          {change.actor === "andy" ? "Andy" : change.actor} · {dateTime(change.createdAt)}
          {change.reason && ` · ${change.reason}`}
        </p>
      </div>
      {change.status === "applied" ? (
        <ActionButton
          mutation={revert}
          variables={change.id}
          pending="Reverting…"
          done={false}
          onDone={onReverted}
          size="sm"
          variant="outline"
          className="h-11 sm:h-8"
        >
          Revert
        </ActionButton>
      ) : (
        <span className="text-xs text-muted-foreground">
          {change.status === "reverted" ? "Reverted" : change.status}
        </span>
      )}
    </li>
  );
}
