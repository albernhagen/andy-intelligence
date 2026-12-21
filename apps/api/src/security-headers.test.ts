import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { contentSecurityPolicy, securityHeaders } from "./security-headers";

function directive(csp: string, name: string): string | undefined {
  return csp
    .split("; ")
    .find((d) => d.startsWith(`${name} `))
    ?.slice(name.length + 1);
}

describe("securityHeaders", () => {
  it("GivenAnyResponse_WhenServed_ThenEverySecurityHeaderIsSet", async () => {
    const app = new Hono();
    app.use("*", securityHeaders("demo.firebaseapp.com"));
    app.get("/", (c) => c.html("<p>hi</p>"));
    const res = await app.request("/");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("permissions-policy")).toContain("camera=()");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin-allow-popups");
    expect(res.headers.get("content-security-policy")).toBe(
      contentSecurityPolicy("demo.firebaseapp.com"),
    );
  });

  it("GivenAnErrorResponse_WhenServed_ThenHeadersAreStillSet", async () => {
    const app = new Hono();
    app.use("*", securityHeaders("demo.firebaseapp.com"));
    const res = await app.request("/missing");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("securityHeaders auth domain check", () => {
  it("GivenARejectedAuthDomain_WhenBuilt_ThenItWarns", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    securityHeaders("https://demo.firebaseapp.com/");
    securityHeaders("demo.firebaseapp.com");
    securityHeaders("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("FIREBASE_AUTH_DOMAIN");
    warn.mockRestore();
  });
});

describe("contentSecurityPolicy", () => {
  const csp = contentSecurityPolicy("Demo.FirebaseApp.com");

  it("GivenTheSpa_WhenBuilt_ThenScriptsComeOnlyFromSelfAndGoogleLoader", () => {
    expect(directive(csp, "script-src")).toBe("'self' https://apis.google.com");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-(inline|eval)/);
  });

  it("GivenTheAuthDomain_WhenBuilt_ThenOnlyItMayBeFramed", () => {
    expect(directive(csp, "frame-src")).toBe("https://demo.firebaseapp.com");
    expect(directive(csp, "frame-ancestors")).toBe("'none'");
  });

  it("GivenAnyPolicy_WhenBuilt_ThenPluginsAndBaseHijackAreBlockedAndFormsGoOnlyToSelfOrGitHub", () => {
    expect(directive(csp, "object-src")).toBe("'none'");
    expect(directive(csp, "base-uri")).toBe("'self'");
    expect(directive(csp, "form-action")).toBe("'self' https://github.com");
  });

  it("GivenTheSignalListener_WhenBuilt_ThenFirestoreMayBeReachedButNoOtherHostIsAdded", () => {
    expect(directive(csp, "connect-src")).toBe(
      "'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com " +
        "https://www.googleapis.com https://apis.google.com https://firestore.googleapis.com",
    );
  });

  it("GivenStoredLogos_WhenBuilt_ThenDataImagesAreAllowed", () => {
    expect(directive(csp, "img-src")).toBe("'self' data: blob:");
  });

  it.each(["", "  ", "evil.com; script-src *", "https://x.com/path"])(
    "GivenABadAuthDomain_%j_WhenBuilt_ThenNothingIsFramedAndNoDirectiveIsInjected",
    (domain) => {
      const bad = contentSecurityPolicy(domain);
      expect(directive(bad, "frame-src")).toBe("'none'");
      expect(directive(bad, "script-src")).toBe("'self' https://apis.google.com");
    },
  );
});
