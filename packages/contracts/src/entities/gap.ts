import { z } from "zod";

/**
 * What a wrong guess would cost (ADR-0075). Anything but `reversible` is worth asking Andy.
 * `facts` (AI-1199): no guess will do, only Andy has the answer (production data, an account,
 * something he saw), so Autopilot never takes its recommendation.
 */
export const GapCost = z.enum(["reversible", "direction", "scope", "trust", "spend", "facts"]);
export type GapCost = z.infer<typeof GapCost>;

export const GapConfidence = z.enum(["sure", "unsure"]);
export type GapConfidence = z.infer<typeof GapConfidence>;
