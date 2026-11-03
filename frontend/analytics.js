import { API } from './api.js';

async function renderUserAnalytics() {
  const [me, analytics] = await Promise.all([API.me(), API.getUserAnalytics()]);
  if (!me.authenticated) {
    window.location.href = 'index.html';
    return;
  }

  document.getElementById('user-summary').innerHTML = `
    <p class="muted">${me.user.email}</p>
    <div class="metric-grid">
      <div class="metric-card"><span>Impressions</span><strong>${analytics.summary.impressions}</strong></div>
      <div class="metric-card"><span>Clicks</span><strong>${analytics.summary.clicks}</strong></div>
      <div class="metric-card"><span>Likes</span><strong>${analytics.summary.likes}</strong></div>
    </div>
    <div class="tag-row">
      ${analytics.topInterests.map((item) => `<span class="mini-chip">${item.topic} ${item.weight.toFixed(1)}</span>`).join('')}
    </div>
  `;

  document.getElementById('recent-recommendations').innerHTML = analytics.recentRecommendations
    .map((row) => `
      <div class="table-row">
        <div>
          <strong>${row.title}</strong>
          <p class="muted">${row.explanation.reason || 'No explanation captured'}</p>
        </div>
        <div class="table-meta">
          <span>${Math.round(row.final_score * 100)}</span>
          <span>${row.clicked ? 'clicked' : 'served'}</span>
          <span>${row.liked ? 'liked' : ''}</span>
        </div>
      </div>
    `)
    .join('');

  if (me.user.role === 'admin') {
    document.getElementById('admin-panel').classList.remove('hidden');
    document.getElementById('curation-panel').classList.remove('hidden');
    await Promise.all([renderAdminOverview(), renderCollections()]);
  }
}

async function renderAdminOverview() {
  const overview = await API.getAdminOverview();
  document.getElementById('admin-summary').innerHTML = `
    <div class="metric-grid">
      <div class="metric-card"><span>Impressions</span><strong>${overview.funnel.impressions}</strong></div>
      <div class="metric-card"><span>Clicks</span><strong>${overview.funnel.clicks}</strong></div>
      <div class="metric-card"><span>Likes</span><strong>${overview.funnel.likes}</strong></div>
      <div class="metric-card"><span>Collections</span><strong>${overview.inventory.collections}</strong></div>
      <div class="metric-card"><span>Curated items</span><strong>${overview.inventory.curated_items}</strong></div>
      <div class="metric-card"><span>Recommendable</span><strong>${overview.inventory.recommendable_items}</strong></div>
    </div>
    <div class="stack-list">
      ${overview.collections.map((row) => `
        <div class="table-row">
          <div>
            <strong>${row.collection_name}</strong>
            <p class="muted">Clicks ${row.clicks} · Likes ${row.likes}</p>
          </div>
          <div class="table-meta"><span>${row.impressions} impressions</span></div>
        </div>
      `).join('')}
    </div>
  `;
}

async function renderCollections() {
  const { collections } = await API.listCollections();
  const list = document.getElementById('collection-list');
  list.innerHTML = collections.map((collection) => `
    <div class="card collection-card">
      <div class="article-head">
        <div>
          <h3>${collection.name}</h3>
          <p class="muted">${collection.description || 'No description'}</p>
        </div>
        <span class="score-pill">${collection.item_count} items</span>
      </div>
      <form class="stack-form seed-form" data-id="${collection.id}">
        <label>Seed type
          <select name="seedType">
            <option value="article">Article</option>
            <option value="category">Category</option>
          </select>
        </label>
        <label>Wikipedia title or category
          <input name="seedValue" placeholder="Machine learning or Category:Machine learning">
        </label>
        <button class="secondary-btn" type="submit">Ingest now</button>
      </form>
      <button class="ghost-link publish-toggle" data-id="${collection.id}" data-active="${collection.active}">
        ${collection.active ? 'Unpublish' : 'Publish'}
      </button>
    </div>
  `).join('');

  for (const form of list.querySelectorAll('.seed-form')) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      try {
        const result = await API.addCollectionItem(
          form.dataset.id,
          data.get('seedType'),
          data.get('seedValue'),
        );
        form.querySelector('button').textContent = `Ingested ${result.result.count} item${result.result.count === 1 ? '' : 's'}`;
        await Promise.all([renderCollections(), renderAdminOverview()]);
      } catch (error) {
        window.alert(`Wikipedia ingestion failed: ${error.message}`);
      }
    });
  }

  for (const button of list.querySelectorAll('.publish-toggle')) {
    button.addEventListener('click', async () => {
      try {
        const active = button.dataset.active !== 'true';
        await API.publishCollection(button.dataset.id, active);
        await Promise.all([renderCollections(), renderAdminOverview()]);
      } catch (error) {
        window.alert(`Could not update collection: ${error.message}`);
      }
    });
  }
}

document.getElementById('collection-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = document.getElementById('collection-name').value;
  const description = document.getElementById('collection-description').value;
  try {
    await API.createCollection(name, description);
    event.target.reset();
    await Promise.all([renderCollections(), renderAdminOverview()]);
  } catch (error) {
    window.alert(`Could not create collection: ${error.message}`);
  }
});

renderUserAnalytics().catch((error) => {
  document.body.innerHTML = `<div class="page-shell"><p class="error-msg">${error.message}</p></div>`;
});
