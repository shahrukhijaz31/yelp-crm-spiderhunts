import { Prisma } from "./generated/prisma/client";
import { prisma } from "./prisma";

/**
 * A brake on the expensive things a signed-in person can ask for.
 *
 * ---------------------------------------------------------------------------
 * What this is for, and what it is not
 * ---------------------------------------------------------------------------
 * Every endpoint behind this limiter is already authenticated and already
 * authorized: an administrator may import a CSV, and nothing here changes that.
 * What it stops is the *rate*, which authorization has nothing to say about — a
 * script holding one valid session cookie replaying the export screen or the
 * search query in a loop is a denial of service against everybody else's
 * portal, performed by a caller who is allowed to make each individual request.
 *
 * The four endpoints chosen are the ones where a single request costs the
 * server real work:
 *
 *   search            a `LIKE '%…%'` across the whole leads table
 *   export            the export screen reads every lead in one go
 *   import            parses and merges up to 8MB of CSV inside one request
 *   screenshot delete up to 500 rows and 500 files per call
 *
 * The limits are deliberately loose. They are set where a person working
 * normally — even quickly, even with several tabs open — never meets them, and
 * a loop does within seconds. A limiter that interrupts an administrator doing
 * their job would be removed within a week, and then there would be none.
 *
 * ---------------------------------------------------------------------------
 * In Postgres, for the reason the screenshot limiter gives
 * ---------------------------------------------------------------------------
 * `lib/loginThrottle.ts` keeps its windows in a `Map` and is honest that this
 * is not a distributed limiter; that is a fair trade there, where the real
 * brake is scrypt. It is the wrong trade here. The portal runs two PM2 workers
 * and two blue/green slots during a deploy, so an in-process counter would give
 * each caller as many windows as there are processes and drop them all on
 * restart. `lib/screenshotRateLimit.ts` already solved this with one row and
 * one conditional statement, and this is the same shape generalised.
 *
 * ---------------------------------------------------------------------------
 * One statement, therefore atomic
 * ---------------------------------------------------------------------------
 * The claim is a single `INSERT … ON CONFLICT DO UPDATE … RETURNING`, so two
 * workers racing the same key are serialised by the row lock Postgres takes for
 * the update, and the count each one reads back is the count after its own
 * increment. There is no read-then-write to lose, no transaction spanning the
 * work being limited, and nothing to clean up if a process dies mid-request.
 *
 * Both clocks are the database's. `now()` decides when a window opened and
 * `now()` decides whether it has closed, so the two PM2 workers cannot disagree
 * about a window because their system clocks differ.
 */

export interface RateLimitRule {
  /** Bucket prefix, so two actions by the same person never share a window. */
  action: string;
  /** Requests permitted per window. */
  limit: number;
  windowSeconds: number;
}

/**
 * GET /api/leads with a search term.
 *
 * The search box is debounced at 300ms and every other filter is a single
 * click, so a person generates a handful of these a minute. 120 leaves two a
 * second sustained, across every tab they have open.
 */
export const LEAD_SEARCH_LIMIT: RateLimitRule = {
  action: "lead-search",
  limit: 120,
  windowSeconds: 60,
};

/**
 * GET /api/demo-websites with a search term.
 *
 * The same rule as the worklist's search and for the same reason: the term is
 * a `contains` over five columns, which is the one clause on that table that
 * cannot use an index. A status filter or a page turn is an indexed read and is
 * deliberately left alone.
 *
 * Counted against the session's user id, which the guard resolved from the
 * session row in Postgres. Nothing in the request names the bucket, so an
 * agent cannot spend somebody else's allowance or dodge their own.
 */
export const DEMO_WEBSITE_SEARCH_LIMIT: RateLimitRule = {
  action: "demo-website-search",
  limit: 120,
  windowSeconds: 60,
};

/**
 * The Export Data screen, which reads every lead in the table to render.
 *
 * 30 in five minutes is a page load every ten seconds, sustained — far past
 * anyone picking rows and choosing a format, and far short of a loop.
 */
export const LEAD_EXPORT_LIMIT: RateLimitRule = {
  action: "lead-export",
  limit: 30,
  windowSeconds: 5 * 60,
};

/**
 * GET /api/leads/export — the token API.
 *
 * One bucket for the token, since there is one token. 120 a minute lets a
 * script walk 1,000-row pages of a large table at two a second, and stops a
 * runaway loop from holding a database connection continuously.
 */
