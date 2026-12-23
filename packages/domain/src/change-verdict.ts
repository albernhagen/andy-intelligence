import { CHANGE_RECORD_LIMITS, type ChangeVerdict, type SignalWindow } from "@andy/contracts";

/** The thresholds the rule uses; the defaults are CHANGE_RECORD_LIMITS'. */
export interface VerdictThresholds {
  minSample: number;
  relativeChange: number;
}

/**
 * Whether a change helped (AI-941, ADR-0507), from plain numbers, no model call. Each window's
 * rate is `count / total`. With fewer than `minSample` PRs or tasks on either side, or a window
 * whose read hit its cap (`complete: false`, so its numbers may be skewed), the first answer is
 * `extend` (wait one more window), and `not_enough_data` once extended. Otherwise
 * `helped` when the after rate is at least `relativeChange` lower than the before rate, `worse`
 * when at least that much higher (or above zero from zero), else `no_effect`.
 */
export function changeVerdict(
  before: Pick<SignalWindow, "count" | "total" | "complete">,
  after: Pick<SignalWindow, "count" | "total" | "complete">,
  extended: boolean,
  limits: VerdictThresholds = CHANGE_RECORD_LIMITS,
): ChangeVerdict | "extend" {
  const thin = (w: Pick<SignalWindow, "total" | "complete">) =>
    !w.complete || w.total < limits.minSample;
  if (thin(before) || thin(after)) {
    return extended ? "not_enough_data" : "extend";
  }
  const was = before.count / before.total;
  const now = after.count / after.total;
  if (was === 0) return now > 0 ? "worse" : "no_effect";
  if (now <= was * (1 - limits.relativeChange)) return "helped";
  if (now >= was * (1 + limits.relativeChange)) return "worse";
  return "no_effect";
}
