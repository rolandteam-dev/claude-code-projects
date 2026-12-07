/**
 * Node resolve hook for the self-tests: lets src/ files import each other
 * without the ".ts" extension, and resolves the "@/…" path alias (tsconfig
 * `paths`) to the real src/ tree — both the way Next.js resolves them.
 * Registered by scripts/distress/register.mjs.
 */

// The hook lives in scripts/distress/, so src/ is two levels up.
const SRC_ROOT = new URL("../../src/", import.meta.url);

export async function resolve(specifier, context, next) {
  // "@/lib/x" → absolute src/lib/x (then the ".ts"-append fallback below applies).
  if (specifier.startsWith("@/")) {
    return resolve(new URL(specifier.slice(2), SRC_ROOT).href, context, next);
  }
  try {
    return await next(specifier, context);
  } catch (e) {
    const resolvable =
      specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("file:");
    if (e?.code === "ERR_MODULE_NOT_FOUND" && resolvable && !/\.[cm]?[jt]s$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    throw e;
  }
}
