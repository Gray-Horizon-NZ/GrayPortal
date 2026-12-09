import { NextResponse, type NextRequest } from "next/server";
import { adminAuth } from "@/lib/firebase/admin";
import { SESSION_COOKIE_NAME, ADMIN_PORTAL_PREVIEW_COOKIE } from "@/lib/dal/constants";
import { isRateLimited } from "@/lib/rateLimit";
import { clientIpFrom } from "@/lib/clientIp";

// Deny-by-default route protection (brief §5.2). Every route not listed in
// PUBLIC_PATHS requires a valid, unexpired Firebase session cookie. A newly
// added route with no configuration is locked, not open, because the
// matcher below covers everything and PUBLIC_PATHS is an explicit opt-out
// list, not the reverse.
//
// This only proves "a valid Firebase session exists" — it does NOT check
// the allowlist or role (that needs Postgres, and happens in
// src/lib/dal/session.ts's withSession, re-verified on every DAL call).
// Both layers are required; this is the network-boundary half.
// /reset-password is reached with no session (a Firebase password-reset
// link) — same public posture as /login. /login/enroll-mfa is deliberately
// NOT here: it requires a valid session cookie (the caller must already be
// signed in, just not yet MFA-enrolled), see the mfaEnrolled branch below.
const PUBLIC_PATHS = ["/login", "/reset-password"];

// Client-facing routes live under a distinct prefix so route separation
// from the internal (app) group doesn't need PUBLIC_PATHS-style special
// casing per route (Phase 2 brief §3). The role check below is a routing
// hint only, sourced from the Firebase custom claims stamped at claim time
// (see src/lib/dal/allowlist.ts) — it decides which shell a session lands
// on, never whether a query is allowed to return data. That's still RLS,
// re-evaluated per request, independent of anything proxy.ts believes.
const PORTAL_PREFIX = "/portal";
const WORK_PREFIX = "/work";

// Mandatory TOTP enrollment gate for client/contractor sign-in (password and
// Google alike) — reachable with a valid session cookie even before
// mfaEnrolled is stamped true, so it needs its own carve-out below rather
// than living in PUBLIC_PATHS (which requires no session at all).
const ENROLL_MFA_PATH = "/login/enroll-mfa";

function isPortalPath(pathname: string) {
  return pathname === PORTAL_PREFIX || pathname.startsWith(`${PORTAL_PREFIX}/`);
}

// Routes that enforce their own auth (a bearer-token check) instead of the
// cookie-redirect model, because the caller isn't a browser and can't
// follow a redirect to /login. Still deny-by-default in the sense that the
// route itself 401s without the right token — this list only opts them out
// of the cookie redirect, not out of authentication entirely.
//
// /api/mcp (exact path only — NOT /api/mcp/token, which is called from an
// already-authenticated browser session and stays behind the normal cookie
// gate below) is here for that reason (Phase 4 brief §2), even though its
// bearer token is verified exactly like the session cookie, not a separate
// secret like /api/cron's CRON_SECRET — an MCP client still can't follow an
// HTML redirect, so the route itself (via getVerifiedUid's Bearer fallback,
// src/lib/dal/auth.ts) has to be the enforcement point either way.
const BEARER_AUTH_EXACT_PATHS = ["/api/mcp"];
const BEARER_AUTH_PREFIX_PATHS = ["/api/cron"];

// Genuinely public — no Firebase session, no bearer token, callable by
// anyone on the internet (Phase 11's website inquiry form intake). The
// route itself applies its own soft protections (honeypot, optional
// shared-secret header); this list only opts it out of the cookie
// redirect, same caveat as BEARER_AUTH_EXACT_PATHS above.
const TRULY_PUBLIC_EXACT_PATHS = ["/api/leads", "/api/incrementum/leads"];

