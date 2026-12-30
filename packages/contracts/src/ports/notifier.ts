import type { z } from "zod";
import type { Urgency } from "../entities";

// Plain interface (no contract suite yet, ADR-0012).

export interface Notice {
  title: string;
  body: string;
  urgency: z.infer<typeof Urgency>;
  link?: string;
}

export interface Notifier {
  notify(notice: Notice): Promise<void>;
}
