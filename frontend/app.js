import { API } from './api.js';

class NerdScrollApp {
  constructor() {
    this.userId = this.getOrCreateUserId();
    this.selectedCategories = [];
    this.postCache = [];
    this.isLoading = false;
    this.articleStartTimes = new Map();

    this.init();
  }

  getOrCreateUserId() {
    let userId = localStorage.getItem('nerdscroll_userId');
    if (!userId) {
      // Generate UUID v4
      userId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
      });
      localStorage.setItem('nerdscroll_userId', userId);
    }
    return userId;
  }

  async init() {
    // Check if user is already initialized
    const hasCategories = localStorage.getItem('nerdscroll_initialized');

    if (hasCategories) {
      // Show feed
      await this.showFeed();
    } else {
      // Show registration
      this.showScreen('registration-screen');
    }

    this.setupEventListeners();
  }

  setupEventListeners() {
    // Registration
    document.getElementById('get-started-btn').addEventListener('click', async () => {
      await API.registerUser(this.userId);
      this.showScreen('category-screen');
    });

    // Category selection
    document.getElementById('add-category-btn').addEventListener('click', () => {
      this.addCategory();
    });

    document.getElementById('category-input').addEventListener('keypress', (e) => {
      if (e.key === 'Enter') {
        this.addCategory();
      }
    });

    document.getElementById('continue-btn').addEventListener('click', async () => {
      await this.submitCategories();
    });

    // Reset button
    document.getElementById('reset-btn').addEventListener('click', async () => {
      if (confirm('Are you sure you want to reset your preferences? This will clear your feed.')) {
        await API.resetUser(this.userId);
        localStorage.removeItem('nerdscroll_initialized');
        this.selectedCategories = [];
        this.postCache = [];
        this.showScreen('category-screen');
      }
    });

    // Infinite scroll
    window.addEventListener('scroll', () => {
      if ((window.innerHeight + window.scrollY) >= document.body.offsetHeight - 500) {
        this.loadMorePosts();
      }
    });
  }

  showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(screen => {
      screen.classList.add('hidden');
    });
    document.getElementById(screenId).classList.remove('hidden');
  }

  addCategory() {
    const input = document.getElementById('category-input');
    const category = input.value.trim();

    if (!category) return;

    if (this.selectedCategories.length >= 10) {
      this.showError('Maximum 10 categories allowed');
      return;
    }

    if (this.selectedCategories.includes(category)) {
      this.showError('Category already added');
      return;
    }

    this.selectedCategories.push(category);
    this.renderCategories();
    input.value = '';
    this.hideError();

    // Enable continue button if we have at least 3
    document.getElementById('continue-btn').disabled = this.selectedCategories.length < 3;
  }

  removeCategory(category) {
    this.selectedCategories = this.selectedCategories.filter(c => c !== category);
    this.renderCategories();
    document.getElementById('continue-btn').disabled = this.selectedCategories.length < 3;
  }

  renderCategories() {
    const container = document.getElementById('selected-categories');
    container.innerHTML = this.selectedCategories.map(cat => `
      <div class="category-tag">
        <span>${cat}</span>
        <span class="remove" data-category="${cat}">&times;</span>
      </div>
    `).join('');

    // Add remove listeners
    container.querySelectorAll('.remove').forEach(btn => {
      btn.addEventListener('click', (e) => {
        this.removeCategory(e.target.dataset.category);
      });
    });
  }

  async submitCategories() {
    const btn = document.getElementById('continue-btn');
    btn.disabled = true;
    btn.textContent = 'Loading...';

    try {
      const result = await API.setCategories(this.userId, this.selectedCategories);

      if (result.success) {
        localStorage.setItem('nerdscroll_initialized', 'true');
        await this.showFeed();
      } else {
        this.showError(result.error || 'Failed to save categories');
        btn.disabled = false;
        btn.textContent = 'Continue';
      }
    } catch (err) {
      this.showError('Network error. Please try again.');
      btn.disabled = false;
      btn.textContent = 'Continue';
    }
  }

  async showFeed() {
    this.showScreen('feed-screen');
    await this.loadMorePosts();
  }

  async loadMorePosts() {
    if (this.isLoading) return;

    this.isLoading = true;
    document.getElementById('loading').classList.remove('hidden');

    try {
      const result = await API.getPosts(this.userId, 10);

      if (result.posts) {
        this.renderPosts(result.posts);
      } else {
        this.showFeedError(result.error || 'Failed to load posts');
      }
    } catch (err) {
      this.showFeedError('Network error');
    } finally {
      this.isLoading = false;
      document.getElementById('loading').classList.add('hidden');
    }
  }

  renderPosts(posts) {
    const container = document.getElementById('feed-container');

    posts.forEach(post => {
      const card = document.createElement('div');
      card.className = 'article-card';
      card.dataset.postId = post.id;

      card.innerHTML = `
        <h3>${post.title}</h3>
        ${post.thumb ? `<img src="${post.thumb}" alt="${post.title}" class="article-thumb">` : ''}
        <p class="article-extract">${post.extract}</p>
        <div class="article-actions">
          <button class="action-btn like-btn">♥ Like</button>
          <button class="action-btn">Read on Wikipedia</button>
        </div>
      `;

      // Track time
      this.articleStartTimes.set(post.id, Date.now());

      // Like button
      const likeBtn = card.querySelector('.like-btn');
      likeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.handleLike(post.id, likeBtn);
      });

      // Read button
      card.querySelector('.action-btn:last-child').addEventListener('click', (e) => {
        e.stopPropagation();
        this.handleClick(post.id);
        window.open(`https://en.wikipedia.org/?curid=${post.id}`, '_blank');
      });

      container.appendChild(card);
    });
  }

  async handleLike(postId, btn) {
    const timeSpent = this.getTimeSpent(postId);
    btn.classList.add('liked');
    btn.textContent = '♥ Liked';
    btn.disabled = true;

    await API.recordEngagement(this.userId, postId, 'like', timeSpent);
  }

  async handleClick(postId) {
    const timeSpent = this.getTimeSpent(postId);
    await API.recordEngagement(this.userId, postId, 'click', timeSpent);
  }

  getTimeSpent(postId) {
    const startTime = this.articleStartTimes.get(postId);
    if (!startTime) return 0;
    return Math.floor((Date.now() - startTime) / 1000);
  }

  showError(msg) {
    const errorEl = document.getElementById('category-error');
    errorEl.textContent = msg;
    errorEl.classList.remove('hidden');
  }

  hideError() {
    document.getElementById('category-error').classList.add('hidden');
  }

  showFeedError(msg) {
    const errorEl = document.getElementById('error-msg');
    errorEl.textContent = msg;
    errorEl.classList.remove('hidden');
    setTimeout(() => errorEl.classList.add('hidden'), 5000);
  }
}

// Initialize app
new NerdScrollApp();
