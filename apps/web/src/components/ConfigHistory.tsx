import type { ConfigChange } from "@andy/contracts";
import { ActionButton, type ButtonMutation } from "@/components/ui/action-button";
import { QueryError } from "@/components/Status";
import { useRevertSettingsChange, useSettingsChanges } from "@/lib/project-settings-queries";
import { settingLabel, settingValue } from "@/lib/settings-labels";
import { dateTime } from "@/lib/format";
import { routingPartName } from "./routing/routing-diff";

const button =
  "h-auto rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50 max-sm:min-h-11 max-sm:px-3";

/**
 * The project's settings changes (M4.12), newest first, on the settings page: who, when, what
 * changed (before → after) and why. Revert writes the before values back through the normal
 * settings rules (owner only), logged as a new change; the API refuses it when a field changed
 * since, and the error names the newer change.
 */
export function ConfigHistory({ projectId }: { projectId: string }) {
  const changes = useSettingsChanges(projectId);
  const revert = useRevertSettingsChange(projectId);
  const list = changes.data ?? [];

  return (
    // Titled by the settings page's "Changes" section (AI-372).
    <section aria-label="Changes" className="space-y-2">
      {changes.error && (
        <QueryError
          error={changes.error}
          what="the settings changes"
          onRetry={() => void changes.refetch()}
        />
      )}
      {changes.isSuccess && list.length === 0 && (
        <p className="text-xs text-muted-foreground">No settings changes yet.</p>
      )}
      {list.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {list.map((c) => (
            <ChangeRow
              key={c.id}
              change={c}
              revert={revert}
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
}: {
  change: ConfigChange;
  /** The revert write, shared by every row: the clicked row shows its pending, done or error. */
  revert: ButtonMutation<unknown, string>;
}) {
  // A routing change (AI-239) names what it changed; its values are whole routing sections.
  const routing = change.entity === "routing";
  const fields = routing
    ? [`Routing: ${Object.keys(change.diff).map(routingPartName).join(", ")} changed`]
    : change.entity === "baseline"
      ? Object.entries(change.diff).map(([key, value]) => baselineText(key, value))
      : Object.entries(change.diff).map(
          ([field, value]) =>
            `${settingLabel(field)}: ${show(field, value, "from")} → ${show(field, value, "to")}`,
        );
  return (
    <li aria-label={`Change ${change.id}`} className="flex items-start gap-2 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p>{fields.join("; ")}</p>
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
          variant="outline"
          size="sm"
          className={button}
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

/** One side of a field's before and after, in words (`settingValue`). */
function show(field: string, value: unknown, side: "from" | "to"): string {
  return settingValue((value as Record<string, unknown> | null)?.[side], field);
}

const BASELINE_STATE: Record<string, string> = {
  follow: "Follow",
  off: "Off",
  "keep-local": "Keep local",
};

/**
 * A platform files configuration change (AI-586) in words: `item:<path>` and `rule:<rule>` sides are a state
 * with its reason; `catchUp:<id>` sides are the skip reason or null; `checks:required` sides are
 * the project's own required checks (AI-795).
 */
function baselineText(key: string, value: unknown): string {
  const at = key.indexOf(":");
  const kind = key.slice(0, at);
  const id = key.slice(at + 1);
  const sides = (value ?? {}) as { from?: unknown; to?: unknown };
  if (kind === "checks") {
    const list = (v: unknown) =>
      Array.isArray(v) && v.length > 0 ? v.map(String).join(", ") : "none";
    return `Required checks from ci-project.yml: ${list(sides.from)} → ${list(sides.to)}`;
  }
  if (kind === "catchUp") {
    const to = typeof sides.to === "string" ? sides.to : null;
    return to
      ? `Platform manual update ${id}: skipped (${to})`
      : `Platform manual update ${id}: not skipped`;
  }
  const side = (v: unknown) => {
    const s = (v ?? {}) as { state?: string; reason?: string | null };
    const state = BASELINE_STATE[s.state ?? "follow"] ?? String(s.state);
    return s.reason ? `${state} (${s.reason})` : state;
  };
  return `Platform file ${id}: ${side(sides.from)} → ${side(sides.to)}`;
}
