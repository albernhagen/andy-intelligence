import type { CodeHost } from "@andy/contracts";
import { FilesHost } from "./code-host/files";

// AI-1112: the class is split by concern, each file extending the one before it:
// base (shared state, installation clients) < repos < checks < pulls < files.
export { INSTALLATION_CACHE_MS, type GitHubAppCredentials } from "./code-host/base";
export { REQUIRED_CHECKS_CACHE_MS } from "./code-host/checks";
export { MAX_MERGEABLE_READS, conflictsOf } from "./code-host/pulls";

/**
 * CodeHost on a GitHub App. App-level calls use the App's JWT; repo reads use a short-lived
 * installation token (cached by @octokit/auth-app until shortly before it expires).
 */
export class GitHubCodeHost extends FilesHost implements CodeHost {}
