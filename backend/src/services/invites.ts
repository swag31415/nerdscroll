import { db, nowIso, toIsoTimestamp } from '../utils/db';

const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ0123456789'; // 32 symbols, no I, L, O or U.

function hashCode(code: string) {
  return new Bun.CryptoHasher('sha256').update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
}

/** The code is returned once. Only its hash is stored (100 random bits). */
export function createInvite(createdBy: string, expiresInDays: number, note: string) {
  const symbols = [...crypto.getRandomValues(new Uint8Array(20))].map((byte) => ALPHABET[byte % 32]).join('');
  const code = symbols.match(/.{5}/g)!.join('-');
  const id = crypto.randomUUID();
  const expiresAt = toIsoTimestamp(new Date(Date.now() + expiresInDays * 86_400_000));
  db.query('insert into invites (id, code_hash, note, created_by, expires_at) values (?, ?, ?, ?, ?)')
    .run(id, hashCode(code), note, createdBy, expiresAt);
  return { id, code, note, expiresAt };
}

export function listInvites() {
  return db.query<{ id: string; note: string; createdAt: string; expiresAt: string; usedAt: string | null; status: string }, [string]>(`
    select id, note, created_at as createdAt, expires_at as expiresAt, used_at as usedAt,
      case when used_at is not null then 'used' when revoked_at is not null then 'revoked'
        when expires_at <= ? then 'expired' else 'active' end as status
    from invites order by created_at desc limit 200
  `).all(nowIso());
}

export function revokeInvite(id: string) {
  return db.query('update invites set revoked_at = ? where id = ? and used_at is null and revoked_at is null').run(nowIso(), id).changes > 0;
}

export function inviteIsValid(code: string) {
  return db.query(`
    select 1 from invites where code_hash = ? and used_at is null and revoked_at is null and expires_at > ?
  `).get(hashCode(code), nowIso()) !== null;
}

/** Call inside the registration transaction, after the user row exists. */
export function consumeInvite(code: string, userId: string) {
  const now = nowIso();
  return db.query(`
    update invites set used_at = ?, used_by = ?
    where code_hash = ? and used_at is null and revoked_at is null and expires_at > ?
  `).run(now, userId, hashCode(code), now).changes > 0;
}
