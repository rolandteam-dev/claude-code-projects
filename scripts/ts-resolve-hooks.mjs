/**
 * Lets Node load this repo's TypeScript in a script. The source imports its own
 * files without an extension ("./store") and through the "@/" alias ("@/lib/site");
 * Node resolves neither. This maps both onto the .ts file that exists.
 * Test-only; the app itself is built by Next.
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, dirname } from "node:path";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const hasExt = /\.[cm]?[jt]sx?$|\.json$/;

export async function resolve(specifier, context, next) {
  let base = null;
  if (specifier.startsWith("@/")) {
    base = pathToFileURL(join(SRC, specifier.slice(2))).href;
  } else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
    base = new URL(specifier, context.parentURL).href;
  }
  if (base && !hasExt.test(specifier)) {
    for (const ext of [".ts", "/index.ts"]) {
      if (existsSync(fileURLToPath(base + ext))) return next(base + ext, context);
    }
  }
  return next(specifier, context);
}
