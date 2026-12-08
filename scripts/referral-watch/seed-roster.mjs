#!/usr/bin/env node
/**
 * Idempotent seed of former-teammate departure dates into team_members.
 *
 *   npm run referral-watch:seed-roster
 *
 * Safe to re-run. Keeps the earliest departure date and does not clear the
 * excluded flag (Molly Roland stays out of the matcher).
 */
import { ensureDepartureSeed } from "../../src/lib/team/roster.ts";

const result = await ensureDepartureSeed();
console.log(JSON.stringify(result, null, 2));
if (result.skipped) process.exit(1);