export const LEAD_API_EXPORT_LIMIT: RateLimitRule = {
  action: "lead-api-export",
  limit: 120,
  windowSeconds: 60,
};

/**
 * POST /api/leads/upload — an 8MB CSV parsed and merged inside the request.
 *
 * The expensive one, and the rarest: an import is a deliberate act performed a
 * few times a day at most. Ten in ten minutes covers a bad file being corrected
 * and retried repeatedly, which is the only realistic burst.
 */
export const LEAD_IMPORT_LIMIT: RateLimitRule = {
  action: "lead-import",
  limit: 10,
  windowSeconds: 10 * 60,
};

/**
 * DELETE /api/admin/screenshots — up to 500 rows and 500 files per call.
 *
 * 20 in five minutes is still 10,000 screenshots in five minutes, so a real
 * clear-out is not obstructed; what it costs is the ability to sit in a loop
 * issuing 500-file deletions.
 */
export const SCREENSHOT_BULK_DELETE_LIMIT: RateLimitRule = {
  action: "screenshot-bulk-delete",
  limit: 20,
  windowSeconds: 5 * 60,
};

/**
 * POST /api/auth/reset/request — "email me a reset code".
 *
 * The odd one out in this file, and worth saying why it belongs here anyway.
 * Every other rule above throttles an authenticated caller, so the subject is a
 * user id from the session; this endpoint is public by necessity — somebody
 * locked out has no session — so the subject is the username they typed, and,
 * separately, their IP. That is weaker: a caller picks their own bucket by
 * picking what to type. It is still worth having, because what it protects is
 * not the server's CPU but somebody else's inbox, and the account bucket bounds
 * exactly that no matter who is doing the typing.
 *
 * `lib/loginThrottle.ts` would be the natural home, but its windows live in a
 * `Map` per process — fine for a brake whose real cost is scrypt, wrong for one
 * that decides how many emails get sent, where two PM2 workers would mean two
 * allowances. This limiter is a row in Postgres and does not have that problem.
 *
 * Five an hour per account is far past anyone recovering a password once (a
 * one-minute cooldown in `lib/passwordReset.ts` already covers double-clicks
 * and second tabs), and short of anything that could be called a mail flood.
 */
export const PASSWORD_RESET_REQUEST_LIMIT: RateLimitRule = {
  action: "password-reset-request",
  limit: 5,
  windowSeconds: 60 * 60,
};

/**
 * The same endpoint, counted by source address instead.
 *
 * The account bucket stops one mailbox being flooded; this stops one machine
 * walking a list of usernames to find out which of them send mail. Higher,
 * because a whole office shares one NAT address — the same reason
 * `lib/loginThrottle.ts` sets its per-IP ceiling above its per-account one.
 */
export const PASSWORD_RESET_REQUEST_IP_LIMIT: RateLimitRule = {
  action: "password-reset-request-ip",
  limit: 20,
  windowSeconds: 60 * 60,
};

/**
 * `POST /api/monitor/pairing/start`, by source address.
 *
 * The one unauthenticated *write* the pairing flow adds, and the subject has to
 * be the address because a pairing names nobody — that is the design, not an
 * oversight. Ten in ten minutes is far past an agent whose first attempt timed
 * out, and well short of anything that fills a table whose rows expire in five
 * minutes anyway. Higher than the per-account rules above for the usual reason:
 * a whole office shares one NAT address.
 */
export const MONITOR_PAIRING_START_LIMIT: RateLimitRule = {
  action: "monitor-pairing-start",
  limit: 10,
  windowSeconds: 10 * 60,
};

/**
 * `POST /api/monitor/pairing/poll`, by source address.
 *
 * Checked before the device code is looked up, so an unknown code cannot buy an
 * unlimited stream of indexed reads. A workstation polls every five seconds for
 * at most five minutes, which is sixty polls; 600 leaves room for a shared
 * address with several agents connecting at once, plus retries and jitter.
 */
export const MONITOR_PAIRING_POLL_LIMIT: RateLimitRule = {
  action: "monitor-pairing-poll",
  limit: 600,
  windowSeconds: 10 * 60,
};

