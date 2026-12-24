/**
 * Logs a warning when a capped list read returned its whole cap (ADR-0191, AI-1079): the list
 * was cut, so it may be incomplete. The caller still returns what it read.
 */
export function warnIfCapped(
  component: string,
  read: string,
  size: number,
  cap: number,
  context: Record<string, string | null> = {},
): void {
  if (size < cap) return;
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: "a list read reached its read cap; the list may be incomplete",
      component,
      read,
      cap,
      ...context,
    }),
  );
}
