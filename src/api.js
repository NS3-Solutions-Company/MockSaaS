// What every service is made of. See docs/custom-services.md for writing your own.

/**
 * @typedef {{ method: string, path: string[], query: URLSearchParams, body: any, headers: import('node:http').IncomingHttpHeaders }} Request
 * @typedef {{ status?: number, body?: any, headers?: Record<string, string>, events?: { event?: string, data: any }[] }} Reply `events` is sent as a server-sent event stream
 * @typedef {{ state: any, id: (prefix: string) => string, emit: (event: any) => void }} Context
 * @typedef {{ operation: string, run: () => Reply }} Match
 * @typedef {{ claims: (path: string[], headers: import('node:http').IncomingHttpHeaders) => boolean, seed: (given: any, ctx: Context) => any,
 *   route: (request: Request, ctx: Context) => Match | null, failure: (error: ApiError) => Reply, unauthenticated: () => ApiError }} Service
 */

/** Thrown by a service to answer with that service's own error format. */
export class ApiError extends Error {
  constructor(/** @type {number} */ status, /** @type {string} */ message, /** @type {any} */ extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const missing = (/** @type {string} */ what) => new ApiError(400, `mocksaas does not support ${what}`, { code: 'mocksaas_not_implemented' });

/** Cuts a list into pages with an opaque cursor. */
export function page(/** @type {any[]} */ all, /** @type {any} */ size, /** @type {any} */ cursor, max = 100) {
  const limit = Math.min(Math.max(1, Number(size) || max), max);
  const start = cursor ? Number(Buffer.from(String(cursor), 'base64url').toString()) : 0;
  if (!Number.isInteger(start) || start < 0) throw new ApiError(400, 'The page cursor is not valid.');
  const next = start + limit;
  return { rows: all.slice(start, next), next: next < all.length ? Buffer.from(String(next)).toString('base64url') : undefined };
}

const GOOGLE_STATUS = /** @type {Record<number, string>} */ ({ 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 409: 'ALREADY_EXISTS', 410: 'FAILED_PRECONDITION', 429: 'RESOURCE_EXHAUSTED' });
const GOOGLE_REASON = /** @type {Record<number, string>} */ ({ 400: 'invalidArgument', 401: 'required', 404: 'notFound', 409: 'duplicate', 410: 'deleted', 429: 'rateLimitExceeded' });
/** Shared by Gmail, Sheets and Calendar. */
export const google = {
  unauthenticated: () => new ApiError(401, 'Request is missing required authentication credential.'),
  failure: (/** @type {ApiError} */ e) => ({
    status: e.status,
    body: { error: { code: e.status, message: e.message, status: GOOGLE_STATUS[e.status] ?? 'INTERNAL', errors: [{ message: e.message, domain: 'global', reason: e.extra.code ?? GOOGLE_REASON[e.status] ?? 'backendError' }] } },
  }),
};
