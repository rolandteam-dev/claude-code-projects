import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 30;
// A cron trigger must never be served from a cache.
export const dynamic = "force-dynamic";

/**
 * Battr nightly trigger — Vercel cron → GitHub `workflow_dispatch`.
 *
 * Why this exists: GitHub's own `schedule:` for .github/workflows/battr-audit.yml
 * is best effort. It started the 1 Dec run ~16 hours late and never started the
 * 2 Dec run at all. Vercel cron fires on the minute, so it does the starting and
 * GitHub still does the running.
 *
 * What it does: once a night (vercel.json → 03:00 UTC, 7 PM PST / 8 PM PDT) it
 * asks GitHub to start the Battr audit workflow on `main` with trigger=vercel-cron.
 * It does NOT run the audit, touch Follow Up Boss, or decide live vs dry — the
 * workflow does that (the BATTR_LIVE repository variable still decides).
 *
 * Duplicates are safe: the workflow's `guard` job lets one automated start through
 * per audit day (scripts/battr/nightly-guard.mjs), so this can overlap with the
 * GitHub schedule without a second batch of sweeps.
 *
 * Auth: Vercel sends `Authorization: Bearer ${CRON_SECRET}` on cron calls. The
 * header is the only accepted form here (no `?secret=`, which would leak into
 * logs). With CRON_SECRET unset the route refuses everything.
 *
 * Env (Vercel project → Settings → Environment Variables, Production):
 *   CRON_SECRET            shared secret; Vercel adds it to cron requests itself
 *   GITHUB_DISPATCH_TOKEN  GitHub token that may dispatch workflows (Actions: write)
 *   BATTR_DISPATCH_REPO    optional, default rolandteam-dev/claude-code-projects
 *   BATTR_DISPATCH_REF     optional, default main
 * Setup notes: docs/battr-nightly-trigger.md
 *
 * Neither secret value is ever logged or returned.
 */

const DEFAULT_REPO = "rolandteam-dev/claude-code-projects";
const DEFAULT_REF = "main";
const WORKFLOW_FILE = "battr-audit.yml";

function sha(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Constant-time check of the Bearer header against CRON_SECRET. */
function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = req.headers.get("authorization") ?? "";
  return timingSafeEqual(sha(header), sha(`Bearer ${secret}`));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function GET(req: Request) {
  if (!authorized(req)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) {
    console.error("battr-trigger: GITHUB_DISPATCH_TOKEN is not set — nothing was dispatched");
    return NextResponse.json({ ok: false, error: "GITHUB_DISPATCH_TOKEN is not set" }, { status: 500 });
  }

  const repo = (process.env.BATTR_DISPATCH_REPO || DEFAULT_REPO).trim();
  const ref = (process.env.BATTR_DISPATCH_REF || DEFAULT_REF).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return NextResponse.json({ ok: false, error: "BATTR_DISPATCH_REPO must look like owner/name" }, { status: 500 });
  }

  const url = `https://api.github.com/repos/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
  const body = JSON.stringify({ ref, inputs: { task: "audit", trigger: "vercel-cron" } });

  // Vercel does not retry a failed cron call, so retry here on a network error or a
  // 5xx. A 4xx (bad token, wrong repo, no permission) will not get better: stop.
  let status = 0;
  let detail = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "roland-battr-trigger",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body,
        cache: "no-store",
      });
      status = res.status;
      if (res.status === 204) {
        console.log(`battr-trigger: dispatched ${WORKFLOW_FILE} on ${repo}@${ref} (attempt ${attempt})`);
        return NextResponse.json({ ok: true, dispatched: WORKFLOW_FILE, repo, ref, at: new Date().toISOString() });
      }
      // GitHub's error body is a short message; it never echoes the token.
      detail = (await res.text()).slice(0, 300);
      if (res.status < 500) break;
    } catch (err) {
      detail = err instanceof Error ? err.message : "fetch failed";
    }
    if (attempt < 3) await sleep(attempt * 2000);
  }

  console.error(`battr-trigger: dispatch FAILED (GitHub status ${status || "none"}): ${detail}`);
  return NextResponse.json({ ok: false, error: "dispatch failed", githubStatus: status || null, detail }, { status: 502 });
}
