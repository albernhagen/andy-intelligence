import type { RoutingConfig } from "@andy/contracts";
import { STEP_GROUPS, stepsOf, type StepGroup } from "@andy/domain";
import { Badge } from "@/components/ui/badge";
import {
  PROVIDER_LABELS,
  STEP_GROUP_LABELS,
  STEP_LABELS,
  TIER_LABELS,
  modelName,
} from "@/lib/settings-labels";

/** A group's tier and its first route, in words: "Strong: Opus, Claude subscription". */
function groupRoute(config: RoutingConfig, group: StepGroup): string {
  const tier = config.groups[group];
  if (tier === "by_size") return "By ticket size";
  const route = config.tiers[tier][0];
  return route
    ? `${TIER_LABELS[tier].name}: ${modelName(route.model)}, ${PROVIDER_LABELS[route.provider].name}`
    : `${TIER_LABELS[tier].name}: no route`;
}

/** Chat turns run on the Claude API (ADR-0273); say when it is off. */
function groupNote(config: RoutingConfig, group: StepGroup): string | null {
  return group === "chat" && !config.providers["claude-api"].enabled
    ? "The Claude API is off: chat is off until it is on."
    : null;
}

/**
 * A routing config read-only, in the four step groups (AI-777): each group's tier and the first
 * route of that tier, then the steps it covers. The setup path's Model routing step shows it before Andy
 * confirms; the editor in project settings → Models changes it.
 */
export function RoutingSummary({ config }: { config: RoutingConfig }) {
  return (
    <div className="flex flex-col gap-3">
      {STEP_GROUPS.map((group) => {
        const note = groupNote(config, group);
        return (
          <div
            key={group}
            role="group"
            aria-labelledby={`summary-group-${group}`}
            className="flex flex-col gap-1"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <h3 id={`summary-group-${group}`} className="text-sm font-medium">
                {STEP_GROUP_LABELS[group].name}
              </h3>
              <span className="text-xs text-muted-foreground">{groupRoute(config, group)}</span>
            </div>
            <p className="text-xs text-muted-foreground">{STEP_GROUP_LABELS[group].description}</p>
            {note && (
              <p className="flex items-center gap-2 text-xs">
                <Badge variant="attention">Off</Badge>
                {note}
              </p>
            )}
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {stepsOf(group).map((step) => (
                <li key={step} className="px-3 py-1.5">
                  {STEP_LABELS[step].name}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
