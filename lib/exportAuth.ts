import { secretsMatch } from "./ingestAuth";

/**
 * The shared secret guarding `GET /api/leads/export` — the read-only API for
 * pulling leads out of the portal from a script, a spreadsheet, another
 * service: anything that cannot hold a browser session.
 *
 * A **separate token from `INGEST_TOKEN`**, on purpose. Ingest writes and this
 * reads the whole lead database; the scraper box holding the one should not
 * thereby be able to download every lead, and a reporting script holding this
 * one should not be able to push rows. Either can be rotated without touching
 * the other.
 *
 * Same rules as ingest otherwise: read at call time so a rotated env file is
 * picked up on restart, and an unset token refuses every request (503) rather
 * than falling open.
 */

export class ExportAuthError extends Error {
  constructor(
    readonly status: 401 | 503,
    readonly code: "unauthorized" | "export_not_configured",
    message: string,
  ) {
    super(message);
  }
}

/** Throws unless the request carries `Authorization: Bearer <EXPORT_TOKEN>`. */
export function requireExportToken(request: Request): void {
  const expected = process.env.EXPORT_TOKEN ?? "";
  if (!expected) {
    throw new ExportAuthError(
      503,
      "export_not_configured",
      "EXPORT_TOKEN is not set on the server, so this endpoint is disabled.",
    );
  }

  const header = request.headers.get("authorization") ?? "";
  const [scheme, ...rest] = header.split(" ");
  const presented = rest.join(" ").trim();

  if (scheme.toLowerCase() !== "bearer" || !presented || !secretsMatch(presented, expected)) {
    throw new ExportAuthError(401, "unauthorized", "Expected `Authorization: Bearer <token>`.");
  }
}
