import { identityKeys } from "./cleanLeads";
import { weekBounds, type CategoryOption, type CountryOption } from "./filters";
import { Prisma } from "./generated/prisma/client";
import { describeLeadActivity, recordLeadActivity } from "./leadActivity";
import { LEAD_CREATED, diffLead, type LeadChangeEntry } from "./leadChangeRules";
import { listLeadChanges } from "./leadChanges";
import type { LeadScope } from "./leadScope";
import { UNKNOWN_LOCATION, buildTownIndex, parseAddressLocation } from "./leadLocation";
import { fromIsoDate, toCreateData, toLead } from "./leadMapping";
import type { LeadPageMeta, LeadPageQuery, LeadSort, LeadSortKey } from "./leadQuery";
import { normalisePhone, type LeadStats } from "./leadUtils";
import { prisma } from "./prisma";
import {
  CALL_STATUSES,
  LEAD_SOURCES,
  MESSAGE_STATUSES,
  WHATSAPP_ANSWERS,
  isCalled,
  type CallStatus,
  type Lead,
  type LeadDetailFields,
  type LeadEditableFields,
  type LeadSource,
  type MessageStatus,
  type WhatsappAnswer,
} from "./types";
import type { LeadWorkCounts, LeadWorkState } from "./workState";

/**
 * Every database query the app makes.
 *
 * Row <-> `Lead` conversion lives next door in `lib/leadMapping.ts` (pure, no
 * client), so this file is only the queries and the validation guarding them.
 */

/*
 * Scope.
 *
 * Every read a contributor can reach takes a `LeadScope` (`lib/leadScope.ts`)
 * and puts it in the query — required rather than optional, so a new caller
 * has to say "the whole pool" out loud instead of getting it by forgetting.
 * `null` is the whole pool; a contributor's scope is the leads they added.
 */

/** The scope as a clause against the `leads l` alias, or null for no clause. */
function scopeSql(scope: LeadScope): Prisma.Sql | null {
  return scope ? Prisma.sql`l.created_by_user_id = ${scope.createdById}` : null;
}

/** `WHERE <scope>`, or nothing — for the aggregates with no other condition. */
function scopeWhereSql(scope: LeadScope): Prisma.Sql {
  const clause = scopeSql(scope);
  return clause ? Prisma.sql`WHERE ${clause}` : Prisma.empty;
}

/** The scope as a typed-client `where`. */
function scopeWhere(scope: LeadScope): Prisma.LeadWhereInput {
  return scope ? { createdById: scope.createdById } : {};
}

/**
 * Every lead, in a stable order.
 *
 * Ordered by insertion so a CSV keeps the order it was uploaded in — the
 * worklist is worked top to bottom, and rows that shuffle between page loads
 * are disorienting. `id` breaks ties, because `created_at` has millisecond
 * resolution and a `createMany` writes a whole file inside one millisecond.
 *
 * **This reads the whole table**, and every row it returns is serialised into
 * the HTML of whichever page asked for it. That cost is linear in the size of
 * the workspace and is paid on every visit, so the list of callers is kept as
 * short as it can be. Today it is one screen:
 *
 *   /export  writes every matching row to a file, and "every matching row" is
 *            not a page. There is no smaller honest answer for it.
 *
 * The three screens that used to call it no longer do, because none of them
 * actually wanted the rows:
 *
 *   /meetings  wanted the agenda, which is a `where` — {@link listMeetingLeads}
 *   /reports   wanted aggregates, which Postgres counts — {@link leadStats}
 *   /import    wanted a total, which is a `count(*)` — {@link countLeads}
 *
 * The worklist never did: it goes through {@link listLeadsPage}, so an agent
 * opening the call list downloads twenty rows rather than several thousand.
 */
