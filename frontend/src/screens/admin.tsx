import { useEffect, useState } from 'preact/hooks';
import { api, type AdminStatus, type Member } from '../api';
import { back } from '../router';
import { complain, me, say } from '../state';
import { Dialog, ErrorCard, Icon, Loading, useAction, Wordmark } from '../ui';
import { daysAgo, plural, shortDate, skipText, skipTotal, when } from '../words';

const STATUS: Record<string, [name: string, look: string]> = {
  queued: ['Waiting', 'idle'], filling: ['Restocking', 'busy'], retrying: ['Trying again', 'bad'], ready: ['Ready', 'good'], empty: ['Empty', 'idle'], failed: ['Failed', 'bad'],
};
const ORDER = ['failed', 'retrying', 'filling', 'queued', 'empty', 'ready'];

function LinkDialog({ member, onClose }: { member: Member; onClose: () => void }) {
  const [url, setUrl] = useState('');
  const [copied, setCopied] = useState('Copy link');
  const { busy, error, run } = useAction();
  return (
    <Dialog title="Make a reset link?" onClose={onClose}
      note={<>For {member.email}. Whoever opens it can set a new password and get into that account, so send it to them privately. It works once, within 24 hours, and replaces any earlier link.</>}>
      {error && <p class="error-text" role="alert">{error}</p>}
      {url ? (
        <>
          <input class="copy-field mono" readOnly aria-label="Reset link" value={url} onFocus={(event) => event.currentTarget.select()} />
          <button class="button main" onClick={() => { navigator.clipboard.writeText(url).then(() => setCopied('Copied'), () => setCopied('Select it and copy by hand')); }}><Icon name="copy" size={16} />{copied}</button>
          <button class="button" onClick={onClose}>Done</button>
        </>
      ) : (
        <>
          <button class="button main" disabled={busy} onClick={() => void run(async () => { setUrl(location.origin + (await api.resetLink(member.id)).resetLink.path); })}>Make a link</button>
          <button class="button" onClick={onClose}>Cancel</button>
        </>
      )}
    </Dialog>
  );
}

export function Admin() {
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [linkFor, setLinkFor] = useState<Member | null>(null);
  const retry = useAction();
  const load = () => Promise.all([api.adminStatus(), api.members()]).then(([now, people]) => {
    setStatus(now);
    setMembers(people.members);
    setError(null);
  }, setError);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 10_000);
    return () => clearInterval(timer);
  }, []);

  const retryFailed = () => retry.run(async () => {
    const failed = (await api.jobs()).jobs.filter((job) => job.status === 'failed');
    for (const job of failed) await api.retryJob(job.id).catch(complain);
    say(failed.length > 0 ? `Trying ${plural(failed.length, 'job')} again` : 'Nothing has failed');
    await load();
  });

  const { starterDecks = [], memberDecks, jobs } = status?.restock ?? {};
  const rows = [...starterDecks].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const restocking = [...starterDecks.map((deck) => deck.status), ...Object.entries(memberDecks?.statuses ?? {}).flatMap(([name, n]) => Array(n ?? 0).fill(name))]
    .filter((name) => ['queued', 'filling', 'retrying'].includes(name)).length;
  const skipped = starterDecks.reduce((total, deck) => total + skipTotal(deck.skipped), 0) + skipTotal(memberDecks?.skipped ?? {});
  const backup = status?.backups;
  const wikimedia = status?.wikimedia;
  return (
    <main class="admin">
      <header>
        <button class="icon-button bare" aria-label="Back" onClick={() => back('account')}><Icon name="back" size={22} /></button>
        <Wordmark size={36} />
        <h1 class="pill mono" tabIndex={-1}>Library admin</h1>
      </header>
      {error !== null && <ErrorCard error={error} onRetry={() => void load()} />}
      {!status && !error && <Loading>Checking the shelves…</Loading>}
      {status && wikimedia && backup && memberDecks && jobs && (
        <>
          <ul class="figures">
            <li><b class="mono">{status.articles?.toLocaleString('en') ?? '–'}</b>articles on the shelves</li>
            <li><b class="mono">{restocking}</b>{restocking === 1 ? 'deck' : 'decks'} restocking</li>
            <li><b class="mono">{skipped.toLocaleString('en')}</b>articles skipped, all time</li>
            <li><b class={`mono ${!backup.enabled || (backup.lastBackupAt && daysAgo(backup.lastBackupAt) > 1) ? 'bad' : ''}`}>{!backup.enabled ? 'Off' : backup.lastBackupAt
              ? new Date(backup.lastBackupAt).toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' }) : 'None yet'}</b>
              {!backup.enabled ? 'backups are not set up' : `last backup${backup.lastBackupAt ? `, ${when(backup.lastBackupAt)}` : ''}`}</li>
          </ul>
          <div class="admin-columns">
            <section class="panel pad">
              <h2>Restocking</h2>
              <div class="table-scroll" tabIndex={0} role="region" aria-label="Restocking table">
                <table>
                  <thead><tr><th scope="col">Deck</th><th scope="col">Status</th><th scope="col" class="number">Articles</th><th scope="col">Skipped, and why</th></tr></thead>
                  <tbody>
                    {memberDecks.decks > 0 && (
                      <tr><th scope="row">Members' own decks ({memberDecks.decks})</th>
                        <td>{Object.entries(memberDecks.statuses).map(([name, n]) => `${n} ${STATUS[name]?.[0].toLowerCase() ?? name}`).join(', ')}</td>
                        <td class="mono number">{memberDecks.done === memberDecks.total ? memberDecks.done : `${memberDecks.done} / ${memberDecks.total}`}</td><td>{skipText(memberDecks.skipped)}</td></tr>
                    )}
                    {rows.map((deck) => (
                      <tr key={deck.key}><th scope="row">{deck.label}</th><td class={`status ${STATUS[deck.status]?.[1]}`}>{STATUS[deck.status]?.[0] ?? deck.status}</td>
                        <td class="mono number">{deck.done >= deck.total ? deck.done : `${deck.done} / ${deck.total}`}</td><td>{skipText(deck.skipped)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div class="table-foot">
                <button class="button" disabled={retry.busy || jobs.failed === 0} onClick={() => void retryFailed()}>{jobs.failed > 0 ? `Retry ${plural(jobs.failed, 'failed job')}` : 'Nothing to retry'}</button>
                <span>{wikimedia.paused ? `Wikipedia asked us to slow down${wikimedia.pausedUntil ? ` until ${new Date(wikimedia.pausedUntil).toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' })}` : ''}`
                  : `Wikipedia rate limit: fine, ${wikimedia.requestsLastMinute} of ${wikimedia.requestsPerMinute} requests in the last minute`}{wikimedia.contactConfigured ? '' : '. No contact is set, so Wikipedia allows far fewer.'}</span>
                {retry.error && <span class="error-text" role="alert">{retry.error}</span>}
              </div>
            </section>
            <section class="panel pad">
              <h2>Members</h2>
              <p class="note">{plural(status.memberCount, 'member')}. You can't see what anyone reads. Make a reset link when someone forgets their password.</p>
              <ul class="members">
                {members.map((member) => (
                  <li key={member.id}><div><b>{member.email}</b><small>{member.role === 'admin' ? 'Admin' : 'Member'} since {shortDate(member.createdAt)}{member.id === me.value?.id ? ' · you' : ''}</small></div>
                    <button class="button" aria-label={`Reset link for ${member.email}`} onClick={() => setLinkFor(member)}>Reset link</button></li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
      {linkFor && <LinkDialog member={linkFor} onClose={() => setLinkFor(null)} />}
    </main>
  );
}
