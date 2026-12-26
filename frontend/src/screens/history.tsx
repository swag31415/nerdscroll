import { useEffect } from 'preact/hooks';
import { api, type HistoryItem } from '../api';
import { pagedList } from '../paged';
import { link } from '../router';
import { isSaved } from '../state';
import { ErrorCard, Loading, Mascot, Sentinel, Title } from '../ui';
import { dayHeading, deckOf, duration, fromDeck, REASONS } from '../words';

const seen = pagedList<HistoryItem>((cursor) => api.history(cursor));

function what(item: HistoryItem) {
  if (item.state.dismissed) {
    const why = REASONS.find(({ reason }) => reason === item.dismissReason)?.history;
    return `Not for me${why ? `: ${why}` : ''}`;
  }
  const parts = [fromDeck(item.kind, item.deck?.label ?? deckOf(item))];
  if (item.state.readMs >= 1000) parts.push(`read ${duration(item.state.readMs)}`);
  if (isSaved(item)) parts.push('saved');
  if (item.state.liked) parts.push('liked'); // From before the binder existed.
  if (item.state.opened && item.state.readMs < 1000) parts.push('opened on Wikipedia');
  if (parts.length === 1 && item.kind !== 'wild') parts.push('scrolled past');
  return parts.join(' · ');
}

export function History() {
  const { items, hasMore, loading, error } = seen.state.value;
  useEffect(() => { void seen.reload(); }, []);
  const days = Map.groupBy(items, ({ viewedAt }) => dayHeading(viewedAt));
  return (
    <div class="screen">
      <Title backTo="">History</Title>
      {error !== null && <ErrorCard error={error} onRetry={() => void seen.reload()} />}
      {[...days].map(([day, list]) => (
        <section key={day} class="day">
          <h2 class="eyebrow mono">{day}</h2>
          <ul class="history">
            {list.map((item) => <li key={item.id}><a href={link.read(item.id)}><b>{item.title}</b><small>{what(item)}</small></a></li>)}
          </ul>
        </section>
      ))}
      {items.length === 0 && !loading && !error && (
        <section class="empty"><div><Mascot height={150} /><h2>Nothing here yet</h2><p>Cards land here once they've been on screen for a second.</p><a class="button main" href="#/">Go to the feed</a></div></section>
      )}
      {loading && <Loading />}
      {hasMore && !error && !loading && <Sentinel onNear={() => void seen.more()} />}
      {items.length > 0 && <p class="fine">Every card you've been shown, so a refresh never loses one. Articles you've read aren't shown again unless you ask.</p>}
    </div>
  );
}