// Same "genuinely public, own protections" shape as TRULY_PUBLIC_EXACT_PATHS,
// but for a route with a dynamic segment (the onboarding wizard's per-
// recipient token, /onboard/[token]) that an exact-match list can't express.
// The route itself is the real security boundary — it verifies the token
// against onboarding_invites (src/lib/dal/onboardingInvites.ts), a long
// random value, not a guessable secret; the rate limit below is defense in
// depth, not the primary protection.
// Same shape again — the campaign email open-tracking pixel
// (api/track/open/[recipientId]). A mail client fetches this with no
// session at all; the route itself is the boundary (a guessed/garbled
// recipientId just fails the DB write silently and still returns the
// pixel, src/app/api/track/open/[recipientId]/route.ts).
// Osseus → GrayPortal link (P1): no session, an HMAC signature checked by
// each route (src/lib/dal/osseusLink.ts).
// Vigil → GrayPortal source protocol: no session, every request signed with the live key (src/lib/vigil/source.ts).
const TRULY_PUBLIC_PREFIX_PATHS = ["/onboard", "/api/track", "/api/osseus", "/api/vigil"];

function isPublic(pathname: string) {
  // ENROLL_MFA_PATH lives under /login/, which PUBLIC_PATHS' "/login" entry
  // would otherwise match via the startsWith("/login/") branch below — it
  // deliberately does NOT get the no-session-required bypass, since it
  // requires a valid (just not-yet-enrolled) session cookie. See its own
  // handling further down, past the cookie check.
  if (pathname === ENROLL_MFA_PATH) return false;
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function clientKey(request: NextRequest): string {
  // App Hosting sits behind a proxy: the real client IP is in
  // x-forwarded-for, 2 entries from the end, never the first (src/lib/clientIp.ts).
  return clientIpFrom(request.headers.get("x-forwarded-for")) ?? "unknown";
}

export default async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Rate limiting (brief §5.6: auth endpoints + all mutations). Server
  // Actions are POSTs to ordinary page routes, so "any POST" is the one
  // place that sees every mutation without needing per-route wiring.
  if (
    pathname.startsWith("/api/auth/session") ||
    pathname.startsWith("/api/auth/claim") ||
    pathname.startsWith("/api/auth/password/request-reset")
  ) {
    if (isRateLimited(`auth:${clientKey(request)}`, 5, 60_000)) {
      return NextResponse.json({ error: "Too many attempts, slow down." }, { status: 429 });
    }
  } else if (pathname.startsWith("/api/leads") || pathname === "/api/incrementum/leads") {
    // Tighter than the generic mutate bucket below — this is the one
    // endpoint reachable by anyone on the internet, not just an
    // authenticated caller, so it's the most exposed to spam/abuse.
    if (isRateLimited(`leads:${clientKey(request)}`, 5, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many submissions, try again later." }, { status: 429 });
    }
  } else if (pathname.startsWith("/api/osseus")) {
    // One caller (the Osseus server), signed: demo opens and the deal picker
    if (isRateLimited(`osseus:${clientKey(request)}`, 300, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
  } else if (pathname.startsWith("/api/vigil")) {
    // One caller (Vigil), signed: a few readings an hour, plus tool calls while it investigates a finding.
    // The signed endpoints keep their own per-key limits (30 a minute, 60 for tool calls)
    if (isRateLimited(`vigil:${clientKey(request)}`, 300, 10 * 60_000)) {
      return NextResponse.json({ error: "too_many" }, { status: 429 });
    }
  } else if (TRULY_PUBLIC_PREFIX_PATHS.some((p) => pathname.startsWith(p))) {
    // Generous relative to /api/leads: a real invitee only ever loads this a
    // handful of times, but it's still reachable by anyone with the URL.
    if (isRateLimited(`onboard:${clientKey(request)}`, 20, 10 * 60_000)) {
      return NextResponse.json({ error: "Too many requests, try again later." }, { status: 429 });
    }
  } else if (request.method === "POST") {
    if (isRateLimited(`mutate:${clientKey(request)}`, 30, 60_000)) {
      return NextResponse.json({ error: "Too many requests, slow down." }, { status: 429 });
    }
  }

  if (
    pathname.startsWith("/api/auth/session") ||
    pathname.startsWith("/api/auth/claim") ||
    pathname.startsWith("/api/auth/password/request-reset") ||
    isPublic(pathname) ||
    BEARER_AUTH_EXACT_PATHS.includes(pathname) ||
    BEARER_AUTH_PREFIX_PATHS.some((p) => pathname.startsWith(p)) ||
    TRULY_PUBLIC_EXACT_PATHS.includes(pathname) ||
    TRULY_PUBLIC_PREFIX_PATHS.some((p) => pathname.startsWith(p))
  ) {
    return NextResponse.next();
  }

  const cookie = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!cookie) {
    return NextResponse.redirect(new URL("/login", request.url));
  }

  try {
    // Routing hint only (RLS and the DAL's getVerifiedUid enforce access),
    // so a local signature/expiry check is enough here — the revocation
    // check is a network round trip to Firebase that every page paid twice.
    const decoded = await adminAuth.verifySessionCookie(cookie, false);
    // Sessions minted before this claims-stamping existed (or any edge case
    // where the claim didn't propagate) carry no role claim — fail open on
    // routing only, not on data: RLS still fully governs what the session
    // can read once it lands somewhere. Only redirect when the claim is
    // present and clearly mismatched, so we never lock out an existing
    // admin session over a missing claim.
    const claimedRole = typeof decoded.role === "string" ? decoded.role : undefined;
    // mfaEnrolled is stamped alongside role/clientId on every sign-in
    // (claimOrVerifyAllowlist) — explicit `false` only, same fail-open
    // posture as the missing-role-claim comment above: a session cookie
    // minted before this feature existed carries no mfaEnrolled claim at
    // all (`undefined`), and is let through rather than locked out, until
    // it naturally re-authenticates and gets a real claim stamped.
    const mfaEnrolled = typeof decoded.mfaEnrolled === "boolean" ? decoded.mfaEnrolled : undefined;
    if (
      (claimedRole === "client" || claimedRole === "contractor") &&
      mfaEnrolled === false &&
      pathname !== ENROLL_MFA_PATH
    ) {
      return NextResponse.redirect(new URL(ENROLL_MFA_PATH, request.url));
    }
    // The reverse: an already-enrolled session has no business on the gate
    // page — without this, landing there again (back button, a stale tab, a
    // navigation that never left) shows a fresh "enroll" screen for an
    // account that's already done.
    if (mfaEnrolled === true && pathname === ENROLL_MFA_PATH) {
      return NextResponse.redirect(new URL(claimedRole === "client" ? PORTAL_PREFIX : "/", request.url));
    }
    if (claimedRole === "client" && !isPortalPath(pathname) && pathname !== ENROLL_MFA_PATH) {
      return NextResponse.redirect(new URL(PORTAL_PREFIX, request.url));
    }
    // Contractors live in their own workspace (/work, db/sql/031). Same
    // routing-hint posture as the client rule above: RLS is what actually
    // stops a contractor reading admin data; this just keeps them where
    // their pages are. API routes are left to their own checks.
    const isWorkPath = pathname === WORK_PREFIX || pathname.startsWith(`${WORK_PREFIX}/`);
    if (claimedRole === "contractor" && !isWorkPath && pathname !== ENROLL_MFA_PATH && !pathname.startsWith("/api/")) {
      return NextResponse.redirect(new URL(WORK_PREFIX, request.url));
    }
    if (claimedRole && claimedRole !== "contractor" && isWorkPath) {
      return NextResponse.redirect(new URL(claimedRole === "client" ? PORTAL_PREFIX : "/", request.url));
    }
    // An admin previewing a client's portal (gh_admin_preview_client cookie,
    // set by startPortalPreviewAction) is deliberately let through here —
    // this check is a routing hint only, same posture as the comment above
    // it, so a bare cookie presence check is enough at this layer. The real
    // validation (is this caller actually admin, does the cookie's client
    // actually exist) happens where it always has: Postgres, via
    // withCaller/requireClientScope re-checking on every DAL call.
    const hasAdminPreview = request.cookies.has(ADMIN_PORTAL_PREVIEW_COOKIE);
    if (claimedRole && claimedRole !== "client" && isPortalPath(pathname) && !hasAdminPreview) {
      return NextResponse.redirect(new URL("/", request.url));
    }
    return NextResponse.next();
  } catch {
    const response = NextResponse.redirect(new URL("/login", request.url));
    response.cookies.delete(SESSION_COOKIE_NAME);
    return response;
  }
}

export const config = {
  matcher: [
    // The two logos load signed out (the sign-in pages): exact names only. The app icons
    // and manifest load signed out too (a browser fetches the manifest without cookies).
    "/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|manifest\\.webmanifest$|icon\\.svg$|apple-icon\\.png$|icon-192\\.png$|icon-512\\.png$|icon-maskable-512\\.png$|brand-icon\\.png$|email-wordmark\\.png$).*)",
  ],
};
