import { db } from '../utils/db';
import { ApiError } from '../utils/http';

/** Keys are hashed so the table holds no addresses or emails. */
function hashKey(key: string) {
  return new Bun.CryptoHasher('sha256').update(key).digest('hex');
}

export interface Limit {
  key: string;
  max: number;
  windowSeconds: number;
}

/** Counts one attempt in a fixed window. Returns seconds to wait, or 0 if allowed. */
export function consume({ key, max, windowSeconds }: Limit) {
  const now = Date.now();
  const row = db.query<{ count: number; window_ends_at: number }, [string, number, number, number]>(`
    insert into rate_limits (key, window_ends_at, count) values (?, ?, 1)
    on conflict (key) do update set
      count = case when window_ends_at <= ? then 1 else count + 1 end,
      window_ends_at = case when window_ends_at <= ? then excluded.window_ends_at else window_ends_at end
    returning count, window_ends_at
  `).get(hashKey(key), now + windowSeconds * 1000, now, now)!;
  return row.count > max ? Math.max(1, Math.ceil((row.window_ends_at - now) / 1000)) : 0;
}

export function refund({ key }: Limit) {
  db.query('update rate_limits set count = max(0, count - 1) where key = ?').run(hashKey(key));
}

/** Stops at the first exhausted limit, so later limits are not charged for a blocked try. */
export function enforce(...limits: Limit[]) {
  for (const limit of limits) {
    const wait = consume(limit);
    if (wait > 0) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Try again later.', wait);
  }
}
