import type { parseConfig, SectionResult } from "../../../../platform/baseline/github.mjs";

/**
 * The required checks in a platform settings config's default-branch ruleset: pure helpers of
 * the settings rollout (`settings-rollout.ts`) and Apply settings.
 */

export type Config = ReturnType<typeof parseConfig>;
export type Rule = {
  type: string;
  parameters?: { required_status_checks?: { context: string }[] };
};
export type Ruleset = { rules: Rule[] };

export const requiredChecks = (cfg: Config) =>
  new Set(
    (cfg.ruleset as Ruleset).rules.flatMap((r) =>
      r.type === "required_status_checks"
        ? (r.parameters?.required_status_checks ?? []).map((c) => c.context)
        : [],
    ),
  );

/**
 * AI-577: the source main's settings, with required checks narrowed to those the repo's recorded
 * baseline also requires. Nothing comes from an older baseline but that narrowing, so a late update
 * PR can't bring back older rules (adversarial review), and checks for workflows the repo doesn't
 * have yet aren't required.
 */
export function withPinnedChecks(tip: Config, pinned: Config): Config {
  const keep = requiredChecks(pinned);
  if ([...requiredChecks(tip)].every((c) => keep.has(c))) return tip;
  const ruleset = tip.ruleset as Ruleset;
  const rules = ruleset.rules.map((r) =>
    r.type === "required_status_checks"
      ? {
          ...r,
          parameters: {
            ...r.parameters,
            required_status_checks: (r.parameters?.required_status_checks ?? []).filter((c) =>
              keep.has(c.context),
            ),
          },
        }
      : r,
  );
  return { ...tip, ruleset: { ...ruleset, rules } };
}

/** AI-705: the checks the live default-branch ruleset requires after an apply, or null if unread. */
export function liveRequiredChecks(sections: SectionResult[]): string[] | null {
  const live = sections.find((s) => s.section === "ruleset")?.live as Ruleset | null | undefined;
  if (!live || !Array.isArray(live.rules)) return null;
  return [...requiredChecks({ ruleset: live })].sort((a, b) => a.localeCompare(b));
}
