import type { RoutingConfig, RunStep } from "@andy/contracts";
import { STEP_GROUPS, stepsOf, type StepGroup } from "@andy/domain";
import { Badge } from "@/components/ui/badge";
import {
  PROVIDER_LABELS,
  STEP_GROUP_LABELS,
  STEP_LABELS,
  TIER_LABELS,
  modelName,
} from "@/lib/settings-labels";

/** A step's tier and its first route, in words: "Strong: Opus, Claude subscription". */
function stepRoute(config: RoutingConfig, step: RunStep): string {
  const tier = config.steps[step];
  if (tier === "by_size") return "By ticket size";
  const route = config.tiers[tier][0];
  return route
    ? `${TIER_LABELS[tier].name}: ${modelName(route.model)}, ${PROVIDER_LABELS[route.provider].name}`
    : `${TIER_LABELS[tier].name}: no route`;
}

/** Chat turns need the Claude API provider on; say so when it is off. */
function groupNote(config: RoutingConfig, group: StepGroup): string | null {
  return group === "chat" && !config.providers["claude-api"].enabled
    ? "The Claude API provider is off: chat is off until it is turned on."
    : null;
}

/**
 * A routing config read-only, in the two step groups (AI-439): each step with its tier and the
 * first route of that tier. The setup path's Confirm model routing step shows it before Andy
 * confirms; the editor in project settings → Routing changes it.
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
            <h3 id={`summary-group-${group}`} className="text-sm font-medium">
              {STEP_GROUP_LABELS[group].name}
            </h3>
            <p className="text-xs text-muted-foreground">{STEP_GROUP_LABELS[group].description}</p>
            {note && (
              <p className="flex items-center gap-2 text-xs">
                <Badge variant="attention">Off</Badge>
                {note}
              </p>
            )}
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {stepsOf(group).map((step) => (
                <li
                  key={step}
                  className="flex flex-wrap items-center justify-between gap-x-3 px-3 py-1.5"
                >
                  <span>{STEP_LABELS[step].name}</span>
                  <span className="text-xs text-muted-foreground">{stepRoute(config, step)}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