/**
 * `POST /api/account/workstations/approve`, by session user id.
 *
 * Nothing here is guessable — the request id is 32 random bytes — so this is
 * not a brake on finding a pairing. It bounds what a stolen or borrowed session
 * can do with the endpoint at all, and it is deliberately well above any real
 * use: twenty connections in ten minutes is more workstations than anybody has.
 *
 * Deny and disconnect get no rule. Both are idempotent single-row updates
 * scoped to the caller's own account, so a flood of them changes nothing and
 * costs a write to refuse — and `consumeRateLimit` fails open regardless.
 */
export const WORKSTATION_APPROVE_LIMIT: RateLimitRule = {
  action: "workstation-approve",
  limit: 20,
  windowSeconds: 10 * 60,
};

export interface RateLimitVerdict {
  allowed: boolean;
  /** Seconds until the current window closes. Sent as `Retry-After`. */
  retryAfterSeconds: number;
  /** Requests counted in the current window, this one included. */
  count: number;
}

/**
 * Count this request against the caller's window and say whether to serve it.
 *
 * `subject` is the user id from the session for every authenticated rule —
 * never anything the client sent, so there is no parameter a request could use
 * to be counted as somebody else. The two password-reset rules are the stated
 * exception and say so at their definitions: a caller with no session can only
 * be identified by what they typed and where they connected from.
 *
 * Fails **open** on a database error, and that is the opposite of what
 * `lib/screenshotRateLimit.ts` does — deliberately, because the two are
 * protecting against different things. That one is the enforcement of a
 * monitoring policy against a client that may be hostile, so it must not wave
 * anything through. This one is a fairness brake in front of endpoints that are
 * already authenticated and already authorized; if Postgres is unreachable then
 * the endpoint behind this is about to fail on its own, and turning a database
 * blip into "the administrator cannot import" adds an outage rather than
 * preventing one. The failure is logged so it cannot be silent.
 */
export async function consumeRateLimit(
  rule: RateLimitRule,
  subject: string,
): Promise<RateLimitVerdict> {
  const key = `${rule.action}:${subject}`;

  try {
    const rows = await prisma.$queryRaw<Array<{ count: number; window_started_at: Date }>>(
      Prisma.sql`
        INSERT INTO rate_limits (key, window_started_at, count)
        VALUES (${key}, now(), 1)
        ON CONFLICT (key) DO UPDATE SET
          count =
            CASE
              WHEN rate_limits.window_started_at
                     <= now() - make_interval(secs => ${rule.windowSeconds}::double precision)
              THEN 1
              ELSE rate_limits.count + 1
            END,
          window_started_at =
            CASE
              WHEN rate_limits.window_started_at
                     <= now() - make_interval(secs => ${rule.windowSeconds}::double precision)
              THEN now()
              ELSE rate_limits.window_started_at
            END
        RETURNING count, window_started_at
      `,
    );

    const row = rows[0];
    if (!row) {
      // Cannot happen — `RETURNING` on an upsert always yields the row — but a
      // limiter that throws is worse than one that abstains.
      console.error("[rate-limit] upsert returned no row for", rule.action);
      return { allowed: true, retryAfterSeconds: 0, count: 0 };
    }

    const elapsedMs = Date.now() - row.window_started_at.getTime();
    const remaining = Math.ceil((rule.windowSeconds * 1000 - elapsedMs) / 1000);

    return {
      allowed: row.count <= rule.limit,
      retryAfterSeconds: Math.min(Math.max(remaining, 1), rule.windowSeconds),
      count: row.count,
    };
  } catch (error) {
    console.error(`[rate-limit] could not count ${rule.action}:`, error);
    return { allowed: true, retryAfterSeconds: 0, count: 0 };
  }
}

/**
 * The 429 to send when a verdict refuses.
 *
 * One message for all four endpoints, and it says nothing about the limit or
 * how much of it is left: a caller probing for the shape of the brake learns
 * only that there is one.
 */
export function tooManyRequestsJson(verdict: RateLimitVerdict): Response {
  return Response.json(
    {
      error: "rate_limited",
      message: "That is a lot of requests at once. Try again in a moment.",
    },
    {
      status: 429,
      headers: {
        "Cache-Control": "no-store",
        "Retry-After": String(verdict.retryAfterSeconds),
      },
    },
  );
}

/**
 * Count and refuse in one call, for a handler that has nothing else to do with
 * the verdict. Returns the response to send, or null to carry on.
 */
export async function rateLimitRefusal(
  rule: RateLimitRule,
  subject: string,
): Promise<Response | null> {
  const verdict = await consumeRateLimit(rule, subject);
  return verdict.allowed ? null : tooManyRequestsJson(verdict);
}
