/** Typed Repliers failures so pages and API routes can map status codes. */

export class RepliersHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfter: string | null;
  readonly path: string;

  constructor(opts: { status: number; body: string; retryAfter?: string | null; path: string }) {
    super(`Repliers request failed: ${opts.status} ${opts.path}`);
    this.name = "RepliersHttpError";
    this.status = opts.status;
    this.body = opts.body;
    this.retryAfter = opts.retryAfter ?? null;
    this.path = opts.path;
  }
}

export function isRepliersHttpError(err: unknown): err is RepliersHttpError {
  return err instanceof RepliersHttpError;
}

export function isRepliersThrottle(err: unknown): boolean {
  return isRepliersHttpError(err) && err.status === 429;
}

export function isRepliersBlocked(err: unknown): boolean {
  return isRepliersHttpError(err) && err.status === 403;
}

export function isRepliersNotFound(err: unknown): boolean {
  return isRepliersHttpError(err) && err.status === 404;
}

export function isPageNumError(status: number, body: string): boolean {
  return status === 400 && /pagenum/i.test(body);
}

export function isFieldsError(status: number, body: string): boolean {
  return status === 400 && /\bfields\b/i.test(body) && !/pagenum/i.test(body);
}

export function retryAfterSeconds(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed || null;
}
