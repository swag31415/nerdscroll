import { signal } from '@preact/signals';
import type { Page } from './api';
import { onReset } from './state';

type State<T> = { items: T[]; cursor: string | null; hasMore: boolean; loading: boolean; error: unknown; total?: number };

/** A list that grows as the reader scrolls. It outlives its screen, so going back finds it as it was. */
export function pagedList<T extends { id: string }>(load: (cursor?: string) => Promise<Page<T>>) {
  const fresh: State<T> = { items: [], cursor: null, hasMore: true, loading: false, error: null };
  const state = signal(fresh);
  let generation = 0;

  async function more() {
    if (state.value.loading || !state.value.hasMore) return;
    const mine = generation;
    state.value = { ...state.value, loading: true, error: null };
    try {
      const page = await load(state.value.cursor ?? undefined);
      if (mine !== generation) return;
      const have = new Set(state.value.items.map(({ id }) => id));
      state.value = {
        items: [...state.value.items, ...page.items.filter(({ id }) => !have.has(id))],
        cursor: page.nextCursor, hasMore: page.hasMore, loading: false, error: null, total: page.total ?? state.value.total,
      };
    } catch (error) {
      if (mine === generation) state.value = { ...state.value, loading: false, error };
    }
  }
  /** Keeps the old items on screen until the new ones arrive. */
  async function reload() {
    generation += 1;
    const mine = generation;
    state.value = { ...state.value, loading: true, error: null };
    try {
      const page = await load();
      if (mine === generation) state.value = { items: page.items, cursor: page.nextCursor, hasMore: page.hasMore, loading: false, error: null, total: page.total };
    } catch (error) {
      if (mine === generation) state.value = { ...fresh, items: state.value.items, loading: false, error };
    }
  }
  onReset(() => { generation += 1; state.value = fresh; });
  return { state, more, reload };
}
