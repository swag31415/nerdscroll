import { API } from './api.js';
import { el, safeUrl } from './dom.js';
import { VisibilityTracker } from './visibility.js';

const FILL_POLL_MS = 5000;

class NerdScrollApp {
  constructor() {
    this.topics = [];
    this.maxTopics = 10;
    this.editing = false;
    this.cursor = null;
    this.hasMore = true;
    this.loading = false;
    this.feedVersion = 0;
    this.tracker = new VisibilityTracker({
      onViewed: (id, visibleMs) => { API.sendEvent(id, 'viewed', visibleMs).catch(() => {}); },
    });
    this.init();
  }

  async init() {
    this.bindEvents();
    await this.route();
  }

  bindEvents() {
    document.getElementById('register-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      await this.handleAuth('register');
    });

    document.getElementById('login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      await this.handleAuth('login');
    });

    document.getElementById('reset-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      this.hideError('auth-error');
      try {
        await API.resetPassword(this.resetToken(), document.getElementById('reset-password').value);
        window.location.replace('/');
      } catch (error) {
        this.showError('auth-error', error.message);
      }
    });

    document.getElementById('add-topic-btn').addEventListener('click', () => this.addTopic());
    document.getElementById('topic-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.addTopic();
      }
    });

    document.getElementById('save-topics-btn').addEventListener('click', async () => {
      try {
        const topics = this.topics.map((topic) => topic.value);
        await (this.editing ? API.replaceTopics(topics) : API.saveOnboarding(topics));
        await this.route();
      } catch (error) {
        this.showError('topic-error', error.message);
      }
    });

    document.getElementById('refresh-feed-btn').addEventListener('click', async () => {
      await this.loadFeed(true);
    });

    document.getElementById('edit-topics-btn').addEventListener('click', async () => {
      try {
        const { topics, limits } = await API.getPreferences();
        this.editing = true;
        this.maxTopics = limits.maxTopics;
        this.topics = topics.map((topic) => ({ value: topic.key, label: topic.label }));
        this.renderTopics();
        this.showScreen('onboarding-screen');
      } catch (error) {
        this.showError('feed-error', error.message);
      }
    });

    new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) this.loadFeed();
    }, { rootMargin: '600px' }).observe(document.getElementById('feed-end'));

    document.getElementById('logout-btn').addEventListener('click', async () => {
      await API.logout();
      window.location.href = 'index.html';
    });
  }

  /** A reset link looks like /#reset=TOKEN. */
  resetToken() {
    return /^#reset=([\w-]+)$/.exec(window.location.hash)?.[1];
  }

  async route() {
    if (this.resetToken()) {
      this.showScreen('auth-screen');
      document.getElementById('reset-form').classList.remove('hidden');
      document.getElementById('register-form').classList.add('hidden');
      document.getElementById('login-form').classList.add('hidden');
      return;
    }
    try {
      const me = await API.me();
      if (!me.authenticated) {
        this.showScreen('auth-screen');
        const { mode } = await API.registration();
        document.getElementById('invite-field').classList.toggle('hidden', mode !== 'invite');
        document.getElementById('register-form').classList.toggle('hidden', mode === 'closed');
        return;
      }

      document.getElementById('user-email').textContent = me.user.email;
      if (!me.user.hasOnboarding) {
        this.showScreen('onboarding-screen');
        return;
      }

      this.showScreen('feed-screen');
      await this.loadFeed(true);
    } catch (error) {
      this.showScreen('auth-screen');
      this.showError('auth-error', error.message);
    }
  }

  showScreen(id) {
    for (const screen of document.querySelectorAll('.screen')) {
      screen.classList.add('hidden');
    }
    document.getElementById(id).classList.remove('hidden');
  }

  showError(id, message) {
    const node = document.getElementById(id);
    node.textContent = message;
    node.classList.remove('hidden');
  }

  hideError(id) {
    document.getElementById(id).classList.add('hidden');
  }

  async handleAuth(mode) {
    this.hideError('auth-error');
    const emailInput = document.getElementById(`${mode}-email`);
    const passwordInput = document.getElementById(`${mode}-password`);

    try {
      await API[mode](emailInput.value, passwordInput.value, document.getElementById('register-invite').value);
      await this.route();
    } catch (error) {
      this.showError('auth-error', error.message);
    }
  }

  addTopic() {
    const input = document.getElementById('topic-input');
    const topic = input.value.trim();
    if (!topic) {
      return;
    }

    if (this.topics.some((entry) => entry.label.toLowerCase() === topic.toLowerCase()) || this.topics.length >= this.maxTopics) {
      return;
    }

    this.topics.push({ value: topic, label: topic });
    input.value = '';
    this.renderTopics();
  }

  renderTopics() {
    document.getElementById('topic-list').replaceChildren(...this.topics.map((topic) => el('button', {
      class: 'chip',
      type: 'button',
      onclick: () => {
        this.topics = this.topics.filter((entry) => entry !== topic);
        this.renderTopics();
      },
    }, `${topic.label} ×`)));
    document.getElementById('save-topics-btn').disabled = this.topics.length < (this.editing ? 1 : 3);
  }

  async loadFeed(reset = false) {
    if (reset) {
      this.feedVersion += 1;
      this.cursor = null;
      this.hasMore = true;
      this.loading = false;
      this.tracker.reset();
      document.getElementById('feed-container').replaceChildren();
    } else if (!this.cursor) {
      return; // The first page has not loaded yet.
    }
    if (this.loading || !this.hasMore) return;
    this.loading = true;
    this.hideError('feed-error');
    clearTimeout(this.pollTimer);
    const version = this.feedVersion;

    try {
      const page = await API.getFeed(this.cursor);
      if (version !== this.feedVersion) return;
      this.cursor = page.nextCursor;
      this.hasMore = page.hasMore;
      document.getElementById('feed-container').append(...page.items.map((item) => this.renderArticle(item)));
      this.showStatus(page);
      if (!page.hasMore && page.status.filling) {
        // The same cursor picks up new articles once they arrive.
        this.pollTimer = setTimeout(() => {
          this.hasMore = true;
          this.loadFeed();
        }, FILL_POLL_MS);
      }
    } catch (error) {
      if (version === this.feedVersion) this.showError('feed-error', error.message);
    } finally {
      if (version === this.feedVersion) this.loading = false;
    }
    this.loadIfEndIsNear();
  }

  /** An observer only fires on changes, so short pages need a second look. */
  loadIfEndIsNear() {
    const { top } = document.getElementById('feed-end').getBoundingClientRect();
    const failed = !document.getElementById('feed-error').classList.contains('hidden');
    if (this.hasMore && !this.loading && !failed && top < window.innerHeight + 600) this.loadFeed();
  }

  showStatus({ hasMore, status }) {
    const node = document.getElementById('feed-status');
    node.classList.toggle('hidden', hasMore && !status.filling);
    node.textContent = status.filling
      ? 'Filling your feed with new Wikipedia articles…'
      : 'You are all caught up. Add a topic to see more.';
  }

  renderArticle(item) {
    const { why, state } = item;
    const toggle = (action, onLabel, offLabel, primary) => {
      const key = { like: 'liked', save: 'saved' }[action];
      const button = el('button', {
        class: `${primary ? 'primary-btn' : 'secondary-btn'} ${action}-button`,
        type: 'button',
        'aria-pressed': String(state[key]),
        onclick: () => this.attempt(async () => {
          Object.assign(state, (await API.setArticle(item.id, action, !state[key])).state);
          button.textContent = state[key] ? onLabel : offLabel;
          button.setAttribute('aria-pressed', String(state[key]));
        }),
      }, state[key] ? onLabel : offLabel);
      return button;
    };

    const image = item.image && safeUrl(item.image.url) ? el('figure', { class: 'article-figure' },
      el('img', { class: 'article-thumb', src: item.image.url, alt: item.title, loading: 'lazy' }),
      el('figcaption', { class: 'muted' },
        `Image: ${item.image.artist || item.image.credit || 'see source'}, `,
        el('a', { href: item.image.licenseUrl, rel: 'noopener', target: '_blank' }, item.image.license), ' · ',
        el('a', { href: item.image.sourceUrl, rel: 'noopener', target: '_blank' }, 'source'))) : null;

    const from = why.deal.deck?.label;
    const reason = {
      deck: `From your ${from} deck, ${why.deal.sharePercent}% of your feed`,
      wild: `A wild card from ${from}`,
      queued: 'You added it',
      library: 'From the shared library',
    }[why.deal.kind];
    const card = el('article', { class: 'card article-card', 'data-article-id': item.id },
      el('div', { class: 'article-head' },
        el('div', {}, el('h3', {}, item.title)),
        el('span', { class: 'score-pill' }, `${why.score} points`)),
      image,
      el('p', { class: 'lede' }, item.summary),
      el('details', { class: 'why muted' },
        el('summary', {}, `Why this? ${reason}`),
        el('ul', {}, why.terms.map((term) => el('li', {}, `${term.label}: ${term.value > 0 ? '+' : ''}${term.value}`))),
        item.popularity.percentile === null ? null
          : el('p', {}, `Read more than ${item.popularity.percentile}% of Wikipedia articles`)),
      el('div', { class: 'tag-row' },
        item.collections.map((name) => el('span', { class: 'mini-chip mini-chip-alt' }, name))),
      el('div', { class: 'button-row' },
        toggle('like', 'Liked', 'Like', true),
        toggle('save', 'Saved', 'Save', false),
        el('button', {
          class: 'secondary-btn dismiss-button',
          type: 'button',
          onclick: () => this.attempt(async () => {
            await API.setArticle(item.id, 'dismiss', true);
            card.remove();
          }),
        }, 'Not for me'),
        el('a', {
          class: 'ghost-link read-button',
          href: item.url,
          target: '_blank',
          rel: 'noopener',
          onclick: () => { API.sendEvent(item.id, 'opened').catch(() => {}); },
        }, 'Read source')),
      el('p', { class: 'muted text-license' }, 'Text from Wikipedia, ',
        el('a', { href: item.textLicense.url, target: '_blank', rel: 'noopener' }, item.textLicense.name)));
    this.tracker.watch(card, item.id);
    return card;
  }

  async attempt(action) {
    try {
      this.hideError('feed-error');
      await action();
    } catch (error) {
      this.showError('feed-error', error.message);
    }
  }
}

new NerdScrollApp();
