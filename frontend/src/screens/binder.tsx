import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type SavedItem } from '../api';
import { LeadPhoto } from '../card';
import { pagedList } from '../paged';
import { link } from '../router';
import { binderView, complain, decks, loadDecks, onReset, savedNow, say } from '../state';
import { ErrorCard, Icon, Loading, Mascot, Sentinel, Title } from '../ui';
import { deckOf, foilOf, plural, qualityOf } from '../words';

const SORTS = [['newest', 'Newest'], ['quality', 'Best rated'], ['deck', 'By deck']] as const;
const none = { q: '', deck: '', sort: 'newest' };
const query = signal(none);
const saved = pagedList<SavedItem>((cursor) => api.saved({ ...query.value, cursor }));
onReset(() => { query.value = none; });

const place = (item: SavedItem) => item.decks[0]?.label ?? deckOf(item);

function Tile({ item, picked, onPick }: { item: SavedItem; picked: boolean | null; onPick: () => void }) {
  const grid = binderView.value === 'grid';
  const inside = grid ? (
    <span class="tile-stock">
      <span class="tile-name">{item.title}</span>
      <LeadPhoto image={item.image} title={item.title} deck={place(item)} small />
      <span class="tile-deck">{place(item)}</span>
      {qualityOf(item.grade) && <span class="visually-hidden">{qualityOf(item.grade)}</span>}
    </span>
  ) : (
    <span class="row-text"><b>{item.title}</b><small>{[place(item), qualityOf(item.grade)].filter(Boolean).join(' · ')}</small></span>
  );
  const look = grid ? `tile ${foilOf(item.grade)}` : 'row';
  if (picked === null) return <a class={look} href={link.read(item.id)}>{inside}</a>;
  return <button class={`${look} pickable`} aria-pressed={picked} onClick={onPick}>{inside}<span class="pick-mark"><Icon name="check" size={16} weight={3} /></span></button>;
}

export function Binder() {
  const { items, hasMore, loading, error, total } = saved.state.value;
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [search, setSearch] = useState(query.value.q);
  const first = useRef(true);
  const shown = items.filter(({ id }) => savedNow.value[id] !== false);
  const filtered = query.value.q !== '' || query.value.deck !== '';
  const count = total === undefined ? null : Math.max(0, total - (items.length - shown.length));

  useEffect(() => {
    void saved.reload();
    loadDecks().catch(() => {});
  }, []);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const timer = setTimeout(() => { query.value = { ...query.value, q: search.trim() }; void saved.reload(); }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const change = (next: Partial<typeof none>) => {
    query.value = { ...query.value, ...next };
    void saved.reload();
  };

  const unsave = async () => {
    const ids = [...picked!];
    setPicked(null);
    const mark = (on: boolean) => { savedNow.value = { ...savedNow.value, ...Object.fromEntries(ids.map((id) => [id, on])) }; };
    mark(false);
    try {
      for (let at = 0; at < ids.length; at += 200) await api.unsaveMany(ids.slice(at, at + 200));
      say(`Took ${plural(ids.length, 'card')} out of your binder`, async () => {
        for (const id of ids) await api.save(id, true);
        mark(true);
        await saved.reload();
      });
    } catch (problem) {
      mark(true);
      complain(problem);
    }
  };

  const empty = !loading && !error && shown.length === 0 && !hasMore;
  if (empty && !filtered && search === '') {
    return (
      <div class="screen">
        <h1 class="visually-hidden" tabIndex={-1}>Your binder</h1>
        <section class="empty">
          <div>
            <div class="sleeve"><Mascot height={165} /></div>
            <h2>Your binder is empty</h2>
            <p>Tap Save on any card and it slides into a sleeve here. Saving is also the clearest way to teach your feed.</p>
            <a class="button main" href="#/">Back to the feed</a>
          </div>
        </section>
      </div>
    );
  }
  return (
    <div class="screen wide">
      <Title end={count !== null && <span class="mono count">{count.toLocaleString('en')} {filtered ? 'found' : 'saved'}</span>}>Your binder</Title>
      <div class="binder-tools">
        <div class="search-box">
          <Icon name="search" size={17} />
          <input type="search" placeholder="Search your binder" aria-label="Search your binder" maxLength={100} value={search} onInput={(event) => setSearch(event.currentTarget.value)} />
        </div>
        <div class="filters">
          <span class="select">
            <select aria-label="Deck" value={query.value.deck} onChange={(event) => change({ deck: event.currentTarget.value })}>
              <option value="">All decks</option>
              {decks.value?.decks.map((deck) => <option key={deck.id} value={deck.id}>{deck.label}</option>)}
            </select><Icon name="down" size={16} />
          </span>
          <span class="select">
            <select aria-label="Sort" value={query.value.sort} onChange={(event) => change({ sort: event.currentTarget.value })}>
              {SORTS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select><Icon name="down" size={16} />
          </span>
          <button class="icon-button edge" aria-label={binderView.value === 'grid' ? 'List view' : 'Grid view'}
            onClick={() => { binderView.value = binderView.value === 'grid' ? 'list' : 'grid'; }}><Icon name={binderView.value === 'grid' ? 'list' : 'grid'} size={18} /></button>
          <button class="text-button" onClick={() => setPicked(picked ? null : new Set())}>{picked ? 'Cancel' : 'Select'}</button>
        </div>
      </div>
      {error !== null && <ErrorCard error={error} onRetry={() => void saved.reload()} />}
      <ul class={binderView.value === 'grid' ? 'tiles' : 'rows'} aria-label="Saved cards">
        {shown.map((item) => (
          <li key={item.id}>
            <Tile item={item} picked={picked && picked.has(item.id)} onPick={() => {
              const next = new Set(picked);
              if (!next.delete(item.id)) next.add(item.id);
              setPicked(next);
            }} />
          </li>
        ))}
      </ul>
      {empty && <div class="panel notice"><h2>Nothing here matches</h2><p>Try another word{query.value.deck ? ', or all decks' : ''}.</p></div>}
      {loading && <Loading />}
      {hasMore && !error && !loading && <Sentinel onNear={() => void saved.more()} />}
      {shown.length > 0 && <p class="fine">Photos: Wikimedia Commons, tinted. Open a card for its credit and licence.</p>}
      {picked && (
        <div class="pick-bar">
          <span>{plural(picked.size, 'card')} selected</span>
          <button class="button main" disabled={picked.size === 0} onClick={() => void unsave()}>Unsave</button>
        </div>
      )}
    </div>
  );
}