export async function listLeads(): Promise<Lead[]> {
  const rows = await prisma.lead.findMany({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map(toLead);
}

// --- the token API's read (GET /api/leads/export) ---------------------------

export interface ApiLeadQuery {
  /** Empty means every source. */
  sources: LeadSource[];
  /** Empty means every status. */
  statuses: CallStatus[];
  /** Only leads added at or after this instant. */
  since: Date | null;
  /** Resume strictly after this (createdAt, id) — see {@link listLeadsForApi}. */
  after: { createdAt: Date; id: string } | null;
  /**
   * Rows to return. Always bounded: the CSV format streams by calling this
   * repeatedly rather than asking for everything — an unbounded read of the
   * Yelp table ran production out of memory once.
   */
  limit: number;
}

export interface ApiLead extends Lead {
  /** ISO instants. */
  createdAt: string;
  updatedAt: string;
  /** Which scraper push or import the row arrived in, when it came from one. */
  sourceBatch: string | null;
}

/**
 * Leads for the external API, in insertion order, paged by **keyset** rather
 * than offset.
 *
 * Insertion order is the one a caller can page through while the scraper keeps
 * writing: a new lead lands at the end, so it never shifts a row from one page
 * into the next. `OFFSET` would — every insert ahead of the reader's position
 * would show it a lead twice — and the worklist's other sort keys (status,
 * name) change underneath it as agents work. The `id` tiebreak is required for
 * the same reason it is in {@link listLeads}: a whole import shares one
 * millisecond of `created_at`.
 *
 * Fetches one row past `limit` to learn whether another page exists without a
 * separate `count(*)`.
 *
 * Whole pool, no `LeadScope`: the caller is a token, not a person, and the
 * token is the administrator's.
 */
export async function listLeadsForApi(
  query: ApiLeadQuery,
): Promise<{ leads: ApiLead[]; hasMore: boolean }> {
  const where: Prisma.LeadWhereInput = {
    ...(query.sources.length > 0 ? { source: { in: query.sources } } : {}),
    ...(query.statuses.length > 0 ? { status: { in: query.statuses } } : {}),
    AND: [
      ...(query.since ? [{ createdAt: { gte: query.since } }] : []),
      ...(query.after
        ? [
            {
              OR: [
                { createdAt: { gt: query.after.createdAt } },
                { createdAt: query.after.createdAt, id: { gt: query.after.id } },
              ],
            },
          ]
        : []),
    ],
  };

  const rows = await prisma.lead.findMany({
    where,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: query.limit + 1,
  });

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;

  return {
    hasMore,
    leads: page.map((row) => ({
      ...toLead(row),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      sourceBatch: row.sourceBatch,
    })),
  };
}

/**
 * The meetings agenda, and nothing else.
 *
 * `isMeetingLead` (lib/meetings.ts) is "interested, or a date in the diary",
 * and this is that predicate written as a `where` — the same rule, moved from
 * the browser to the database. The Meetings screen used to read the whole table
 * and drop the non-meetings on the client, which meant a workspace of several
 * thousand leads sent all of them to render an agenda of a dozen.
 *
 * Both arms are indexed (`@@index([status])`, `@@index([callbackDate])`), so
 * this stays a pair of index scans as the table grows rather than the
 * sequential read it replaces.
 *
 * The two definitions must not drift: a lead that appears here but fails
 * `isMeetingLead` would be fetched and then silently dropped, and one that
 * fails here but passes it would vanish from the agenda altogether. If the
 * predicate changes, change both.
 */
export async function listMeetingLeads(scope: LeadScope): Promise<Lead[]> {
  const rows = await prisma.lead.findMany({
    where: {
      ...scopeWhere(scope),
      OR: [{ status: "interested" }, { callbackDate: { not: null } }],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map(toLead);
}

/**
 * How many leads there are. One `count(*)`, no rows.
 *
 * The Import screen shows this figure and nothing else about the lead set, so
 * it asks for this rather than for the table it was reading to call `.length`
 * on the result.
 */
export async function countLeads(): Promise<number> {
  return prisma.lead.count();
}

// --- the worklist's paginated read ------------------------------------------

/*
 * Why raw SQL for the filter, when everything else here is the typed client.
 *
 * `matchesFilters` (lib/filters.ts) is the definition of what the worklist
 * shows, and the server has to reproduce it *exactly* — a lead that the old
 * in-memory filter kept and a paginated query drops is a lead an agent stops
 * being shown, silently. Every clause below except one has a direct Prisma
 * equivalent; the exception is phone search, which compares digits only, so
 * that typing `4155550182` finds `(415) 555-0182`. That needs
 * `regexp_replace(phone, '[^0-9]', '', 'g')` inside the predicate, and Prisma's
 * `where` has no room for a SQL expression on the *column* side.
 *
 * Splitting the difference (typed `where` plus a second pass for phones) does
 * not work either: the phone match is one arm of an OR with the text match, so
 * the two cannot be separate queries without either losing rows or unioning
 * them by hand — which is more raw SQL, not less.
 *
 * The blast radius is kept small deliberately. The raw statements below select
 * `count(*)` and `id` and nothing else; the page's rows are then fetched
 * through `prisma.lead.findMany` and mapped by the same `toLead` every other
 * read uses, so no column type is ever decoded twice, in two ways, by two
 * layers. Every value is a bound parameter — the only thing built by string
 * concatenation is the shape of the WHERE clause itself.
 */

/**
 * Escape the characters `LIKE` treats as wildcards.
 *
 * Without this a search for `50%` matches every lead, and one for `_` matches
 * all of them too. Postgres's default `LIKE` escape is the backslash, which is
 * why the backslash itself has to go first.
 */
function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * The tab and the filter rail as one `WHERE` clause.
 *
 * Read this beside `isInView` and `matchesFilters` — the cases are in the same
 * order and mean the same things. `Prisma.empty` when nothing is constrained,
 * so the "All leads" tab with no filters is a plain scan and not `WHERE true`.
 */
/**
 * The rows in one queue, against the `leads l` alias.
 *
 * New and Called are one column, two halves of the table, no overlap and no
 * gap. SMS Sent cuts across both: it reads the message status and ignores
 * `first_called_at`, so a texted lead nobody has rung is in New and here at
 * once. Shared by the page query and {@link leadQueueFacets}, so the list and
 * the counts beside its filters cannot disagree about what a queue holds.
 */
function workStateSql(workState: LeadWorkState): Prisma.Sql {
  if (workState === "sms") {
    return Prisma.sql`l.message_status IN ('sms_sent', 'whatsapp_sent')`;
  }
  // Every lead in scope — a contributor's single list.
  if (workState === "all") return Prisma.sql`TRUE`;
  return workState === "called"
    ? Prisma.sql`l.first_called_at IS NOT NULL`
    : Prisma.sql`l.first_called_at IS NULL`;
}

function leadFilterSql(query: LeadPageQuery, scope: LeadScope): Prisma.Sql {
  const { workState, view, filters, today } = query;
  const clauses: Prisma.Sql[] = [];

  // --- whose leads (lib/leadScope.ts) — before anything the caller chose ---
  const scoped = scopeSql(scope);
  if (scoped) clauses.push(scoped);

  // --- the queue (lib/workState.ts) ---
  // The outermost narrowing, and the only one with no equivalent in
  // `matchesFilters`: the queue is a property of the row, not of what the agent
  // has ticked.
  clauses.push(workStateSql(workState));

  // --- the tab (lib/views.ts) ---
  // `callback_date <= today` covers "due today" and "overdue" in one comparison;
  // NULL callbacks drop out of the comparison on their own, which is exactly
  // what `callbackState` returning "none" does.
  if (view === "callback") {
    clauses.push(Prisma.sql`l.callback_date <= ${today}::date`);
  } else if (view === "overdue") {
    clauses.push(Prisma.sql`l.callback_date < ${today}::date`);
  } else if (view === "issues") {
    // `!lead.website` in JS is true for both null and "", so both here too.
    clauses.push(Prisma.sql`(l.website IS NULL OR l.website = '')`);
  }

  // --- status: empty means "all statuses", never "none" ---
  if (filters.statuses.length > 0) {
    clauses.push(Prisma.sql`l.status::text IN (${Prisma.join(filters.statuses)})`);
  }

  // --- message status: the same "empty means all" rule, over the second enum.
  //     Cast to text like the others so the bound parameters stay strings and
  //     an unknown value is a query that matches nothing rather than a
  //     Postgres enum-cast error ---
  if (filters.messageStatuses.length > 0) {
    clauses.push(
      Prisma.sql`l.message_status::text IN (${Prisma.join(filters.messageStatuses)})`,
    );
  }

  // --- source: empty means "every directory", never "none" — same rule as
  //     status, and the same reason: the filter narrows, it does not exclude ---
  if (filters.sources.length > 0) {
    clauses.push(Prisma.sql`l.source::text IN (${Prisma.join(filters.sources)})`);
  }

  // --- category: a lead matches if it has *any* of them (`&&` is overlap) ---
  if (filters.categories.length > 0) {
    clauses.push(
      Prisma.sql`l.categories && ARRAY[${Prisma.join(filters.categories)}]::text[]`,
    );
  }

  // --- added by a contributor: the creator's role, read from `users` now
  //     rather than stamped on the lead, so it follows a role change ---
  if (filters.addedByContributor) {
    clauses.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = l.created_by_user_id AND u.role::text = 'CONTRIBUTOR'
      )`,
    );
  }

  // --- On WhatsApp: yes / no are the boolean, unknown is its NULL ---
  if (filters.whatsapp.length > 0) {
    const arms = filters.whatsapp.map((answer) =>
      answer === "yes"
        ? Prisma.sql`l.on_whatsapp = true`
        : answer === "no"
          ? Prisma.sql`l.on_whatsapp = false`
          : Prisma.sql`l.on_whatsapp IS NULL`,
    );
    clauses.push(Prisma.sql`(${Prisma.join(arms, " OR ")})`);
  }

  /* --- country (lib/leadLocation.ts) ---
   *
   * An `IN` list with an extra arm for the leads whose address the parser could
   * not read. That arm is the reason `UNKNOWN_LOCATION` exists: `NULL IN ('US')`
   * is NULL and never true, so without it "Unknown location" would be an option
   * that matched nothing at all. See `matchesLocation` in `lib/filters.ts` —
   * same rules, same order.
   */
  if (filters.countries.length > 0) {
    const named = filters.countries.filter((value) => value !== UNKNOWN_LOCATION);
    const arms: Prisma.Sql[] = [];
    if (named.length > 0) {
      arms.push(Prisma.sql`l.country IN (${Prisma.join(named)})`);
    }
    if (filters.countries.length !== named.length) {
      arms.push(Prisma.sql`l.country IS NULL`);
    }
    clauses.push(Prisma.sql`(${Prisma.join(arms, " OR ")})`);
  }

  /*
   * --- demo content (lib/filters.ts `DEMO_FILTERS`) ---
   *
   * The one clause here that leaves `leads`, and it is a semi-join rather than
   * a JOIN on purpose: `EXISTS` stops at the first matching row and cannot
   * duplicate a lead, which a join onto a UNIQUE column would not either — but
   * `EXISTS` says so in the query rather than relying on the reader knowing the
   * constraint. It is driven by `demo_websites.lead_id`, which is that unique
   * index, so each check is one index probe.
   *
   * Nothing is read *out* of the subquery: this decides which leads match, and
   * the demo image and link the screen draws come from `demoSummariesFor`,
   * keyed by the ids this query returns. One question per query.
   */
  if (filters.demo !== "all") {
    const hasRow = Prisma.sql`SELECT 1 FROM demo_websites d WHERE d.lead_id = l.id`;
    switch (filters.demo) {
      // Either link counts as a link, and the comments count as neither: the
      // filter offers "has a demo", "has an image" and "has a link", and a lead
      // whose only demo content is a note about it has none of the three.
      case "any":
        // A row exists only once one of the fields has been saved, but a link
        // cleared off a row that still has an image leaves the row behind — so
        // "has a demo" asks about the fields, not about the row.
        clauses.push(
          Prisma.sql`EXISTS (${hasRow} AND (d.image_storage_key IS NOT NULL OR d.demo_url IS NOT NULL OR d.demo_url_2 IS NOT NULL))`,
        );
        break;
      case "none":
        clauses.push(
          Prisma.sql`NOT EXISTS (${hasRow} AND (d.image_storage_key IS NOT NULL OR d.demo_url IS NOT NULL OR d.demo_url_2 IS NOT NULL))`,
        );
        break;
      case "image":
        clauses.push(Prisma.sql`EXISTS (${hasRow} AND d.image_storage_key IS NOT NULL)`);
        break;
      case "link":
        clauses.push(
          Prisma.sql`EXISTS (${hasRow} AND (d.demo_url IS NOT NULL OR d.demo_url_2 IS NOT NULL))`,
        );
        break;
    }
  }

  // --- callback range (lib/filters.ts `matchesCallback`) ---
  switch (filters.callback) {
    case "today":
      clauses.push(Prisma.sql`l.callback_date = ${today}::date`);
      break;
    case "overdue":
      clauses.push(Prisma.sql`l.callback_date < ${today}::date`);
      break;
    case "any":
      clauses.push(Prisma.sql`l.callback_date IS NOT NULL`);
      break;
    case "none":
      clauses.push(Prisma.sql`l.callback_date IS NULL`);
      break;
    case "week": {
      const { start, end } = weekBounds(today);
      clauses.push(
        Prisma.sql`l.callback_date BETWEEN ${start}::date AND ${end}::date`,
      );
      break;
    }
    case "custom": {
      clauses.push(Prisma.sql`l.callback_date IS NOT NULL`);
      if (filters.callbackFrom) {
        clauses.push(Prisma.sql`l.callback_date >= ${filters.callbackFrom}::date`);
      }
      if (filters.callbackTo) {
        clauses.push(Prisma.sql`l.callback_date <= ${filters.callbackTo}::date`);
      }
      break;
    }
    case "all":
    default:
      break;
  }

  /* --- free text ---
   *
   * The one clause here that cannot use an index. `LIKE '%…%'` over an
   * expression is a sequential scan by construction, and no btree index helps a
   * leading wildcard.
   *
   * WHY THERE IS NO TRIGRAM INDEX. It was considered and deliberately not added.
   * A `pg_trgm` GIN index would have to be on the *expressions* — the four-column
   * `lower(… || ' ' || …)` concatenation and the digits-only `regexp_replace` —
   * because that is what the predicate compares, and two expression indexes
   * bring a `CREATE EXTENSION`, an insert cost on every scraper push, and a
   * second definition of the search that has to stay byte-identical to the one
   * above or it is silently not used. Against a table of a few thousand rows
   * (~1,700 in production today) a scan of this shape is single-digit
   * milliseconds, so all of that would buy nothing measurable.
   *
   * What the cost of a search is bounded by instead: the 200-character cap on
   * the needle (`lib/leadQuery.ts`) and the per-user rate limit on searching at
   * all (`lib/rateLimit.ts`). Revisit the index when the table reaches a size
   * where an `EXPLAIN ANALYZE` of this query is worth the two extra definitions,
   * not before.
   */
  const needle = filters.query.trim().toLowerCase();
  if (needle) {
    // The same four fields `matchesQuery` joins, concatenated in the same order
    // with the same single space, so a needle that spans two of them behaves
    // identically here and there. `owner` is the only nullable one.
    const alternatives: Prisma.Sql[] = [
      Prisma.sql`lower(l.name || ' ' || l.address || ' ' || coalesce(l.owner, '') || ' ' || l.notes) LIKE ${`%${likeEscape(needle)}%`}`,
    ];

    // Three digits is the floor `matchesQuery` sets: below it almost every
    // number in the table contains the needle and the result is noise.
    const digits = normalisePhone(needle);
    if (digits.length >= 3) {
      alternatives.push(
        Prisma.sql`regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g') LIKE ${`%${digits}%`}`,
      );
    }

    clauses.push(Prisma.sql`(${Prisma.join(alternatives, " OR ")})`);
  }

  return clauses.length > 0
    ? Prisma.sql`WHERE ${Prisma.join(clauses, " AND ")}`
    : Prisma.empty;
}

/**
 * The sorted column as a SQL expression.
 *
 * Held here, keyed by {@link LeadSortKey}, rather than taking a column name
 * from the caller: `ORDER BY` is the one clause in this query that cannot be a
 * bound parameter, so the only defence against a column name arriving from a
 * URL is that no column name ever does. `parseLeadSearchParams` narrows the
 * query string to one of five keys and this map turns a key into SQL — the two
 * strings interpolated below (`ASC`/`DESC`) come from the same closed set.
 *
 * Three details that decide whether the sort is actually usable:
 *
 *   - **Case-insensitive.** Raw Postgres ordering puts every capitalised name
 *     ahead of every lowercase one, so `Zeta` sorts before `acme`. `lower()`
 *     is what makes an A–Z column read as A–Z.
 *   - **Blanks last, in both directions.** The address and category columns are
 *     often empty and the phone one is nullable; `NULLIF(…, '')` folds "" into
 *     NULL so a fixed `NULLS LAST` sinks all of them either way. Ascending by
 *     address should open with the addresses, not with forty blank cells.
 *   - **Phones compare as digits**, matching how they are *searched* — so
 *     `(415) 555-0182` and `415-555-0182` land beside each other rather than
 *     being separated by their punctuation.
 */
function sortExpression(key: Exclude<LeadSortKey, "default">): Prisma.Sql {
  switch (key) {
    case "name":
      return Prisma.sql`lower(nullif(l.name, ''))`;
    case "phone":
      return Prisma.sql`nullif(regexp_replace(coalesce(l.phone, ''), '[^0-9]', '', 'g'), '')`;
    case "address":
      return Prisma.sql`lower(nullif(l.address, ''))`;
    case "category":
      // `categories[1]` — Postgres arrays are 1-indexed, and the row renders
      // the list in stored order, so the first tag is the one on screen.
      // An empty array indexes to NULL and sinks with the other blanks.
      return Prisma.sql`lower(nullif(l.categories[1], ''))`;
  }
}

/**
 * The full `ORDER BY`, sorted column first and the stable order last.
 *
 * The `created_at, id` tail is not decoration: an `OFFSET` into an order with
 * ties is free to break them differently per statement, which shows some leads
 * twice and hides others as the pager walks. Every lead shares a category with
 * dozens of others, so without a tiebreak that is the common case, not an edge
 * one. Keeping the same tail as {@link listLeads} also means the unsorted table
 * is byte-for-byte the query it was before sorting existed.
 *
 * The two queues have different *defaults*, because they are read for different
 * reasons. New keeps insertion order — a scraped batch is meant to be worked
 * top to bottom, and that has been the worklist's order since it existed.
 * Called is a record rather than a queue, and the question asked of it is "what
 * did I just do", so it leads with the most recently worked: `updated_at`, the
 * column that already tracks exactly that, rather than a second timestamp that
 * would have to be kept in step by hand. SMS Sent is read the same way and
 * takes the same order.
 *
 * A heading click overrides both. An explicit sort is the agent saying what
 * they want the order to be, and it means the same thing in either queue.
 */
function leadOrderSql(sort: LeadSort, workState: LeadWorkState): Prisma.Sql {
  const stable = Prisma.sql`l.created_at ASC, l.id ASC`;
  if (sort.key === "default") {
    return workState !== "new"
      ? Prisma.sql`l.updated_at DESC, ${stable}`
      : stable;
  }

  const direction = sort.direction === "desc" ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  return Prisma.sql`${sortExpression(sort.key)} ${direction} NULLS LAST, ${stable}`;
}

export interface LeadPageResult extends LeadPageMeta {
  leads: Lead[];
}

/**
 * One page of the worklist, plus how many rows the filter actually matched.
 *
 * The count is of the *filtered* set, not the table: a tab and a filter that
 * leave 42 leads report 42, and the pager walks those 42. It is a separate
 * statement from the page fetch because `LIMIT` and `count(*)` cannot both be
 * had from one query without a window function that would then be computed for
 * every matching row.
 *
 * `page` is clamped to the last page rather than obeyed. A bookmarked
 * `?page=87` whose filter now matches thirty rows should show the thirty, not
 * an empty table with no way to tell why — so the effective page comes back in
 * the result and the client adopts it.
 *
 * Ordering is {@link leadOrderSql} — the header's chosen column, then the same
 * `created_at, id` tail {@link listLeads} uses. It always ends there: an
 * `OFFSET` into an unstable order shows some leads twice and hides others
 * entirely.
 */
export async function listLeadsPage(
  query: LeadPageQuery,
  scope: LeadScope,
): Promise<LeadPageResult> {
  const where = leadFilterSql(query, scope);
  const orderBy = leadOrderSql(query.sort, query.workState);
  const { pageSize } = query;

  const [{ count: total }] = await prisma.$queryRaw<{ count: number }[]>(
    // `::int` because Postgres counts in bigint, which the driver hands back as
    // a BigInt that `JSON.stringify` then refuses to serialise.
    Prisma.sql`SELECT count(*)::int AS count FROM leads l ${where}`,
  );

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, query.page), totalPages);

  // Two steps rather than `SELECT *`: this statement decides *which* rows, and
  // `findMany` below reads them through the generated client, so column
  // decoding (the `date` columns especially) stays in one place for every read
  // in the app. The second query is a primary-key lookup of at most 100 ids.
  const idRows =
    total === 0
      ? []
      : await prisma.$queryRaw<{ id: string }[]>(
          Prisma.sql`
            SELECT l.id FROM leads l ${where}
            ORDER BY ${orderBy}
            LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
          `,
        );

  const ids = idRows.map((row) => row.id);
  const rows =
    ids.length > 0 ? await prisma.lead.findMany({ where: { id: { in: ids } } }) : [];

  // `findMany` returns them in whatever order it likes; the page's order was
  // decided above, so it is reapplied here rather than re-sorted.
  const byId = new Map(rows.map((row) => [row.id, row]));
  const leads = ids
    .map((id) => byId.get(id))
    .filter((row) => row !== undefined)
    .map(toLead);

  return { leads, total, page, pageSize, totalPages };
}

