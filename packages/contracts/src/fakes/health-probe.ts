import type { HealthCheckResult, HealthProbe } from "../ports/deployments";

/**
 * The deploy's health check (ADR-0270) for tests: answers `result` (default a 200) and keeps the
 * URLs it was asked; `throws` makes it fail like a bug in a real probe.
 */
export class FakeHealthProbe implements HealthProbe {
  readonly asked: string[] = [];
  result: HealthCheckResult | "throws" = { ok: true, status: 200 };

  check(url: string): Promise<HealthCheckResult> {
    this.asked.push(url);
    if (this.result === "throws") return Promise.reject(new Error("probe bug"));
    return Promise.resolve(this.result);
  }
}
