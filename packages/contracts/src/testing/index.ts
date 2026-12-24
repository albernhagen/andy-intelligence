/**
 * Contract suites: every adapter for a port must pass its suite.
 * Real adapters call these from their own test files with a factory that
 * points at a sandbox (e.g., a scratch GitHub repo). Fakes run them in CI.
 */

export * from "./exports.gen";