// --- the lead workspace's single-row read ------------------------------------

/**
 * One lead, plus the bookkeeping timestamps the workspace's activity trail is
 * built from.
 *
 * Deliberately *not* folded into `Lead`. That type is the shape the table, the
 * export, the CSV parser and the filters all speak, and three timestamps that
 * exactly one screen reads would have to be carried by every one of them —
 * including the CSV path, where `createdAt` has no meaning until the row is
 * written. So the workspace asks for what it needs and the shared type is left
 * alone.
 *
 * Every field here already exists in Postgres (see schema.prisma). Nothing was
 * added to record activity: the timeline is assembled from facts the table has
 * always kept, which is why it can only say what actually happened.
 */
export interface LeadDetail {
  lead: Lead;
  /** ISO instants — the browser formats them in the reader's own timezone. */
  createdAt: string;
  updatedAt: string;
  /** When the lead was first worked, or null while it is still New. */
  firstCalledAt: string | null;
  /** Which import the row arrived in, when it came from one. */
  sourceBatch: string | null;
  /** Who typed it in by hand, when somebody did. */
  addedBy: { id: string; name: string } | null;
  /** Every recorded edit, newest first (see `lib/leadChanges.ts`). */
  changes: LeadChangeEntry[];
}

/**
 * One lead by id, or null when the id does not name one *within this scope*.
 * A contributor asking for somebody else's lead gets the same null as for one
 * that does not exist.
 */
