import type { Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import { isIP } from 'node:net';
import { env } from '../config';

function unmap(address: string) {
  return address.replace(/^::ffff:(?=\d+\.)/i, '');
}

function isPrivate(address: string) {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) || address === '::1' || /^f[cd]/i.test(address);
}

/** One IPv6 customer usually holds a whole /64, so count that as one client. */
export function addressBucket(address: string) {
  const plain = unmap(address);
  if (isIP(plain) !== 6) return plain;
  const [head, tail] = plain.split('%')[0].toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * Uses the configured proxy header only when the direct peer is local, as it is
 * for cloudflared and Docker. X-Forwarded-For is never read: clients can set it.
 */
export function resolveClient(peer: string | undefined, header: string | undefined) {
  const direct = peer ? unmap(peer) : '';
  if (header && isPrivate(direct) && isIP(header.trim())) return addressBucket(header.trim());
  return direct ? addressBucket(direct) : 'unknown';
}

export function clientBucket(c: Context) {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    // No socket, as in in-process tests.
  }
  return resolveClient(peer, env.trustedClientIpHeader ? c.req.header(env.trustedClientIpHeader) : undefined);
}
