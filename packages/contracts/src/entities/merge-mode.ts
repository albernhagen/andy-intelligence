import { z } from "zod";

/**
 * Who merges a project's PRs (ADR-0124), strictest first: `manual` (Andy merges everything),
 * `low-risk` (a clean PR merges unless its diff touches the high-risk list), `all-clean` (a clean
 * PR merges unless it is a kept kind). Its own file so release notes can name it (AI-218).
 * The modes a setting or override can choose; `MergeMode` is what a stored value reads as.
 */
export const MergeModeChoice = z.enum(["manual", "low-risk", "all-clean"]);
export type MergeMode = z.infer<typeof MergeModeChoice>;

/**
 * A stored merge mode. AI-769 removed the `epic` mode (one PR per epic from `epic/<KEY>`): a
 * project, ticket override or record stored with it reads as `manual`, the mode it was closest to
 * (Andy merged). Settings inputs take `MergeModeChoice`, so nothing new can store `epic`. Typed
 * as taking a mode, so inputs built from these schemas keep their mode type.
 */
export const MergeMode = z.preprocess(
  (value: unknown) => (value === "epic" ? "manual" : value),
  MergeModeChoice,
) as unknown as z.ZodType<MergeMode, MergeMode>;
