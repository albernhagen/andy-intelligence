import { TierKey, type RoutingConfig, type StepGroup, type StepTier } from "@andy/contracts";
import { STEP_GROUPS, stepsOf } from "@andy/domain";
import { Segmented } from "@/components/ui/segmented";
import { STEP_GROUP_LABELS, STEP_LABELS, TIER_LABELS } from "@/lib/settings-labels";

type Groups = RoutingConfig["groups"];

const TIER_OPTIONS = [
  { value: "by_size" as StepTier, label: "By size" },
  ...TierKey.options.map((t) => ({ value: t as StepTier, label: TIER_LABELS[t].name })),
];

/**
 * Which tier each step group uses (AI-777: Models): five groups (chat, planning, building,
 * reviewing, weekly reviews), each with what it covers and one toggle of By size and the four tiers. Every step in
 * a group runs on its tier; the group opens to list those steps. By size is the ticket's tier from
 * its size or pin. A changed or just-saved group says so.
 */
export function StepTiers({
  groups,
  edited,
  saved,
  onChange,
}: {
  groups: Groups;
  edited: (group: StepGroup) => boolean;
  saved: (group: StepGroup) => boolean;
  onChange: (groups: Groups) => void;
}) {
  return (
    <section aria-label="Steps" className="flex flex-col gap-2">
      <h2 className="heading-section">Steps</h2>
      <ul className="divide-y divide-border rounded-lg border border-border bg-raised">
        {STEP_GROUPS.map((group) => {
          const label = STEP_GROUP_LABELS[group];
          const steps = stepsOf(group);
          return (
            <li key={group} aria-label={label.name} className="flex flex-col gap-1 px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 basis-40 flex-col">
                  <span className="flex items-center gap-2 font-medium">
                    {label.name}
                    {edited(group) ? (
                      <span className="text-xs font-normal text-attention">Edited</span>
                    ) : saved(group) ? (
                      <span role="status" className="text-xs font-normal text-muted-foreground">
                        Saved
                      </span>
                    ) : null}
                  </span>
                  <span className="text-xs text-muted-foreground">{label.description}</span>
                </div>
                <Segmented
                  label={`${label.name} tier`}
                  value={groups[group]}
                  options={TIER_OPTIONS}
                  onChange={(t) => onChange({ ...groups, [group]: t })}
                  className="gap-0.5 rounded-md bg-muted p-0.5"
                />
              </div>
              <details className="text-xs text-muted-foreground">
                <summary className="flex min-h-11 cursor-pointer items-center hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:min-h-6">
                  {steps.length === 1 ? "1 step" : `${steps.length} steps`}
                </summary>
                <ul className="flex flex-col gap-0.5 pb-1">
                  {steps.map((step) => (
                    <li key={step}>
                      <span className="text-foreground">{STEP_LABELS[step].name}</span>:{" "}
                      {STEP_LABELS[step].description}
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
