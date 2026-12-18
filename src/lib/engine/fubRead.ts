/**
 * Read-only Follow Up Boss client. The only method is getJson, and it always
 * uses GET. There is no write method to call.
 */
import { fubApiOrigin, fubExchange, type FubExchangeResult } from "./fubExchange";

export type FubReadClient = {
  getJson(path: string): Promise<FubExchangeResult>;
};

/** Resolve a path or Follow Up Boss URL. Any other host is refused. */
export function resolveReadUrl(base: string, path: string): URL {
  const root = fubApiOrigin(base);
  const url =
    path.startsWith("https://") || path.startsWith("http://") ? new URL(path) : new URL(path, `${root}/`);
  if (url.origin !== root) throw new Error("refused non-FUB URL");
  if (url.username || url.password) throw new Error("refused FUB URL with credentials");
  return url;
}

export function createFubReadClient(opts: {
  apiKey: string;
  base?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}): FubReadClient {
  const base = fubApiOrigin(opts.base);
  const getJson = async (path: string): Promise<FubExchangeResult> => {
    const url = resolveReadUrl(base, path);
    return fubExchange({
      method: "GET",
      url: url.toString(),
      apiKey: opts.apiKey,
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
      env: opts.env,
    });
  };
  return Object.freeze({ getJson });
}