export async function getLeadDetail(id: string, scope: LeadScope): Promise<LeadDetail | null> {
  const row = await prisma.lead.findFirst({
    where: { id, ...scopeWhere(scope) },
    include: { createdBy: { select: { id: true, name: true } } },
  });
  if (!row) return null;

  return {
    lead: toLead(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    firstCalledAt: row.firstCalledAt?.toISOString() ?? null,
    sourceBatch: row.sourceBatch,
    addedBy: row.createdBy,
    changes: await listLeadChanges(row.id),
  };
}

/** Whether this id names a lead inside this scope. One indexed lookup. */
export async function isLeadInScope(id: string, scope: LeadScope): Promise<boolean> {
  return (await prisma.lead.count({ where: { id, ...scopeWhere(scope) } })) > 0;
}

/**
 * The lead that comes after this one **in the list the agent opened it from**.
 *
 * This is what makes "Next lead" a workflow rather than a shuffle. The query is
 * the worklist's own — the same queue, tab, filters and sort, built by the same
 * two functions {@link listLeadsPage} uses — so an agent working New + Dental
 * is handed the next New dental lead and never a stranger from the far end of
 * the table.
 *
 * `position` is the 1-based ordinal the current lead occupied when its tab was
 * opened, carried in the URL. It exists for one case, and that case is the
 * common one: saving a call outcome moves a lead from New to Called, so by the
 * time anyone presses Next the current lead is **no longer in the set** and
 * `WHERE id = current` finds nothing. The rows behind it have each shifted up
 * by one, which means the lead now standing at the old ordinal is exactly the
 * one that was next. `coalesce` picks that up when the direct lookup fails, and
 * the whole thing stays one statement.
 *
 * Null when there is nothing after it — the end of the queue, a filter that no
 * longer matches anything, or an id that was never in this list to begin with.
 */
export async function nextLeadId(
  query: LeadPageQuery,
  currentId: string,
  position: number | null,
  scope: LeadScope,
): Promise<string | null> {
  const where = leadFilterSql(query, scope);
  const orderBy = leadOrderSql(query.sort, query.workState);

  const rows = await prisma.$queryRaw<{ id: string }[]>(
    Prisma.sql`
      WITH ordered AS (
        SELECT l.id, row_number() OVER (ORDER BY ${orderBy}) AS rn
        FROM leads l ${where}
      )
      SELECT id FROM ordered
      WHERE rn = coalesce(
        (SELECT rn + 1 FROM ordered WHERE id = ${currentId}),
        ${position}::bigint
      )
      LIMIT 1
    `,
  );

  return rows[0]?.id ?? null;
}

/**
 * The headline numbers, counted by Postgres instead of by the browser.
 *
 * These used to be `computeStats` over the array the client already had, which
 * was free and exactly consistent with the table below it. Once the client
 * stops holding every lead it cannot count them, so the aggregate moves here —
 * the change README.md named as the point to revisit.
 *
 * Deliberately *not* filtered by the tab or the filter rail. The strip, the tab
 * badges and the status counts in the filter panel all describe the whole
 * workspace ("there are 41 overdue callbacks"); narrowing them by the filter
 * that is currently applied would make the number an agent uses to decide what
 * to work on depend on what they happened to have ticked.
 *
 * `today` is the agent's own date for the reason given in `LeadPageQuery`.
 */
export async function leadStats(today: string, scope: LeadScope): Promise<LeadStats> {
  const todayDate = fromIsoDate(today);
  // Callers validate the format, so this is a programming error rather than bad
  // input — and a null here would turn `callbackDate: todayDate` into "callback
  // is unset", quietly reporting every undated lead as due today.
  if (!todayDate) throw new Error(`leadStats expected YYYY-MM-DD, got ${today}`);

  // One transaction, so the figures describe the same instant. A status total
  // that had counted a lead the callback totals had not would show up as a
  // stat bar that does not add up.
  const scoped = scopeWhereSql(scope);
  const owned = scopeWhere(scope);
  const [
    groups,
    sourceGroups,
    messageGroups,
    whatsappGroups,
    total,
    callbackDueToday,
    callbackOverdue,
    missingWebsite,
  ] = await prisma.$transaction([
      // Raw rather than `groupBy` only because `groupBy`'s inferred result type
      // is widened past usefulness by `$transaction`'s tuple; the statement is
      // the one `groupBy` would have written.
      prisma.$queryRaw<{ status: CallStatus; count: number }[]>(
        Prisma.sql`SELECT l.status::text AS status, count(*)::int AS count FROM leads l ${scoped} GROUP BY l.status`,
      ),
      // Two rows at most, and inside the same transaction as the status counts
      // so the two breakdowns of the same table cannot add up to two different
      // totals on the same screen.
      prisma.$queryRaw<{ source: LeadSource; count: number }[]>(
        Prisma.sql`SELECT l.source::text AS source, count(*)::int AS count FROM leads l ${scoped} GROUP BY l.source`,
      ),
      // Three rows at most, and in the same transaction for the same reason as
      // the two breakdowns above it.
      prisma.$queryRaw<{ status: MessageStatus; count: number }[]>(
        Prisma.sql`SELECT l.message_status::text AS status, count(*)::int AS count FROM leads l ${scoped} GROUP BY l.message_status`,
      ),
      prisma.$queryRaw<{ key: WhatsappAnswer; count: number }[]>(
        Prisma.sql`SELECT ${WHATSAPP_ANSWER_SQL} AS key, count(*)::int AS count FROM leads l ${scoped} GROUP BY 1`,
      ),
      prisma.lead.count({ where: owned }),
      prisma.lead.count({ where: { ...owned, callbackDate: todayDate } }),
      prisma.lead.count({ where: { ...owned, callbackDate: { lt: todayDate } } }),
      // `!lead.website` again: null and "" are both "no website".
      prisma.lead.count({ where: { ...owned, OR: [{ website: null }, { website: "" }] } }),
    ]);

  const byStatus = Object.fromEntries(
    CALL_STATUSES.map((status) => [status, 0]),
  ) as Record<CallStatus, number>;
  for (const group of groups) byStatus[group.status] += group.count;

  // Seeded at zero for every source, so a directory nobody has scraped yet
  // still appears in the filter panel — as an option reading "0" rather than as
  // an option that is silently missing.
  const bySource = Object.fromEntries(
    LEAD_SOURCES.map((source) => [source, 0]),
  ) as Record<LeadSource, number>;
  for (const group of sourceGroups) bySource[group.source] += group.count;

  // Seeded at zero on the same terms as `bySource`: a message status nobody
  // has used yet is an option reading "0", not an option that is missing.
  const byMessageStatus = Object.fromEntries(
    MESSAGE_STATUSES.map((status) => [status, 0]),
  ) as Record<MessageStatus, number>;
  for (const group of messageGroups) byMessageStatus[group.status] += group.count;

  const byWhatsapp = Object.fromEntries(
    WHATSAPP_ANSWERS.map((answer) => [answer, 0]),
  ) as Record<WhatsappAnswer, number>;
  for (const group of whatsappGroups) byWhatsapp[group.key] += group.count;

  // `isCalled` is "anything but not_called", so the not-called count *is* the
  // uncalled total and there is nothing to add up.
  const notCalled = byStatus.not_called;

  return {
    total,
    called: total - notCalled,
    notCalled,
    byStatus,
    byMessageStatus,
    bySource,
    byWhatsapp,
    callbackDueToday,
    callbackOverdue,
    missingWebsite,
  };
}

/** The filter rail's per-option counts, for one queue. */
export type LeadQueueFacets = Pick<
  LeadStats,
  "byStatus" | "byMessageStatus" | "bySource" | "byWhatsapp"
>;

/** `on_whatsapp` as a {@link WhatsappAnswer}, for grouping. */
const WHATSAPP_ANSWER_SQL = Prisma.sql`CASE WHEN l.on_whatsapp IS NULL THEN 'unknown' WHEN l.on_whatsapp THEN 'yes' ELSE 'no' END`;

/**
 * How many leads in one queue sit behind each Status, Message and Source
 * checkbox.
 *
 * Scoped to the queue, unlike {@link leadStats}: those figures describe the
 * workspace and feed the headline strip and the reports, but a number beside a
 * checkbox is read as "tick this and you get this many". Counted over the whole
 * table, Called offered "WhatsApp sent · 1" for a lead that was only in New, and
 * ticking it showed nothing.
 *
 * Still not narrowed by the filters themselves, so ticking one option does not
 * turn every other option's count to zero.
 */
export async function leadQueueFacets(
  workState: LeadWorkState,
  scope: LeadScope,
): Promise<LeadQueueFacets> {
  const scoped = scopeSql(scope);
  const queue = scoped
    ? Prisma.sql`${workStateSql(workState)} AND ${scoped}`
    : workStateSql(workState);

  // One transaction, so the three breakdowns describe the same instant.
  const [statusRows, messageRows, sourceRows, whatsappRows] = await prisma.$transaction([
    prisma.$queryRaw<{ key: CallStatus; count: number }[]>(
      Prisma.sql`SELECT l.status::text AS key, count(*)::int AS count FROM leads l WHERE ${queue} GROUP BY l.status`,
    ),
    prisma.$queryRaw<{ key: MessageStatus; count: number }[]>(
      Prisma.sql`SELECT l.message_status::text AS key, count(*)::int AS count FROM leads l WHERE ${queue} GROUP BY l.message_status`,
    ),
    prisma.$queryRaw<{ key: LeadSource; count: number }[]>(
      Prisma.sql`SELECT l.source::text AS key, count(*)::int AS count FROM leads l WHERE ${queue} GROUP BY l.source`,
    ),
    prisma.$queryRaw<{ key: WhatsappAnswer; count: number }[]>(
      Prisma.sql`SELECT ${WHATSAPP_ANSWER_SQL} AS key, count(*)::int AS count FROM leads l WHERE ${queue} GROUP BY 1`,
    ),
  ]);

  // Seeded at zero, like `leadStats`: an option nobody in this queue has is an
  // option reading "0", not an option that is missing.
  function tally<K extends string>(keys: readonly K[], rows: { key: K; count: number }[]) {
    const counts = Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
    for (const row of rows) counts[row.key] += row.count;
    return counts;
  }

  return {
    byStatus: tally(CALL_STATUSES, statusRows),
    byMessageStatus: tally(MESSAGE_STATUSES, messageRows),
    bySource: tally(LEAD_SOURCES, sourceRows),
    byWhatsapp: tally(WHATSAPP_ANSWERS, whatsappRows),
  };
}

/**
 * The New and Called totals behind the tab badges.
 *
 * Deliberately unfiltered, exactly like {@link leadStats} and for the same
 * reason: these numbers describe the workspace ("there are 843 leads nobody has
 * called"), and an agent uses them to decide what to do next. Narrowing them by
 * whatever is currently typed in the search box would make "how much is left"
 * depend on what happened to be ticked, and the number would drop as they typed
 * without anything having been worked. The *pager* is the filtered count, and
 * it already says so — "Showing 1–20 of 42".
 *
 * One statement rather than two counts, so the pair can never describe two
 * different instants and add up to the wrong total. `FILTER` reads the column
 * once; `::int` for the same reason it appears in `listLeadsPage` — Postgres
 * counts in bigint and `JSON.stringify` refuses to serialise one.
 */
export async function leadWorkCounts(scope: LeadScope): Promise<LeadWorkCounts> {
  const [row] = await prisma.$queryRaw<
    { fresh: number; called: number; messaged: number; everything: number }[]
  >(
    Prisma.sql`
      SELECT
        count(*) FILTER (WHERE l.first_called_at IS NULL)::int     AS fresh,
        count(*) FILTER (WHERE l.first_called_at IS NOT NULL)::int AS called,
        count(*) FILTER (WHERE l.message_status IN ('sms_sent', 'whatsapp_sent'))::int AS messaged,
        count(*)::int AS everything
      FROM leads l ${scopeWhereSql(scope)}
    `,
  );

  return {
    new: row?.fresh ?? 0,
    called: row?.called ?? 0,
    sms: row?.messaged ?? 0,
    all: row?.everything ?? 0,
  };
}

/**
 * Every distinct category in the table, most common first — the list the
 * filter panel offers, previously derived by `collectCategories` from the array
 * in memory.
 *
 * `categories` is a `text[]`, so the rows are expanded with a lateral `unnest`
 * and de-duplicated per lead first: a listing tagged `["Dentist", "Dentist"]`
 * is one dentist, which is what counting in JS with a `Set`-free loop over
 * `lead.categories` also produced. Leads with no categories join to nothing and
 * contribute nothing, as they should.
 *
 * Sorted in JS rather than SQL so ties break by `localeCompare` — the same
 * ordering the panel had before, and one Postgres's collation would not
 * necessarily reproduce.
 */
export async function leadCategories(scope: LeadScope): Promise<CategoryOption[]> {
  const rows = await prisma.$queryRaw<{ name: string; count: number }[]>(
    Prisma.sql`
      SELECT c AS name, count(*)::int AS count
      FROM (
        SELECT DISTINCT l.id, c
        FROM leads l, LATERAL unnest(l.categories) AS c
        ${scopeWhereSql(scope)}
      ) tagged
      GROUP BY c
    `,
  );

  return rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Every country in the table, with a count each — the list the Location group
 * in the filter panel offers.
 *
 * NULL is carried through as {@link UNKNOWN_LOCATION} rather than dropped. A
 * lead whose address defeated the parser is still a lead somebody has to call,
 * and the count of them is the only signal that a shape of address is being
 * missed — hiding it would make the parser look perfect by construction.
 *
 * Called once per page load like `leadCategories` beside it, and served by
 * `leads_country_city_idx`: the grouped column is that index's leading one, so
 * this is an index-only scan rather than a walk over the table.
 */
export async function leadCountries(scope: LeadScope): Promise<CountryOption[]> {
  const rows = await prisma.$queryRaw<{ country: string | null; count: number }[]>(
    Prisma.sql`
      SELECT l.country, count(*)::int AS count
      FROM leads l ${scopeWhereSql(scope)}
      GROUP BY l.country
    `,
  );

  // Most common first, ties alphabetical — the ordering `leadCategories` uses,
  // sorted in JS for the same reason: `localeCompare` and not Postgres's
  // collation, so the panel's lists all read the same way.
  return rows
    .map((row) => ({ code: row.country ?? UNKNOWN_LOCATION, count: row.count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/**
 * Apply an agent's inline edit. Returns the saved row, or null if it is gone.
 *
 * `actorId` is the signed-in user, supplied by the route handler from the
 * session — never from the request body, which has no say in whose work this
 * is. When it is present the save is also *attributed*: the acts it represents
 * are appended to `lead_activities` (see `lib/leadActivity.ts`), which is the
 * only record anywhere of who worked which lead and therefore the source of
 * every per-agent figure in the portal.
 *
 * Optional so that a caller with no user — a migration, a script, the scraper —
 * can still write a lead without inventing an author for it. Every path a
 * person's work travels does pass one.
 *
 * Every field the save actually changes is also written to `lead_changes`, in
 * the same transaction as the update, so the lead's history cannot miss an edit
 * that landed or record one that did not.
 *
 * The details (`name`, `phone`, `website`, `source`) are accepted here, but the
 * route only passes them for a role allowed to correct them — see
 * `canEditLeadDetails`. A lead outside `scope` is "not found".
 */
export async function updateLeadFields(
  id: string,
  changes: Partial<LeadEditableFields & LeadDetailFields>,
  actorId: string | undefined,
  scope: LeadScope,
): Promise<Lead | null> {
  // Only the keys actually present are written, so a PATCH carrying just
  // `{ status }` cannot blank out someone's notes.
  const data: Record<string, unknown> = {};
  if ("status" in changes) data.status = changes.status;
  if ("messageStatus" in changes) data.messageStatus = changes.messageStatus;
  if ("onWhatsapp" in changes) data.onWhatsapp = changes.onWhatsapp;
  if ("notes" in changes) data.notes = changes.notes;
  if ("callbackDate" in changes) data.callbackDate = fromIsoDate(changes.callbackDate ?? null);
  if ("meetingTime" in changes) data.meetingTime = changes.meetingTime;
  if ("meetingAttendees" in changes) data.meetingAttendees = changes.meetingAttendees;
  if ("meetingNotes" in changes) data.meetingNotes = changes.meetingNotes;
  if ("meetingCompletedAt" in changes) {
    data.meetingCompletedAt = fromIsoDate(changes.meetingCompletedAt ?? null);
  }
  if ("name" in changes) data.name = changes.name;
  if ("phone" in changes) data.phone = changes.phone;
  if ("website" in changes) data.website = changes.website;
  if ("source" in changes) data.source = changes.source;
  if ("address" in changes) data.address = changes.address;
  if ("url" in changes) data.url = changes.url;

  const row = await prisma.lead.findFirst({ where: { id, ...scopeWhere(scope) } });
  if (!row) return null;
  if (Object.keys(data).length === 0) return toLead(row);

  // Country and town are derived from the address (`lib/leadLocation.ts`), so
  // a new address re-derives them. Only a *new* one: the edit form always sends
  // the address, and re-parsing an unchanged scraped address here — without the
  // town index the importer had — could lose a town it had recognised.
  if ("address" in data && data.address !== row.address) {
    Object.assign(data, parseAddressLocation(String(data.address ?? "")));
  }

  /*
   * New -> Called, and only here.
   *
   * This is the single place a lead crosses over, hung off the save that was
   * already happening rather than a second endpoint or a button. Opening a
   * lead, expanding it, dialling the number or typing into a field reach no
   * write at all, so none of them can move it — which is exactly the rule:
   * saving a call outcome is what counts as having called.
   *
   * Three conditions, each doing real work:
   *
   *   - `"status" in changes` — a save that carries a status is an outcome
   *     being recorded. A notes-only or callback-only PATCH is bookkeeping and
   *     leaves an uncalled lead uncalled.
   *   - `isCalled(...)` — every status except `not_called` is the result of a
   *     call (see CALL_STATUS_LABELS: they read "Called - No answer" and so
   *     on). Explicitly setting a lead *back* to "Not called" is someone
   *     undoing a mis-click, and must not be what promotes it.
   *   - `firstCalledAt === null` — first only. A Called lead being re-worked
   *     keeps the instant it was first called; nothing in the app ever moves
   *     this value or clears it, so no later edit, status change or correction
   *     can send a lead back to the New queue.
   *
   * `updatedAt` is stamped by Prisma on this same write, which is what orders
   * the Called list — so a lead just worked is at the top of it.
   */
  if (
    "status" in changes &&
    changes.status !== undefined &&
    isCalled(changes.status) &&
    row.firstCalledAt === null
  ) {
    data.firstCalledAt = new Date();
  }

  const before = toLead(row);
  const saved = await prisma.$transaction(async (tx) => {
    const updated = toLead(await tx.lead.update({ where: { id }, data }));
    // Diffed against what was actually written, not against the request — a
    // field re-saved with the value it already had is not a change.
    const history = diffLead(before, updated);
    if (history.length > 0) {
      await tx.leadChange.createMany({
        data: history.map((change) => ({ leadId: id, userId: actorId ?? null, ...change })),
      });
    }
    return updated;
  });

  // Attribution, after the lead is safely written and never in its way. The
  // "before" values come from the row already read above, so classifying the
  // save costs no extra query — and awaiting it means a save that returns has
  // been counted, which is what lets an agent watch their own numbers move as
  // they work. A failure inside is logged and swallowed there: reporting must
  // not be the reason a call outcome is lost.
  if (actorId) {
    await recordLeadActivity(id, actorId, describeLeadActivity(before, changes));
  }

  return saved;
}

/** What a hand-added lead may carry: the details, and optionally a first outcome. */
export type NewLeadInput = LeadDetailFields & Partial<LeadEditableFields>;

/**
 * Add one lead by hand. Administrators and contributors only — the route checks.
 *
 * `actorId` is the session's user and becomes `created_by_user_id`, which is
 * what puts the lead in a contributor's scope. It goes into the shared pool as
 * well, so an administrator sees it beside the scraped leads.
 *
 * The form may already carry a status, call notes or a meeting: a contributor
 * often adds a lead straight after the first call. Those are written like any
 * other edit — a called status stamps `first_called_at` (in `toCreateData`), the
 * acts go to `lead_activities`, and every value set goes to the history after
 * the "Lead added" row.
 *
 * No duplicate check against the pool, unlike `mergeLeads`: a person typing a
 * lead in is telling us they want it, and refusing it because a scraped row
 * shares the number would hide a lead from the one person working it.
 */
export async function createLead(input: NewLeadInput, actorId: string): Promise<Lead> {
  const blank: Lead = {
    id: "",
    name: input.name,
    address: input.address,
    categories: [],
    phone: input.phone,
    website: input.website,
    rating: null,
    owner: null,
    url: input.url,
    source: input.source,
    country: null,
    city: null,
    status: "not_called",
    messageStatus: "not_messaged",
    onWhatsapp: null,
    notes: "",
    callbackDate: null,
    meetingTime: null,
    meetingAttendees: null,
    meetingNotes: "",
    meetingCompletedAt: null,
  };

  // Only the keys the form sent, so an absent field keeps the blank default
  // rather than becoming `undefined` on its way into the insert.
  const working: Partial<LeadEditableFields> = {};
  for (const key of Object.keys(input) as (keyof NewLeadInput)[]) {
    if (
      key in blank &&
      !["name", "phone", "website", "address", "source", "url"].includes(key)
    ) {
      (working as Record<string, unknown>)[key] = input[key];
    }
  }

  const created = await prisma.$transaction(async (tx) => {
    const lead = toLead(
      await tx.lead.create({
        data: { ...toCreateData({ ...blank, ...working }, null), createdById: actorId },
      }),
    );
    await tx.leadChange.createMany({
      data: [
        { leadId: lead.id, userId: actorId, field: LEAD_CREATED, oldValue: null, newValue: lead.name },
        // The first outcome, if the form carried one. Diffed against the blank
        // lead with the same details, so only the working fields appear.
        ...diffLead({ ...blank, id: lead.id }, lead).map((change) => ({
          leadId: lead.id,
          userId: actorId,
          ...change,
        })),
      ],
    });
    return lead;
  });

  await recordLeadActivity(created.id, actorId, describeLeadActivity(blank, working));
  return created;
}

/*
 * `replaceAllLeads` used to live here — deleteMany + createMany in one
 * transaction, called by the CSV upload. It was correct while the worklist was
 * React state that a reload discarded anyway, and actively dangerous once the
 * table held real call history: a second import destroyed every status, note
 * and callback the agents had entered.
 *
 * Both write paths now merge. It is deleted rather than left unused because an
 * exported `deleteMany({})` on the leads table is the kind of function that
 * gets wired back up by someone who only reads its name. Emptying the table on
 * purpose is a database operation — see deploy/README.md.
 */

export interface MergeLeadsResult {
  /** Rows written to the table. */
  inserted: number;
  /** Rows already present (same phone, or same name at the same address). */
  skippedExisting: number;
}

/**
 * Postgres caps a statement at 65535 bound parameters and `createMany` sends
 * one INSERT; at ~16 columns a row that is ~4000 rows. 1000 keeps a wide margin
 * and still means a 40k-row scrape is 40 statements, not 40k.
 */
const INSERT_CHUNK = 1000;

/**
 * Add scraped leads to the worklist without disturbing what is already there.
 *
 * Used by both write paths: the scraper's `POST /api/leads/ingest`, which runs
 * on a schedule and would otherwise wipe an agent's work on every run, and the
 * CSV upload, which had the same problem the second time anyone used it.
 *
 * A business already in the table is left completely untouched — including its
 * scraped fields, so neither a re-scrape nor a re-upload can overwrite an
 * address an agent has since corrected by hand.
 *
 * Duplicate matching uses `identityKeys`, the same rule `cleanLeads` applies
 * within a single file, so "already have it" means the same thing at both ends.
 *
 * Not transactional across the read and the write: two ingests running at the
 * same instant could both decide a lead is new and insert it twice. The scraper
 * pushes serially and there is no unique constraint on phone by design (see
 * schema.prisma), so this is left as-is rather than paid for with a serializable
 * transaction on every import.
 */
export async function mergeLeads(
  incoming: Lead[],
  sourceBatch: string | null,
): Promise<MergeLeadsResult> {
  // Only the three identity columns are read: pulling whole rows would mean
  // dragging every note and meeting field over the wire to answer a set
  // membership question.
  const existing = await prisma.lead.findMany({
    select: { name: true, address: true, phone: true, country: true, city: true },
  });

  const seen = new Set(existing.flatMap(identityKeys));

  /*
   * The towns already known, for reading the run-on addresses in this push.
   *
   * Most scraped addresses run the town into the street line with no comma
   * (`3909 Macleod Trail SE Calgary, AB …`), and the only safe way to find the
   * town in one is to recognise a name the data has already spelled out — see
   * `TownIndex`. Built from the rows fetched immediately above rather than from
   * a query of its own, so duplicate detection and this share one read.
   *
   * A town nobody has spelled out yet is simply not found, and that lead reads
   * "Unknown town" until it is — at which point re-running the backfill picks
   * up every earlier row that was waiting on the same name.
   */
  const towns = buildTownIndex(existing);

  const fresh: Lead[] = [];
  let skippedExisting = 0;

  for (const lead of incoming) {
    const keys = identityKeys(lead);
    if (keys.some((key) => seen.has(key))) {
      skippedExisting += 1;
      continue;
    }
    // Added as we go, so a batch containing the same business twice inserts it
    // once even when neither copy was in the table to begin with.
    for (const key of keys) seen.add(key);
    fresh.push(lead);
  }

  for (let i = 0; i < fresh.length; i += INSERT_CHUNK) {
    await prisma.lead.createMany({
      data: fresh
        .slice(i, i + INSERT_CHUNK)
        .map((lead) => toCreateData(lead, sourceBatch, towns)),
    });
  }

  return { inserted: fresh.length, skippedExisting };
}

/** Runtime guard for the `status` field arriving over the wire. */
function isCallStatus(value: unknown): value is CallStatus {
  return typeof value === "string" && (CALL_STATUSES as readonly string[]).includes(value);
}

/** The same guard for `messageStatus`, which reaches a second Postgres enum. */
function isMessageStatus(value: unknown): value is MessageStatus {
  return typeof value === "string" && (MESSAGE_STATUSES as readonly string[]).includes(value);
}

/**
 * The longest free-text field a save may carry. Far beyond any real note, and
 * there to stop one PATCH storing megabytes that every list page, export and
 * history entry would then carry on.
 */
const MAX_FREE_TEXT = 20_000;

/** `YYYY-MM-DD` and nothing else — this string reaches a date column. */
function isIsoDate(value: unknown): value is string {
  // A real calendar day, not just the shape of one: `2026-02-30` would roll
  // over to 2 March and `2026-13-01` would become null and erase the callback.
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    new Date(Date.parse(`${value}T00:00:00Z`) || 0).toISOString().slice(0, 10) === value
  );
}

/** 24-hour `HH:MM`, matching what the meeting time input produces. */
function isClockTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export class LeadEditError extends Error {}

/** Long enough for any business name; short enough that nobody pastes a page. */
const NAME_MAX = 200;
const WEBSITE_MAX = 500;
const ADDRESS_MAX = 300;

/**
 * Validate a lead's details out of a request body.
 *
 * `create` requires a name, a phone and a source — a hand-added lead with no
 * number is not something anybody can call. `edit` only checks the keys that
 * are present, like `parseLeadEdits`, and still refuses to blank the name or
 * the phone. The website and the address are optional either way.
 */
export function parseLeadDetails(
  body: unknown,
  mode: "create" | "edit",
): Partial<LeadDetailFields> {
  if (typeof body !== "object" || body === null) {
    throw new LeadEditError("Expected a JSON object.");
  }
  const input = body as Record<string, unknown>;
  const details: Partial<LeadDetailFields> = {};

  if ("name" in input || mode === "create") {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new LeadEditError("Enter the business name.");
    if (name.length > NAME_MAX) {
      throw new LeadEditError(`The name must be at most ${NAME_MAX} characters.`);
    }
    details.name = name;
  }

  if ("phone" in input || mode === "create") {
    const phone = typeof input.phone === "string" ? input.phone.trim() : "";
    // Seven digits is the shortest number worth dialling; forty characters
    // leaves room for a country code, spaces and an extension.
    if (normalisePhone(phone).length < 7 || phone.length > 40) {
      throw new LeadEditError("Enter a phone number with at least 7 digits.");
    }
    details.phone = phone;
  }

  if ("website" in input) {
    if (input.website !== null && typeof input.website !== "string") {
      throw new LeadEditError("website must be a string or null.");
    }
    const website = (input.website ?? "").trim();
    if (website.length > WEBSITE_MAX) {
      throw new LeadEditError(`The website must be at most ${WEBSITE_MAX} characters.`);
    }
    details.website = website || null;
  } else if (mode === "create") {
    details.website = null;
  }

  // The listing on Yelp or Google the lead was found on. Optional; the
  // workspace runs it through `websiteHref` before it becomes a link, so a
  // `javascript:` URL here is drawn as text and never followed.
  if ("url" in input) {
    if (input.url !== null && typeof input.url !== "string") {
      throw new LeadEditError("url must be a string or null.");
    }
    const url = (input.url ?? "").trim();
    if (url.length > WEBSITE_MAX) {
      throw new LeadEditError(`The source link must be at most ${WEBSITE_MAX} characters.`);
    }
    details.url = url || null;
  } else if (mode === "create") {
    details.url = null;
  }

  // Optional. Stored as "" rather than null when absent — the column is never
  // null (see schema.prisma).
  if ("address" in input) {
    if (input.address !== null && typeof input.address !== "string") {
      throw new LeadEditError("address must be a string or null.");
    }
    const address = (input.address ?? "").trim();
    if (address.length > ADDRESS_MAX) {
      throw new LeadEditError(`The address must be at most ${ADDRESS_MAX} characters.`);
    }
    details.address = address;
  } else if (mode === "create") {
    details.address = "";
  }

  if ("source" in input || mode === "create") {
    if (
      typeof input.source !== "string" ||
      !(LEAD_SOURCES as readonly string[]).includes(input.source)
    ) {
      throw new LeadEditError("Choose where the lead came from: Yelp or Google.");
    }
    details.source = input.source as LeadSource;
  }

  return details;
}

/**
 * Validate a PATCH body into the subset of fields an agent may edit.
 *
 * Deliberately strict rather than forgiving: a malformed date silently coerced
 * to null would look like the agent cleared a callback they had just set, and
 * they would have no way to tell. Unknown keys are ignored, which is what keeps
 * the scraped fields read-only from this endpoint.
 */
export function parseLeadEdits(body: unknown): Partial<LeadEditableFields> {
  if (typeof body !== "object" || body === null) {
    throw new LeadEditError("Expected a JSON object.");
  }
  const input = body as Record<string, unknown>;
  const edits: Partial<LeadEditableFields> = {};

  if ("status" in input) {
    if (!isCallStatus(input.status)) {
      throw new LeadEditError(`Unknown status: ${JSON.stringify(input.status)}.`);
    }
    edits.status = input.status;
  }

  if ("messageStatus" in input) {
    if (!isMessageStatus(input.messageStatus)) {
      throw new LeadEditError(
        `Unknown messageStatus: ${JSON.stringify(input.messageStatus)}.`,
      );
    }
    edits.messageStatus = input.messageStatus;
  }

  if ("onWhatsapp" in input) {
    if (typeof input.onWhatsapp !== "boolean" && input.onWhatsapp !== null) {
      throw new LeadEditError("onWhatsapp must be true, false or null.");
    }
    edits.onWhatsapp = input.onWhatsapp;
  }

  for (const key of ["notes", "meetingNotes"] as const) {
    if (key in input) {
      if (typeof input[key] !== "string") throw new LeadEditError(`${key} must be a string.`);
      if ((input[key] as string).length > MAX_FREE_TEXT) {
        throw new LeadEditError(`${key} must be at most ${MAX_FREE_TEXT} characters.`);
      }
      edits[key] = input[key];
    }
  }

  for (const key of ["callbackDate", "meetingCompletedAt"] as const) {
    if (key in input) {
      if (input[key] !== null && !isIsoDate(input[key])) {
        throw new LeadEditError(`${key} must be YYYY-MM-DD or null.`);
      }
      edits[key] = input[key] as string | null;
    }
  }

  if ("meetingTime" in input) {
    if (input.meetingTime !== null && !isClockTime(input.meetingTime)) {
      throw new LeadEditError("meetingTime must be HH:MM or null.");
    }
    edits.meetingTime = input.meetingTime as string | null;
  }

  if ("meetingAttendees" in input) {
    if (input.meetingAttendees !== null && typeof input.meetingAttendees !== "string") {
      throw new LeadEditError("meetingAttendees must be a string or null.");
    }
    if (typeof input.meetingAttendees === "string" && input.meetingAttendees.length > MAX_FREE_TEXT) {
      throw new LeadEditError(`meetingAttendees must be at most ${MAX_FREE_TEXT} characters.`);
    }
    edits.meetingAttendees = input.meetingAttendees as string | null;
  }

  return edits;
}
