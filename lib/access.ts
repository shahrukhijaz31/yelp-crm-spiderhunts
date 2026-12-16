/**
 * The access policy, in one file.
 *
 * Everything that needs to know "who may see this path" reads it from here:
 * `proxy.ts` at the edge of every request, the page guards inside the portal,
 * and the nav bar when deciding which tabs to draw. Three copies of the same
 * list would drift, and the copy that drifts is always the one enforcing.
 *
 * No imports on purpose. This module is pulled into the proxy, so it must stay
 * free of Prisma, `next/headers` and anything else with a runtime of its own.
 */

/**
 * ADMIN is the whole portal, AGENT works the shared pool, CONTRIBUTOR adds and
 * works only their own leads. A contributor is not an administrator for any
 * path below — what narrows them further is *which rows* they may read, which
 * is a property of the lead rather than of a URL (see `lib/leadScope.ts`).
 */
export type Role = "ADMIN" | "AGENT" | "CONTRIBUTOR";

/**
 * The roles the portal tracks time for: the shift clock, the SpiderHunts
 * Monitor, My time and My performance, and the administrator's time reports.
 * Contributors work leads on the phone exactly as agents do, so they are on the
 * clock exactly as agents are. Administrators are not tracked.
 */
export const TRACKED_ROLES: readonly Role[] = ["AGENT", "CONTRIBUTOR"];

export function isTrackedRole(role: Role): boolean {
  return TRACKED_ROLES.includes(role);
}

/**
 * The session cookie's name.
 *
 * `__Host-` in production is not decoration: the prefix makes the browser
 * refuse the cookie unless it is Secure, `Path=/` and has no `Domain`, which
 * means a sibling host on this box — several other sites share the same
 * server and the same parent `sslip.io` domain — cannot set a cookie that
 * this app would then read. Development is plain http, where the prefix would
 * make the cookie unsettable, so the name is plain there.
 */
export const SESSION_COOKIE =
  process.env.NODE_ENV === "production" ? "__Host-lp_session" : "lp_session";

/** The shape of the signed-in user as it travels to client components. */
export interface SessionUser {
  id: string;
  name: string;
  email: string;
  username: string;
  role: Role;
}

/** Where a signed-in user lands when no specific destination was requested. */
export const HOME_PATH = "/";

export const LOGIN_PATH = "/login";

/**
 * Reachable without a session.
 *
 * `/api/health` is polled by deploy.sh before nginx switches traffic, and
 * `/api/leads/ingest` is called by the scraper on another box with its own
 * bearer token (`lib/ingestAuth.ts`) — neither can carry a session cookie, and
 * both were already exempted at the nginx layer for the same reason.
 *
 * The three reset endpoints are public for the obvious reason: someone asking
 * for or redeeming a one-time code has no password and therefore cannot have a
 * session. The two that take a code are not unauthenticated in any meaningful
 * sense — the code *is* the credential, it is checked server-side against a
 * hash on every call, and neither ever issues a session. `request` genuinely
 * is anonymous, and is built so that this costs nothing: it changes no account
 * state at all, answers every caller identically, and can only cause an email
 * to be sent to an address it was never told (see `lib/passwordReset.ts`).
 *
 * The three OTP endpoints are public for the same reason and with the same
 * caveat: somebody halfway through signing in has, by design, no session yet.
 * They are gated on the pending challenge cookie instead, which names nobody
 * and is resolved server-side (`lib/loginOtp.ts`) — `verify` is the one that
 * mints the session, and it only does so for a code that matches a live,
 * unspent, unexhausted row.
 */
