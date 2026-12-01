import { z } from "zod";

/** What a wrong guess would cost (ADR-0075). Anything but `reversible` is worth asking Andy. */
export const GapCost = z.enum(["reversible", "direction", "scope", "trust", "spend"]);
export type GapCost = z.infer<typeof GapCost>;

export const GapConfidence = z.enum(["sure", "unsure"]);
export type GapConfidence = z.infer<typeof GapConfidence>;
