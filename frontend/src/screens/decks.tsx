import { useEffect, useState } from 'preact/hooks';
import { api, type Deck, type Decks as DecksData, type LearnedTopic } from '../api';
import { redeal } from '../feed';
import { complain, decks, loadDecks, message, say } from '../state';
import { ErrorCard, Icon, type IconName, Loading, rememberStarters, Title, TopicSearch } from '../ui';
import { plural, shortDate } from '../words';

export function describe(deck: Deck) {
  const saved = deck.savedCount > 0 ? ` · ${deck.savedCount.toLocaleString('en')} saved` : '';
  if (deck.mutedUntil) return `Muted until ${shortDate(deck.mutedUntil)}${saved}`;
  if (deck.status === 'queued') return `Next to be stocked${saved}`;
  if (deck.status === 'retrying') return `Wikipedia isn't answering; trying again soon${saved}`;
  if (deck.status === 'empty') return 'Wikipedia has nothing to show for this one';
  if (deck.status === 'failed') return `Couldn't be stocked; trying again within the hour${saved}`;
  if (deck.status === 'filling' && deck.articleCount < deck.targetCount) return `Restocking: ${deck.articleCount} of ${plural(deck.targetCount, 'card')}`;
  if (deck.unreadCount === 0) return `You've seen every card${saved}`;
  return `${Math.round(deck.sharePercent)}% of your feed${saved}`;
}

function Row({ name, note, children }: { name: string; note: string; children: preact.ComponentChildren }) {
  return <li><div><b>{name}</b><small>{note}</small></div>{children}</li>;
}
const Tool = ({ label, icon, onClick }: { label: string; icon: IconName; onClick: () => void }) => (
  <button class="icon-button edge" aria-label={label} onClick={onClick}><Icon name={icon} size={18} /></button>
);

export function Decks() {
  const [learned, setLearned] = useState<LearnedTopic[]>([]);
  const [error, setError] = useState('');
  const data = decks.value;
  const refresh = async () => {
    try {
      const [, topics] = await Promise.all([loadDecks(), api.learned()]);
      setLearned(topics.topics);
      setError('');
    } catch (problem) {
      setError(message(problem));
    }
  };
  useEffect(() => {
    void refresh();
    api.starterTopics().then(({ topics }) => rememberStarters(topics), () => {});
  }, []);
  // Counts move while a deck is being stocked.
  const filling = data?.decks.some(({ status }) => status === 'queued' || status === 'filling') ?? false;
  useEffect(() => {
    if (!filling) return;
    const timer = setInterval(() => { loadDecks().catch(() => {}); }, 4000);
    return () => clearInterval(timer);
  }, [filling]);

  const change = async (action: () => Promise<DecksData>, text: string, undo?: () => Promise<unknown>) => {
    try {
      decks.value = await action();
      say(text, undo && (async () => { await undo(); await refresh(); await redeal(); }));
      api.learned().then(({ topics }) => setLearned(topics), () => {});
      void redeal();
    } catch (problem) {
      complain(problem);
    }
  };
  const add = (topic: { key: string; label: string }) => change(
    () => api.addDeck({ key: topic.key }), `Added ${topic.label}`,
    async () => { const deck = decks.value?.decks.find(({ key }) => key === topic.key); if (deck) await api.removeDeck(deck.id); },
  );
  const remove = (deck: Deck) => change(
    () => api.removeDeck(deck.id), `Removed ${deck.label}`,
    () => api.addDeck({ key: deck.key, label: deck.label, weight: deck.weight }),
  );
  const unmute = (id: string, label: string) => change(() => api.unmute(id), `Unmuted ${label}`);
  const niche = data?.nicheFloor;

  return (
    <div class="screen">
      <Title>Your decks</Title>
      <TopicSearch label="Add a deck" placeholder="Add a deck: any topic" followed={new Set(data?.decks.map(({ key }) => key))} onPick={(topic) => void add(topic)} />
      {error && <ErrorCard error={error} onRetry={() => void refresh()}>{error}</ErrorCard>}
      {!data && !error && <Loading />}
      {data && (data.decks.length === 0
        ? <div class="panel notice"><h2>No decks yet</h2><p>Search for any topic above, or <a href="#/start">pick from the starter decks</a>.</p></div>
        : <ul class="panel lines" aria-label="Your decks">
            {data.decks.map((deck) => (
              <Row key={deck.id} name={deck.label} note={describe(deck)}><Tool label={`Remove ${deck.label}`} icon="minus" onClick={() => void remove(deck)} /></Row>
            ))}
          </ul>)}
      {learned.length > 0 && (
        <>
          <h2 class="eyebrow mono">Learned from your reading</h2>
          <ul class="panel lines">
            {learned.map((topic) => (
              <Row key={topic.key} name={topic.label} note={`From ${plural(topic.articleCount, 'card')} you saved or read`}>
                <Tool label={`Make a deck of ${topic.label}`} icon="plus" onClick={() => void add(topic)} />
                <Tool label={`Mute ${topic.label}`} icon="mute" onClick={() => void change(() => api.muteTopic(topic.key), `Muted ${topic.label} for a week`, async () => {
                  const mute = decks.value?.mutes.find(({ label }) => label === topic.label);
                  if (mute) await api.unmute(mute.id);
                })} />
              </Row>
            ))}
          </ul>
        </>
      )}
      {data && (data.mutes.length > 0 || niche) && (
        <>
          <h2 class="eyebrow mono">Muted</h2>
          <ul class="panel lines">
            {data.mutes.map((mute) => (
              <Row key={mute.id} name={mute.label} note={`Until ${shortDate(mute.until)}`}><Tool label={`Unmute ${mute.label}`} icon="undo" onClick={() => void unmute(mute.id, mute.label)} /></Row>
            ))}
            {niche && (
              <Row name="Very obscure articles" note={`Until ${shortDate(niche.until)}, from Too niche`}>
                <Tool label="Allow obscure articles again" icon="undo" onClick={() => void change(async () => {
                  for (const { articleId } of niche.because) await api.undismiss(articleId);
                  return api.decks();
                }, 'Obscure articles are back')} />
              </Row>
            )}
          </ul>
        </>
      )}
    </div>
  );
}