const PUBLIC_PATHS = new Set<string>([
  LOGIN_PATH,
  "/api/auth/login",
  "/api/auth/otp/verify",
  "/api/auth/otp/resend",
  "/api/auth/otp/cancel",
  "/api/auth/reset/request",
  "/api/auth/reset/verify",
  "/api/auth/reset/complete",
  "/api/health",
  "/api/leads/ingest",
  // Its read-only counterpart: called from scripts with its own bearer token
  // (`lib/exportAuth.ts`), checked inside the handler on every request.
  "/api/leads/export",
  /*
   * The SpiderHunts Monitor desktop application. "Public" here means what it
   * means for `/api/leads/ingest`: exempt from the *cookie* check this proxy
   * performs, because these callers are not browsers and have no session cookie
   * to present. They are not unauthenticated.
   *
   * Each auth step carries its own credential — a password, then the emailed
   * code against a challenge token, then a refresh token — and
   * `/api/monitor/session` requires `Authorization: Bearer` and is gated by
   * `monitorUser()` inside the handler, which resolves the token against
   * `monitor_devices` and re-reads role and `isActive` from Postgres on every
   * call. `/logout` needs no credential by design: revoking a token is safe for
   * whoever holds it, and refusing an unauthenticated logout would only strand
   * a client whose access token had already expired.
   *
   * Listed one by one rather than as a prefix, deliberately — each addition is
   * a decision someone made, not something inherited from a wildcard.
   */
  "/api/monitor/auth/login",
  "/api/monitor/auth/verify",
  "/api/monitor/auth/resend",
  "/api/monitor/auth/refresh",
  "/api/monitor/auth/logout",
  "/api/monitor/session",
  /*
   * Signing the agent out from the Monitor: ends the shift and every browser
   * session, and leaves the workstation paired. Bearer-authenticated by
   * `monitorUser()` inside the handler, exactly as `/api/monitor/session` is —
   * unlike `/logout`, this one acts on the *account*, so it does need a live
   * credential.
   */
  "/api/monitor/sign-out",
  /*
   * Connecting a workstation from a browser that is already signed in.
   *
   * These two are the only entries on this list that are exempt from the cookie
   * check *and* carry no credential of their own at the moment they are called
   * — `start` because the caller has nothing yet, which is what it is there to
   * fix, and `poll` because the device code it presents is not a credential
   * until an agent approves the pairing it belongs to.
   *
   * That is safe because neither one can produce anything by itself. `start`
   * takes no username and writes a row that names nobody; `poll` answers
   * "pending" until an authenticated session has claimed that row from the
   * portal side, and the claiming endpoint is `/api/account/workstations/*`,
   * which is not on this list and is behind `apiUser()`. So the only path from
   * these two to a credential runs through a signed-in human.
   *
   * Both are bounded by source address (`lib/rateLimit.ts`) and both write rows
   * that expire in five minutes.
   */
  "/api/monitor/pairing/start",
  "/api/monitor/pairing/poll",
  /*
   * The screenshot upload. Bearer-authenticated by `monitorDevice()` inside the
   * handler, which resolves the token against `monitor_devices` and re-reads
   * role and `isActive` from Postgres — so "public" here means the same thing
   * it means above: exempt from the cookie check, not exempt from
   * authentication. It is also the only write endpoint on this list.
   */
  "/api/monitor/screenshots",
  /*
   * The activity report. Identical in kind to the screenshot upload above and
   * exempt for the identical reason: `monitorDevice()` inside the handler
   * resolves the bearer token against `monitor_devices` and re-reads role and
   * `isActive` from Postgres on every call, so "public" means exempt from the
   * cookie check and nothing else.
   *
   * It is the second write endpoint on this list. What it can write is one row
   * in `activity_intervals`, attributed to the device's own user and to that
   * user's currently-open shift — both server-derived. It cannot create,
   * extend or close a work session; see `lib/activity.ts`.
   */
  "/api/monitor/activity",
  /*
   * The foreground application report. Identical in kind to the two write
   * endpoints above and exempt for the identical reason: `monitorDevice()`
   * inside the handler resolves the bearer token against `monitor_devices` and
   * re-reads role and `isActive` from Postgres on every call, so "public" means
   * exempt from the cookie check and nothing else.
   *
   * It is the third write endpoint on this list. What it can write is one row
   * in `app_usage`, attributed to the device's own user, to that user's
   * currently-open shift and to the device that authenticated — all three
   * server-derived. It cannot create, extend or close a work session; see
   * `lib/appUsage.ts`.
   *
   * The *read* side of the same feature is `/api/reports/app-usage`, which is
   * covered by the `/api/reports` admin prefix below. No agent may read app
   * usage, including their own — the same rule screenshots follow, and for the
   * same reason.
   */
  "/api/monitor/app-usage",
  /*
   * The capture-health report. Identical in kind to the three write endpoints
   * above and exempt for the identical reason: `monitorDevice()` inside the
   * handler resolves the bearer token against `monitor_devices` and re-reads
   * role and `isActive` from Postgres on every call, so "public" means exempt
   * from the cookie check and nothing else.
   *
   * What it can write is one column pair on the device that authenticated —
   * there is no field in the body naming a device, a user or a shift, so a
   * workstation cannot file a report against anybody else's. The instant is the
   * server's clock.
   *
   * It is a *diagnostic* and never a decision: nothing branches on the value,
   * because a tampered Monitor would report `ok` forever. The control is the
   * absence of screenshot rows, which no client can forge. See
   * `lib/captureHealthRules.ts`.
   */
  "/api/monitor/capture-health",
  /*
   * The screenshot retention sweep, called by the box's own cron
   * (`deploy/leadportal-screenshot-retention`). Same shape as the ingest route:
   * not a browser, no session cookie, its own bearer token checked inside the
   * handler — and a 503 rather than an open door when that token is unset.
   *
   * It takes no parameters, so there is nothing a caller could point it at: the
   * only deletion it can perform is the server's own configured retention
   * window against the server's own `created_at`.
   */
  "/api/maintenance/screenshot-retention",
]);

