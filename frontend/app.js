import { API } from './api.js';

class NerdScrollApp {
  constructor() {
    this.topics = [];
    this.articleStartTimes = new Map();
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

    document.getElementById('add-topic-btn').addEventListener('click', () => this.addTopic());
    document.getElementById('topic-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.addTopic();
      }
    });

    document.getElementById('save-topics-btn').addEventListener('click', async () => {
      try {
        await API.saveOnboarding(this.topics);
        await this.route();
      } catch (error) {
        this.showError('topic-error', error.message);
      }
    });

    document.getElementById('refresh-feed-btn').addEventListener('click', async () => {
      await this.loadFeed(true);
    });

    document.getElementById('logout-btn').addEventListener('click', async () => {
      await API.logout();
      window.location.href = 'index.html';
    });
  }

  async route() {
    try {
      const me = await API.me();
      if (!me.authenticated) {
        this.showScreen('auth-screen');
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
      await API[mode](emailInput.value, passwordInput.value);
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

    if (this.topics.includes(topic) || this.topics.length >= 10) {
      return;
    }

    this.topics.push(topic);
    input.value = '';
    this.renderTopics();
  }

  renderTopics() {
    const topicList = document.getElementById('topic-list');
    topicList.innerHTML = this.topics
      .map((topic) => `<button class="chip" data-topic="${topic}">${topic} ×</button>`)
      .join('');

    for (const chip of topicList.querySelectorAll('.chip')) {
      chip.addEventListener('click', () => {
        this.topics = this.topics.filter((topic) => topic !== chip.dataset.topic);
        this.renderTopics();
      });
    }

    document.getElementById('save-topics-btn').disabled = this.topics.length < 3;
  }

  async loadFeed(reset = false) {
    this.hideError('feed-error');
    if (reset) {
      document.getElementById('feed-container').innerHTML = '';
    }

    try {
      const { posts, inventory } = await API.getFeed(10);
      const empty = document.getElementById('feed-empty');
      empty.classList.toggle('hidden', posts.length > 0);
      if (posts.length === 0) {
        empty.textContent = inventory.refillPending
          ? 'Fresh Wikipedia recommendations are being prepared by another request. Refresh in a moment.'
          : inventory.refillFailed
          ? 'We could not reach Wikipedia to refill this feed. Your existing recommendations are safe; refresh later.'
          : inventory.refillAttempted
          ? 'This reader has caught up. We checked the active Wikipedia category collections but found no new articles yet; refresh later or ask an admin to add another category.'
          : 'No unseen recommendations are available. An admin can add a Wikipedia category collection to enable automatic refill.';
      }
      this.renderPosts(posts);
    } catch (error) {
      this.showError('feed-error', error.message);
    }
  }

  renderPosts(posts) {
    const container = document.getElementById('feed-container');
    container.innerHTML = '';

    for (const post of posts) {
      const article = document.createElement('article');
      article.className = 'card article-card';
      article.innerHTML = `
        <div class="article-head">
          <div>
            <p class="eyebrow">Why this showed up</p>
            <h3>${post.title}</h3>
          </div>
          <span class="score-pill">${Math.round(post.scoreBreakdown.final * 100)} score</span>
        </div>
        ${post.thumbnail ? `<img class="article-thumb" src="${post.thumbnail}" alt="${post.title}">` : ''}
        <p class="lede">${post.summary}</p>
        <p class="muted">${post.explanation.reason}</p>
        <div class="tag-row">
          ${post.explanation.matchedTopics.map((topic) => `<span class="mini-chip">${topic}</span>`).join('')}
          ${post.explanation.collections.map((collection) => `<span class="mini-chip mini-chip-alt">${collection}</span>`).join('')}
        </div>
        <div class="button-row">
          <button class="primary-btn like-button">Like</button>
          <button class="secondary-btn read-button">Read source</button>
        </div>
      `;

      this.articleStartTimes.set(post.id, Date.now());

      article.querySelector('.like-button').addEventListener('click', async () => {
        try {
          await API.recordEngagement(post.id, 'like', this.getDwell(post.id));
          article.querySelector('.like-button').textContent = 'Liked';
          article.querySelector('.like-button').disabled = true;
        } catch (error) {
          this.showError('feed-error', error.message);
        }
      });

      article.querySelector('.read-button').addEventListener('click', async () => {
        try {
          await API.recordEngagement(post.id, 'click', this.getDwell(post.id));
          window.open(post.canonicalUrl, '_blank', 'noopener');
        } catch (error) {
          this.showError('feed-error', error.message);
        }
      });

      container.appendChild(article);
    }
  }

  getDwell(id) {
    const startedAt = this.articleStartTimes.get(id);
    if (!startedAt) {
      return 0;
    }
    return Math.floor((Date.now() - startedAt) / 1000);
  }
}

new NerdScrollApp();
