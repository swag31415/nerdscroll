import { API } from './api.js';
import { el } from './dom.js';

const byId = (id) => document.getElementById(id);

const metrics = (entries) => el('div', { class: 'metric-grid' }, Object.entries(entries).map(([label, value]) => (
  el('div', { class: 'metric-card' }, el('span', {}, label), el('strong', {}, String(value))))));

const row = (title, subtitle, ...meta) => el('div', { class: 'table-row' },
  el('div', {}, el('strong', {}, title), el('p', { class: 'muted' }, subtitle)),
  el('div', { class: 'table-meta' }, meta.map((text) => el('span', {}, text))));

async function renderUserAnalytics() {
  const me = await API.me();
  if (!me.authenticated) {
    window.location.href = 'index.html';
    return;
  }
  const analytics = await API.getUserAnalytics();

  byId('user-summary').replaceChildren(
    el('p', { class: 'muted' }, me.user.email),
    metrics({ Viewed: analytics.summary.impressions, Clicks: analytics.summary.clicks, Likes: analytics.summary.likes }),
    el('div', { class: 'tag-row' }, analytics.topInterests.map((item) => (
      el('span', { class: 'mini-chip' }, `${item.topic} ${item.weight.toFixed(1)}`)))),
  );

  byId('recent-recommendations').replaceChildren(...analytics.recentRecommendations.map((entry) => row(
    entry.title,
    entry.explanation.matchedTopics?.length ? `Matched ${entry.explanation.matchedTopics.join(', ')}` : entry.explanation.pick || '',
    String(Math.round(entry.final_score * 100)),
    entry.clicked ? 'clicked' : 'viewed',
    entry.liked ? 'liked' : '',
  )));

  if (me.user.role === 'admin') {
    byId('admin-panel').classList.remove('hidden');
    byId('curation-panel').classList.remove('hidden');
    await refreshAdmin();
  }
}

function refreshAdmin() {
  return Promise.all([renderAdminOverview(), renderCollections()]);
}

async function renderAdminOverview() {
  const { funnel, inventory, collections } = await API.getAdminOverview();
  byId('admin-summary').replaceChildren(
    metrics({
      Viewed: funnel.impressions, Clicks: funnel.clicks, Likes: funnel.likes,
      Collections: inventory.collections, 'Curated items': inventory.curated_items, Articles: inventory.articles,
    }),
    el('div', { class: 'stack-list' }, collections.map((entry) => row(
      entry.collection_name, `Clicks ${entry.clicks} · Likes ${entry.likes}`, `${entry.impressions} viewed`))),
  );
}

async function attempt(prefix, action) {
  try {
    await action();
  } catch (error) {
    window.alert(`${prefix}: ${error.message}`);
  }
}

/** Ingestion runs in the background, so follow the job for up to two minutes. */
async function followJob(job, button) {
  let current = job;
  for (let tries = 0; tries < 60 && ['queued', 'running'].includes(current.status); tries += 1) {
    button.textContent = current.error ? 'Waiting for Wikipedia…' : `Loading… ${current.result.linked || 0} so far`;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    ({ job: current } = await API.getJob(job.id));
  }
  if (current.status === 'failed') throw new Error(current.error || 'The job failed');
  if (current.status === 'done') window.alert(`Added ${current.result.linked || 0} new article(s).`);
}

function renderCollection(collection) {
  const submit = el('button', { class: 'secondary-btn', type: 'submit' }, 'Ingest now');
  return el('div', { class: 'card collection-card' },
    el('div', { class: 'article-head' },
      el('div', {}, el('h3', {}, collection.name), el('p', { class: 'muted' }, collection.description || 'No description')),
      el('span', { class: 'score-pill' }, `${collection.item_count} items`)),
    el('form', {
      class: 'stack-form seed-form',
      onsubmit: (event) => {
        event.preventDefault();
        const data = new FormData(event.target);
        submit.disabled = true;
        attempt('Wikipedia ingestion failed', async () => {
          const { job } = await API.addCollectionItem(collection.id, data.get('seedType'), data.get('seedValue'));
          await followJob(job, submit);
          await refreshAdmin();
        }).finally(() => {
          submit.disabled = false;
          submit.textContent = 'Ingest now';
        });
      },
    },
    el('label', {}, 'Seed type', el('select', { name: 'seedType' },
      el('option', { value: 'article' }, 'Article'), el('option', { value: 'category' }, 'Category'))),
    el('label', {}, 'Wikipedia title or category',
      el('input', { name: 'seedValue', required: true, placeholder: 'Machine learning or Category:Machine learning' })),
    submit),
    el('button', {
      class: 'ghost-link publish-toggle',
      type: 'button',
      onclick: () => attempt('Could not update collection', async () => {
        await API.publishCollection(collection.id, !collection.active);
        await refreshAdmin();
      }),
    }, collection.active ? 'Unpublish' : 'Publish'));
}

async function renderCollections() {
  const { collections } = await API.listCollections();
  byId('collection-list').replaceChildren(...collections.map(renderCollection));
}

byId('collection-form').addEventListener('submit', (event) => {
  event.preventDefault();
  attempt('Could not create collection', async () => {
    await API.createCollection(byId('collection-name').value, byId('collection-description').value);
    event.target.reset();
    await refreshAdmin();
  });
});

byId('invite-btn').addEventListener('click', () => attempt('Could not create an invite', async () => {
  const { invite } = await API.createInvite();
  byId('invite-code').textContent = `${invite.code} (works once, expires ${new Date(invite.expiresAt).toLocaleDateString()}). It is shown only now.`;
}));

renderUserAnalytics().catch((error) => {
  document.body.replaceChildren(el('div', { class: 'page-shell' }, el('p', { class: 'error-msg' }, error.message)));
});