/**
 * ADMIN-only prefixes, pages and APIs alike.
 *
 * `/import` is the "Upload CSV" workspace and `/export` is "Export Data" —
 * the URLs predate the nav labels. Both are listed because both are the whole
 * lead database leaving or entering the system in one action.
 */
/*
 * Deliberately not here: `/api/meetings/:id/recording*`. Call recordings are
 * not gated by path — both roles may upload one, and whether a given recording
 * may be played or deleted depends on who uploaded it, which is a row in the
 * database rather than a prefix. That decision lives in `lib/recordings.ts`;
 * listing the path here would either lock agents out of their own job or say
 * nothing useful.
 */
/*
 * Deliberately not here either: `/my-performance` and `/api/performance/me`.
 * Those are a person's own figures, which every role is entitled to and no role
 * may see for anyone else — a rule about *whose* row rather than about a path.
 * It is kept where it can actually be enforced: the endpoint takes no user id
 * at all and queries the session's own (see `app/api/performance/me/route.ts`).
 *
 * `/api/performance/me/screenshots` and its `/:id/image` child are the same
 * rule again, and are deliberately *not* on the admin list below even though
 * they serve screenshots. They take no user id either — the subject is
 * `auth.id` from the session row and there is no parameter that could name
 * anyone else (see `lib/myScreenshots.ts`, where the id is a required argument
 * rather than a filter). What an agent may now see is their own captures,
 * read-only; what remains true is that no agent can see another person's,
 * because the query cannot be asked about one.
 *
 * The team-wide view *is* a path rule, and `/reports` already covers the page
 * side of it — `/reports/team` is prefixed by it, so `canAccess` hides the nav
 * item and the page's own `requireRole` refuses an agent who types the URL.
 * `/api/reports` is added so the endpoint behind that screen is described by
 * the same policy as the screen; the enforcement is `apiAdmin()` inside the
 * handler, which is what an agent with curl actually meets.
 */
/*
 * `/screenshots` and `/api/screenshots` are the administrator's screenshot
 * viewer — the screen and the endpoints behind it. Unlike call recordings,
 * which are gated by *who uploaded them* and therefore cannot be a path rule,
 * this genuinely is one: no agent may reach the administrator's viewer or any
 * endpoint behind it, for their own captures or anybody's. Their own are served
 * by `/api/performance/me/screenshots`, a separate read-only pair of endpoints
 * that cannot be pointed at a person — see the note above. Nothing under this
 * prefix has changed, and nothing under it is reachable by an agent.
 *
 * `/api/monitor/screenshots` is not affected and is not related. That is the
 * desktop client's upload route, bearer-authenticated per device, and it is
 * listed among the public paths above for the reason given there — prefix
 * matching here is on the whole path, so the two never meet.
 */
/*
 * `/api/time-adjustments` is the manual time-correction endpoint, and it is the
 * only path on this list that *writes* to `work_sessions`. It is named
 * separately rather than nested under `/api/reports` because a correction is
 * not a report: reading somebody's hours and rewriting them are different
 * powers, and the policy should not have to be inferred from a URL prefix that
 * was chosen for a screen.
 *
 * Deliberately not here: `/time-tracking` and `/api/time-tracking/me`, which
 * are an agent's own tracking record — the same rule, and the same reasoning,
 * as `/my-performance` above. The endpoint takes no user id and queries the
 * session's own; the admin view of the same data is `/reports/time`, a
 * different screen behind a different endpoint, admin-only at both ends.
 */
