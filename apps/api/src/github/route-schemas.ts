import { z } from "@hono/zod-openapi";

/** Shared by the Baseline page's routes (AI-496, AI-694). */
export const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
export const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
export const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
