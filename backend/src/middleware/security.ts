import type { Context, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { env } from '../config';
import { ApiError } from '../utils/http';
import { logger } from '../utils/logger';

export const limitBody = bodyLimit({
  maxSize: 64 * 1024,
  onError: () => { throw new ApiError(413, 'BODY_TOO_LARGE', 'Body is larger than 64 KB'); },
});

/** Thumbnails, and formulas as images. */
const WIKIMEDIA = ['https://*.wikimedia.org', 'https://wikimedia.org'];

export const headers = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    imgSrc: ["'self'", ...WIKIMEDIA],
    connectSrc: ["'self'", ...WIKIMEDIA], // The page keeps copies of card photos for offline use.
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  },
  strictTransportSecurity: false, // The TLS edge owns this header.
  referrerPolicy: 'strict-origin-when-cross-origin',
});

/** SameSite=Lax still allows writes from sibling subdomains, so check the origin too. */
export async function blockCrossOriginWrites(c: Context, next: Next) {
  const site = c.req.header('sec-fetch-site');
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
  if (isWrite && (site === 'cross-site' || site === 'same-site') && c.req.header('origin') !== env.frontendOrigin) {
    throw new ApiError(403, 'CROSS_ORIGIN', 'Cross-origin writes are not allowed');
  }
  await next();
}

/** Logs the path only: query strings carry search text and cursors. */
export async function logRequests(c: Context, next: Next) {
  const start = performance.now();
  await next();
  logger.info(`${c.req.method} ${c.req.path} ${c.res.status} ${Math.round(performance.now() - start)}ms`);
}
