import Papa from "papaparse";

import { ExportAuthError, requireExportToken } from "@/lib/exportAuth";
import { EXPORT_COLUMN_HEADERS, toExportRows } from "@/lib/exportLeads";
import { listLeadsForApi, type ApiLeadQuery } from "@/lib/leadDb";
import { LEAD_API_EXPORT_LIMIT, rateLimitRefusal } from "@/lib/rateLimit";
import { CALL_STATUSES, LEAD_SOURCES, type CallStatus, type LeadSource } from "@/lib/types";

/**
 * GET /api/leads/export — read leads from anywhere, with a token.
 *
 * The counterpart of `POST /api/leads/ingest`: that is how a scraper puts leads
 * in, this is how a script, a spreadsheet or another service takes them out.
 * `GET /api/leads` is the worklist's endpoint and needs a browser session
 * (cookie, OTP sign-in, nginx Basic Auth); this one needs only
 * `Authorization: Bearer <EXPORT_TOKEN>` and is exempt from the other two
 * (`lib/access.ts`, `deploy/nginx/leadportal.conf`).
 *
 * Query parameters, each validated against a closed set or a format — an
 * unrecognised value is a 400, not silently ignored, because a script asking
 * for `source=Yelp` and quietly getting every source is a bug nobody notices:
 *
 *   source   yelp | google — repeatable; omitted means both
 *   status   a call status (see CALL_STATUSES) — repeatable; omitted means all
 *   since    ISO date or instant; only leads added at or after it
 *   format   json (default) | csv
 *   limit    json only: rows per page, 1–1000, default 500
 *   cursor   json only: `nextCursor` from the previous page
 *
 * JSON pages by keyset (`listLeadsForApi`): follow `nextCursor` until it is
 * null, and new leads arriving mid-walk can neither duplicate nor hide a row.
 * CSV is the whole matching set in one streamed file, in the same columns — and with
 * the same formula neutralising — as the portal's own Export screen.
 */

export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

class BadParam extends Error {}

function bad(message: string): Response {
  return Response.json({ error: "invalid_parameter", message }, { status: 400 });
}

function readClosedSet<T extends string>(
  params: URLSearchParams,
  name: string,
  allowed: readonly T[],
): T[] {
  return params.getAll(name).map((raw) => {
    const value = raw.trim().toLowerCase();
    if (!(allowed as readonly string[]).includes(value)) {
      throw new BadParam(`${name}="${raw}" is not one of: ${allowed.join(", ")}.`);
    }
    return value as T;
  });
}

/** `createdAt|id`, base64url — opaque to the caller, so its shape can change. */
function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(raw: string): { createdAt: Date; id: string } {
  const [iso, id] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  const createdAt = new Date(iso ?? "");
  if (!id || Number.isNaN(createdAt.getTime())) {
    throw new BadParam("cursor is not one this endpoint issued.");
  }
  return { createdAt, id };
}

function readLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw new BadParam(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
  }
  return n;
}

function readSince(raw: string | null): Date | null {
  if (raw === null || raw.trim() === "") return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new BadParam(`since="${raw}" is not a date. Use e.g. 2026-12-01 or 2026-12-01T09:00:00Z.`);
  }
  return date;
}

/** Rows per database read while streaming a CSV. */
const CSV_CHUNK = 2000;

/**
 * The whole matching set as CSV, **streamed** a chunk at a time.
 *
 * Never built in memory. The Yelp table alone is ~140k rows, and the first
 * version of this route — one `findMany`, one `unparse`, one string — ran the
 * production process out of its heap and took the portal down. Walking the
 * same keyset `listLeadsForApi` pages by keeps memory at one chunk however
 * large the table grows, and starts sending bytes before the last row is read.
 *
 * Headers are already sent when a mid-stream read fails, so the status cannot
 * change to 503; the stream is errored instead, which cuts the connection and
 * leaves the caller with a truncated download rather than a file that looks
 * complete.
 */
function streamCsv(query: ApiLeadQuery): Response {
  const encoder = new TextEncoder();
  let after = query.after;
  let first = true;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { leads, hasMore } = await listLeadsForApi({ ...query, after, limit: CSV_CHUNK });
        if (first || leads.length > 0) {
          // `unparse` of no rows is "", header included — so an empty result
          // still gets its header line written by hand.
          const csv =
            leads.length === 0
              ? Papa.unparse([EXPORT_COLUMN_HEADERS])
              : Papa.unparse(toExportRows(leads), {
                  columns: EXPORT_COLUMN_HEADERS,
                  header: first,
                });
          // BOM so Excel reads UTF-8 accents; a newline between chunks, since
          // `unparse` does not end its output with one.
          controller.enqueue(encoder.encode(`${first ? "\uFEFF" : "\r\n"}${csv}`));
          first = false;
        }
        const last = leads.at(-1);
        if (!hasMore || !last) {
          controller.close();
          return;
        }
        after = { createdAt: new Date(last.createdAt), id: last.id };
      } catch (error) {
        console.error("GET /api/leads/export (csv) failed mid-stream:", error);
        controller.error(error);
      }
    },
  });

  const stem = query.sources.length === 1 ? query.sources[0] : "all";
  const today = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="leads-${stem}-${today}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  try {
    requireExportToken(request);
  } catch (error) {
    if (error instanceof ExportAuthError) {
      return Response.json(
        { error: error.code, message: error.message },
        { status: error.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    throw error;
  }

  const params = new URL(request.url).searchParams;

  let format: "json" | "csv";
  let query: ApiLeadQuery;
  try {
    const [fmt = "json"] = readClosedSet(params, "format", ["json", "csv"] as const);
    format = fmt;
    const cursor = params.get("cursor");
    query = {
      sources: readClosedSet<LeadSource>(params, "source", LEAD_SOURCES),
      statuses: readClosedSet<CallStatus>(params, "status", CALL_STATUSES),
      since: readSince(params.get("since")),
      after: format === "json" && cursor ? decodeCursor(cursor) : null,
      // CSV ignores it: `streamCsv` reads in its own fixed-size chunks.
      limit: format === "json" ? readLimit(params.get("limit")) : CSV_CHUNK,
    };
  } catch (error) {
    if (error instanceof BadParam) return bad(error.message);
    throw error;
  }

  const limited = await rateLimitRefusal(LEAD_API_EXPORT_LIMIT, "export-token");
  if (limited) return limited;

  if (format === "csv") return streamCsv(query);

  try {
    const { leads, hasMore } = await listLeadsForApi(query);
    const last = leads.at(-1);
    return Response.json(
      {
        leads,
        count: leads.length,
        nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("GET /api/leads/export failed:", error);
    return Response.json(
      { error: "database_unavailable", message: "Could not reach the database." },
      { status: 503 },
    );
  }
}
