#!/usr/bin/env node
/**
 * Battr state persistence — Neon, not git.
 *
 * Battr used to `git commit` its audit trail AND its cross-run state back to the
 * repository every night (the "Commit the audit trail" workflow step). That put
 * real lead names + FUB ids into git history — on what was a PUBLIC repo. This
 * helper moves that persistence to the Neon Postgres database (private), with
 * ZERO change to the audit script's own file I/O, so the live sweep logic is
 * untouched:
 *
 *   pull  — before the audit: restore the persistent files from Neon into the
 *           battr-logs/ working dir. An EMPTY store (first run) keeps whatever is
 *           already checked out as the seed. A real DB error EXITS NON-ZERO so
 *           the workflow step fails and the audit never runs without its state —
 *           a stateless run could mis-sweep leads.
 *   push  — after the audit: upsert the persistent files back into Neon. Never
 *           touches git. Retries a few times on a transient DB error.
 *   check — list which files WOULD be synced (no DB). For local verification.
 *
 * One table, keyed by each file's path relative to battr-logs/:
 *   create table battr_state (path text primary key, content text not null,
 *                             updated_at timestamptz not null default now());
 *
 * Persistent inputs the next audit reads: state/ (ownership.csv, stages.csv),
 * comparison.csv, at-bats.jsonl, and the per-run <id>.json undo logs. The
 * <id>-report.md files are archived too (read back by /api/admin/battr-reports),
 * but are NOT restored on pull — the audit never reads old reports.
 *
 * Env: DATABASE_URL | POSTGRES_URL | POSTGRES_DATABASE_URL (same as the app).
 * Usage: node scripts/battr/state-sync.mjs <pull|push|check>
 */
import postgres from "postgres";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";

const ROOT = process.cwd();
const LOG_DIR = process.env.BATTR_LOG_DIR || join(ROOT, "battr-logs");

/** Files under LOG_DIR that must survive between runs, plus the night's report
 * for the admin archive. Matched on the path relative to LOG_DIR. */
function isPersistent(rel) {
  return (
    rel.startsWith("state/") ||
    rel === "comparison.csv" ||
    rel === "at-bats.jsonl" ||
    rel.endsWith(".json") ||
    rel.endsWith("-report.md")
  );
}

function persistentFiles() {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(LOG_DIR, full);
      if (isPersistent(rel)) out.push(rel);
    }
  };
  walk(LOG_DIR);
  return out;
}

function db() {
  const url =
    process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_DATABASE_URL;
  if (!url) {
    console.error("state-sync: no DATABASE_URL/POSTGRES_URL — cannot persist Battr state.");
    process.exit(1);
  }
  return postgres(url, { max: 1, prepare: false });
}

async function ensure(sql) {
  await sql`create table if not exists battr_state (
    path text primary key,
    content text not null,
    updated_at timestamptz not null default now()
  )`;
}

async function pull() {
  const sql = db();
  try {
    await ensure(sql);
    // Reports are output, not an audit input — skip them on restore.
    const rows = await sql`select path, content from battr_state where path not like '%-report.md'`;
    if (rows.length === 0) {
      console.log("state-sync pull: Neon holds no Battr state yet — using any checked-out seed files.");
      return;
    }
    let n = 0;
    for (const r of rows) {
      const dest = join(LOG_DIR, r.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, r.content);
      n++;
    }
    console.log(`state-sync pull: restored ${n} file(s) from Neon.`);
  } catch (err) {
    // Fail closed: do NOT let the audit run without its ownership/sweep state.
    console.error(`state-sync pull FAILED (${err.message}) — refusing to run the audit stateless.`);
    process.exit(1);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function push() {
  const files = persistentFiles();
  if (files.length === 0) {
    console.log("state-sync push: nothing under battr-logs/ to persist.");
    return;
  }
  const sql = db();
  try {
    await ensure(sql);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        let n = 0;
        for (const rel of files) {
          const content = readFileSync(join(LOG_DIR, rel), "utf8");
          await sql`insert into battr_state (path, content, updated_at)
            values (${rel}, ${content}, now())
            on conflict (path) do update set content = excluded.content, updated_at = now()`;
          n++;
        }
        console.log(`state-sync push: saved ${n} file(s) to Neon.`);
        return;
      } catch (err) {
        if (attempt === 3) throw err;
        console.error(`state-sync push attempt ${attempt} failed (${err.message}); retrying…`);
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
  } catch (err) {
    console.error(`state-sync push FAILED after retries (${err.message}).`);
    process.exit(1);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function check() {
  const files = persistentFiles();
  console.log(`state-sync check: ${files.length} persistent file(s) under ${LOG_DIR}`);
  for (const f of files) console.log(`  ${f}`);
}

const cmd = process.argv[2];
if (cmd === "pull") await pull();
else if (cmd === "push") await push();
else if (cmd === "check") check();
else {
  console.error("usage: node scripts/battr/state-sync.mjs <pull|push|check>");
  process.exit(2);
}
