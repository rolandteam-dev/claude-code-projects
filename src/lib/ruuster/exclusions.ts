/**
 * Parse and import AgentLoft / Ylopo exclusion emails.
 * Callers print aggregate counts only — never the addresses.
 */
import { parseExclusionText } from "@/lib/engine/suppression";
import type { RuusterStore } from "./store";

export type ExclusionImportParse = {
  emails: string[];
  parsed: number;
  skipped: number;
  lines: number;
};

export function parseExclusionImport(text: string): ExclusionImportParse {
  const emails = [...parseExclusionText(text)];
  let lines = 0;
  let skipped = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    lines += 1;
    const kept = parseExclusionText(rawLine);
    if (kept.size === 0) skipped += 1;
  }
  return { emails, parsed: emails.length, skipped, lines };
}

export async function importExclusionEmails(
  emails: readonly string[],
  opts: { store: Pick<RuusterStore, "upsertExclusions">; source?: string },
): Promise<{ inserted: number; alreadyPresent: number; total: number }> {
  return opts.store.upsertExclusions(emails, opts.source ?? "import");
}
