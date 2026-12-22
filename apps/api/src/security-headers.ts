import type { MiddlewareHandler } from "hono";

/**
 * Security headers on every response (AI-492): the SPA, the OAuth consent page and the JSON API.
 * The built SPA has no inline scripts, so scripts come from 'self' only, plus Google's loader that
 * Firebase's sign-in popup needs. Styles allow 'unsafe-inline' because Radix and its scroll lock
 * inject <style> tags at runtime. Sign-in talks to Google's identity APIs and frames the auth domain;
 * the change-signal listener (AI-842) talks to Firestore.
 */
export function contentSecurityPolicy(firebaseAuthDomain: string): string {
  const authOrigin = authDomainOrigin(firebaseAuthDomain);
  const directives: [string, ...string[]][] = [
    ["default-src", "'self'"],
    ["script-src", "'self'", "https://apis.google.com"],
    ["style-src", "'self'", "'unsafe-inline'"],
    ["img-src", "'self'", "data:", "blob:"],
    ["font-src", "'self'"],
    [
      "connect-src",
      "'self'",
      "https://identitytoolkit.googleapis.com",
      "https://securetoken.googleapis.com",
      "https://www.googleapis.com",
      "https://apis.google.com",
      // The web's change-signal listener (AI-842) reads `liveSignals` from Firestore.
      "https://firestore.googleapis.com",
    ],
    ["frame-src", ...(authOrigin ? [authOrigin] : ["'none'"])],
    ["worker-src", "'self'"],
    ["manifest-src", "'self'"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    // GitHub's App manifest flow posts a form to github.com (ADR-0043, `github-setup.ts`).
    ["form-action", "'self'", "https://github.com"],
    ["frame-ancestors", "'none'"],
  ];
  return directives.map((d) => d.join(" ")).join("; ");
}

/** The auth domain as an https origin, or null if it is empty or not a bare host[:port]. */
function authDomainOrigin(domain: string): string | null {
  const host = domain.trim().toLowerCase();
  return /^[a-z0-9.-]+(:\d+)?$/.test(host) ? `https://${host}` : null;
}

export const PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "hid=()",
  "midi=()",
  "magnetometer=()",
  "gyroscope=()",
  "accelerometer=()",
  "display-capture=()",
  "browsing-topics=()",
].join(", ");

export function securityHeaders(firebaseAuthDomain: string): MiddlewareHandler {
  const csp = contentSecurityPolicy(firebaseAuthDomain);
  // A rejected auth domain leaves frame-src 'none', which breaks Google sign-in: say so loudly.
  if (firebaseAuthDomain.trim() && !authDomainOrigin(firebaseAuthDomain)) {
    console.warn(
      JSON.stringify({
        severity: "WARNING",
        message:
          "FIREBASE_AUTH_DOMAIN is not a bare host; CSP frame-src is 'none' and sign-in will fail",
      }),
    );
  }
  return async (c, next) => {
    await next();
    c.header("content-security-policy", csp);
    c.header("x-frame-options", "DENY");
    c.header("strict-transport-security", "max-age=63072000; includeSubDomains");
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "strict-origin-when-cross-origin");
    c.header("permissions-policy", PERMISSIONS_POLICY);
    // Firebase's sign-in popup reports back through window.opener.
    c.header("cross-origin-opener-policy", "same-origin-allow-popups");
  };
}
