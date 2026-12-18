/**
 * Node resolve hook for the homeowner self-test. Two jobs:
 *  - let src/ files import each other without the ".ts" extension, and
 *  - map the "@/..." path alias to src/..., the way Next.js and tsconfig do
 *    (brand.ts imports "@/lib/site", so the plain resolver is not enough).
 * Registered by scripts/homeowners/register.mjs.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const SRC = pathToFileURL(path.join(process.cwd(), "src") + path.sep).href;

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@/")) {
    const target = SRC + specifier.slice(2);
    try {
      return await next(target, context);
    } catch {
      return next(`${target}.ts`, context);
    }
  }
  try {
    return await next(specifier, context);
  } catch (e) {
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (e?.code === "ERR_MODULE_NOT_FOUND" && relative && !/\.[cm]?[jt]s$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    throw e;
  }
}