/*
 * `/api/admin` is screenshot deletion — `DELETE /api/admin/screenshots` and
 * `DELETE /api/admin/screenshots/:id`. It is the one place in this application
 * where an `admin` segment appears in a URL, and the exception is deliberate:
 * the read side of that feature is `/api/screenshots` above, and destroying a
 * screenshot is a different power from looking at one. Giving the destructive
 * half its own prefix means a client that knows the viewer's URL cannot reach
 * the delete by guessing a verb, and means this list describes the two
 * separately. The enforcement is `apiAdmin()` inside each handler, which is what
 * an agent with curl actually meets.
 */
/*
 * Deliberately not here: `/downloads` and `/api/downloads`, the SpiderHunts
 * Monitor installer. Every signed-in user may fetch it, and agents most of all
 * — it is the software they are required to run, so an admin-only download
 * would lock out the people the feature exists for.
 *
 * "Not admin-only" is not "public": neither path is in `PUBLIC_PATHS` above, so
 * the proxy still turns away a request with no session cookie, and both route
 * handlers call `apiUser()`, which resolves the session against Postgres. What
 * an agent cannot do is change any of it — there is no upload, no version
 * setting and no write verb anywhere in the feature. The installer is placed on
 * the server during deployment and the routes only ever read.
 */
/*
 * Deliberately not here: `/demo-websites` and `/api/demo-websites`. Demo
 * Websites is a *module*, not an administrator's screen — an agent whose
 * account has been granted it may read every record in it, and an agent who has
 * not may read none — so "who may reach this path" cannot be answered by a role
 * and therefore cannot be answered by this file. It is a column on the `users`
 * row, and the rule lives where it can actually be enforced: `requireModule`
 * and `apiModule` in `lib/authz.ts`, which read that column from Postgres on
 * every request.
 *
 * The *writes* under that prefix are administrator-only, and they are not
 * listed either, for the reason `/api/meetings/:id/recording*` is not: the
 * split is by verb rather than by path. `GET /api/demo-websites/:id` and
 * `DELETE /api/demo-websites/:id` are the same URL with two different answers,
 * and a prefix list can only give one. Each handler names its own guard —
 * `apiModule("demoWebsites")` to read, `apiAdmin()` to write — and that is what
 * an agent with curl actually meets.
 *
 * The same is true in the other direction for the Leads module, which is why
 * `/` and `/meetings` are not on this list either: they never were, because
 * every role could reach them, and now they are gated by a column rather than
 * by a role. `/import`, `/export` and the report paths below stay exactly as
 * they are — those are administrator screens, which is a different statement.
 */
const ADMIN_PREFIXES = [
  "/api/admin",
  "/export",
  "/import",
  "/reports",
  "/screenshots",
  "/settings",
  "/users",
  "/api/leads/upload",
  "/api/reports",
  "/api/screenshots",
  "/api/time-adjustments",
  "/api/users",
] as const;

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname);
}

/** Prefix match on a segment boundary, so `/users-export` is not `/users`. */
export function isAdminPath(pathname: string): boolean {
  return ADMIN_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function canAccess(role: Role, pathname: string): boolean {
  return role === "ADMIN" || !isAdminPath(pathname);
}

/**
 * Turn an untrusted `?callbackUrl=` into something safe to `Location:`.
 *
 * The whole point of the parameter is that an attacker can put anything in it
 * and mail the link to someone. Rules:
 *
 *   - must be a path on this site — `//evil.com` and `https://evil.com` are
 *     both absolute URLs to a browser, and `/\evil.com` is treated as `//` by
 *     some of them, so anything that is not a single leading slash is refused;
 *   - no backslashes at all, which closes the `/\/evil.com` variants;
 *   - never `/login`, or a successful sign-in bounces straight back to the
 *     form it just came from.
 *
 * Anything rejected falls back to the workspace rather than erroring: a
 * mangled link should still sign you in.
 */
export function safeCallbackUrl(raw: string | null | undefined): string {
  if (!raw) return HOME_PATH;
  if (!raw.startsWith("/")) return HOME_PATH;
  if (raw.startsWith("//") || raw.includes("\\")) return HOME_PATH;
  // Control characters can smuggle a second header past a careless proxy.
  if (hasControlCharacter(raw)) return HOME_PATH;

  const [pathname] = raw.split(/[?#]/, 1);
  if (pathname === LOGIN_PATH || pathname.startsWith(`${LOGIN_PATH}/`)) return HOME_PATH;

  return raw;
}

/** CR, LF, NUL and friends — anything below 0x20, plus DEL. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
