import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type Stats } from '../api';
import { redeal } from '../feed';
import { complain, decks, loadDecks, say, startOfToday } from '../state';
import { Bar, Dialog, ErrorCard, Icon, Loading, Title, useAction } from '../ui';
import { rateText } from '../words';

export function Tuning() {
  const data = decks.value;
  const [error, setError] = useState<unknown>(null);
  const [rate, setRate] = useState(data?.wildRate ?? 0.2);
  const [week, setWeek] = useState<Stats | null>(null);
  const [resetting, setResetting] = useState(false);
  const reset = useAction();
  const saveTimer = useRef(0);
  const touched = useRef(false);

  const load = () => {
    setError(null);
    // A slow answer must not move a slider the reader has already moved.
    loadDecks().then(({ wildRate }) => { if (!touched.current) setRate(wildRate); }, setError);
  };
  useEffect(() => {
    load();
    const since = startOfToday();
    since.setDate(since.getDate() - 6);
    api.stats(since.toISOString()).then(setWeek, () => {});
  }, []);

  const slide = (value: number) => {
    touched.current = true;
    setRate(value);
    clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      try {
        await api.setWildRate(value);
        await loadDecks();
        void redeal();
      } catch (problem) {
        complain(problem);
        touched.current = false;
        load();
      }
    }, 400);
  };

  const mix = [...(data?.decks ?? [])].filter(({ sharePercent }) => sharePercent > 0).sort((a, b) => b.sharePercent - a.sharePercent)
    .map(({ id, label, sharePercent }) => ({ id, label, share: sharePercent }));
  if (data && data.wildRate > 0) mix.push({ id: 'wild', label: 'Wild cards', share: data.wildRate * 100 });
  const most = Math.max(1, ...mix.map(({ share }) => share));

  return (
    <div class="screen">
      <Title end={<a class="icon-button" href="#/account" aria-label="Account"><Icon name="account" /></a>}>Tuning</Title>
      {error !== null && <ErrorCard error={error} onRetry={load} />}
      <section class="panel pad">
        <div class="line"><label for="wild" class="strong">Wild cards</label><span class="mono rate" aria-hidden="true">{rateText(rate).toUpperCase()}</span></div>
        <p class="note">Cards from hand-picked starter decks you don't follow.</p>
        <input id="wild" type="range" min="0" max="100" step="5" value={Math.round(rate * 100)} aria-valuetext={rate <= 0 ? 'none' : rate >= 1 ? 'every card' : `${rateText(rate)} cards`}
          disabled={!data} style={{ '--at': `${rate * 100}%` }} onInput={(event) => slide(Number(event.currentTarget.value) / 100)} />
        <div class="line ends"><span>Only my decks</span><span>Mostly wild</span></div>
      </section>
      <section class="panel pad">
        <div class="line"><h2>Your mix</h2><a href="#/decks" class="text-link" aria-label="Edit your decks">Edit</a></div>
        {!data && !error && <Loading />}
        {mix.map(({ id, label, share }) => (
          <div key={id} class="share"><div class="line"><span>{label}</span><span class="mono">{Math.round(share)}%</span></div><Bar value={(share / most) * 100} /></div>
        ))}
        {data && data.decks.length === 0 && <p class="note">No decks yet, so cards come from the whole library.</p>}
      </section>
      <section class="panel pad">
        <h2>What teaches your feed</h2>
        <dl class="teaches">
          <dt>Save</dt><dd>Strongest signal; fills your binder</dd>
          <dt>Read</dt><dd>30 seconds or more in the reader</dd>
          <dt>Not for me</dt><dd>A little less of anything similar</dd>
          <dt>Scroll past</dt><dd>Counts for nothing</dd>
        </dl>
      </section>
      <div class="line week"><span class="mono">{week ? `THIS WEEK · SEEN ${week.seen} · SAVED ${week.saved}` : ''}</span><a href="#/history" class="text-link">History</a></div>
      <button class="text-button danger" onClick={() => { reset.setError(''); setResetting(true); }}>Reset what the feed has learned…</button>
      {resetting && (
        <Dialog title="Reset what the feed has learned?" note="Interests from your saves and reads start again from zero, and so do cards you passed on. Your decks, binder and history stay." onClose={() => setResetting(false)}>
          {reset.error && <p class="error-text" role="alert">{reset.error}</p>}
          <button class="button danger" disabled={reset.busy} onClick={() => void reset.run(async () => {
            await api.resetLearning();
            setResetting(false);
            say('The feed has a clean slate');
            await loadDecks();
            void redeal();
          })}>Reset learning</button>
          <button class="button" onClick={() => setResetting(false)}>Keep it</button>
        </Dialog>
      )}
    </div>
  );
}
