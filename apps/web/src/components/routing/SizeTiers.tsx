import { Link } from "@tanstack/react-router";
import { Size, TierKey, type RoutingConfig } from "@andy/contracts";
import { frontierSizes } from "./routing-diff";
import { Segmented } from "@/components/ui/segmented";
import { TIER_LABELS } from "@/lib/settings-labels";

type SizeTiersMap = RoutingConfig["sizeTiers"];

const TIER_OPTIONS = TierKey.options.map((t) => ({ value: t, label: TIER_LABELS[t].name }));

/**
 * Which tier each ticket size runs on when a step is By size (AI-634). Defaults: S Fast, M and
 * L Strong. A ticket's or epic's tier pin still wins. A size on Frontier warns about cost when a
 * background step runs by size, since every automatic run of that size would use it. A changed
 * or just-saved size says so, as the step rows do.
 */
export function SizeTiers({
  projectId,
  sizeTiers,
  groups,
  edited,
  saved,
  onChange,
}: {
  projectId: string | null;
  sizeTiers: SizeTiersMap;
  groups: RoutingConfig["groups"];
  edited: (size: Size) => boolean;
  saved: (size: Size) => boolean;
  onChange: (sizeTiers: SizeTiersMap) => void;
}) {
  const frontier = frontierSizes(sizeTiers, groups);
  return (
    <section aria-labelledby="size-tiers" className="flex flex-col gap-2">
      <div>
        <h2 id="size-tiers" className="heading-section">
          By size
        </h2>
        <p className="text-xs text-muted-foreground">
          The tier a ticket runs on when its step is By size. A tier set on the ticket or its epic
          still wins.
        </p>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border bg-raised">
        {Size.options.map((size) => (
          <li
            key={size}
            aria-label={`Size ${size}`}
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
          >
            <span className="flex items-center gap-2 font-medium">
              {size} tickets
              {edited(size) ? (
                <span className="text-xs font-normal text-attention">Edited</span>
              ) : saved(size) ? (
                <span role="status" className="text-xs font-normal text-muted-foreground">
                  Saved
                </span>
              ) : null}
            </span>
            <Segmented
              label={`${size} tickets tier`}
              value={sizeTiers[size]}
              options={TIER_OPTIONS}
              onChange={(t) => onChange({ ...sizeTiers, [size]: t })}
              className="gap-0.5 rounded-md bg-muted p-0.5"
            />
          </li>
        ))}
      </ul>
      {frontier.sizes.length > 0 && (
        <p role="note" className="rounded-md bg-attention/15 p-2 text-xs text-attention">
          {frontier.sizes.join(", ")} tickets run their{" "}
          {frontier.groups.join(" and ").toLowerCase()} steps on Frontier, which costs several times
          Strong. Spend caps still hold each task:{" "}
          {projectId === null ? (
            "see Spend caps below."
          ) : (
            <Link
              to="/p/$projectId/settings"
              params={{ projectId }}
              hash="limits"
              className="underline underline-offset-2"
            >
              check this project&apos;s spend caps
            </Link>
          )}
        </p>
      )}
    </section>
  );
}
