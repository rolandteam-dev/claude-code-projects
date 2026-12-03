import { NextResponse } from "next/server";
import postgres from "postgres";

export const runtime = "nodejs";

/**
 * Read-only admin view of Battr's nightly audit reports, served from Neon.
 *
 * Battr's reports used to be committed to git (battr-logs/<id>-report.md) and
 * read on GitHub. They now persist to the Neon `battr_state` table via
 * scripts/battr/state-sync.mjs (the reports are also emailed to BATTR_REPORT_TO
 * each night). This endpoint lets you read them without git access.
 *
 *   /api/admin/battr-reports?key=ADMIN_TOKEN            → list recent reports
 *   /api/admin/battr-reports?key=ADMIN_TOKEN&path=<p>   → one report's markdown
 *
 * ADMIN_TOKEN-gated. Reads only; writes nothing.
 */
function sqlClient() {
  const url =
    process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_DATABASE_URL;
  if (!url) return null;
  return postgres(url, { max: 1, prepare: false });
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  if (!process.env.ADMIN_TOKEN || params.get("key") !== process.env.ADMIN_TOKEN) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const sql = sqlClient();
  if (!sql) return NextResponse.json({ ok: false, error: "no database configured" }, { status: 503 });
  try {
    // The table may not exist yet (no audit has persisted since the cutover).
    const reg = await sql`select to_regclass('public.battr_state') as t`;
    if (!reg[0]?.t) return NextResponse.json({ ok: true, reports: [] });

    const path = (params.get("path") ?? "").trim();
    if (path) {
      const rows = await sql`
        select content, updated_at from battr_state
        where path = ${path} and path like '%-report.md'`;
      if (!rows.length) return NextResponse.json({ ok: false, error: "report not found" }, { status: 404 });
      return new NextResponse(rows[0].content as string, {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    }

    const rows = await sql`
      select path, updated_at from battr_state
      where path like '%-report.md'
      order by updated_at desc
      limit 60`;
    return NextResponse.json({ ok: true, count: rows.length, reports: rows });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: String((e as Error)?.message ?? e) },
      { status: 500 },
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}
