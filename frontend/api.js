const API_BASE = '/api';

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
  });

  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Request failed');
    error.payload = data;
    throw error;
  }

  return data;
}

export const API = {
  me() {
    return request('/me');
  },
  registration() {
    return request('/auth/registration');
  },
  register(email, password, inviteCode) {
    return request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password, inviteCode }),
    });
  },
  login(email, password) {
    return request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },
  resetPassword(token, newPassword) {
    return request('/auth/reset', { method: 'POST', body: JSON.stringify({ token, newPassword }) });
  },
  logout() {
    return request('/auth/logout', { method: 'POST' });
  },
  saveOnboarding(topics) {
    return request('/preferences/onboarding', {
      method: 'POST',
      body: JSON.stringify({ topics }),
    });
  },
  replaceTopics(topics) {
    return request('/preferences/topics', { method: 'PUT', body: JSON.stringify({ topics }) });
  },
  getPreferences() {
    return request('/preferences');
  },
  getFeed(cursor, count = 10) {
    return request(`/feed?count=${count}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  },
  sendEvent(articleId, type, visibleMs) {
    return request('/feed/events', {
      method: 'POST',
      keepalive: true,
      body: JSON.stringify({ events: [{ articleId, type, visibleMs }] }),
    });
  },
  /** action: like, save or dismiss. */
  setArticle(articleId, action, on) {
    return request(`/articles/${encodeURIComponent(articleId)}/${action}`, { method: on ? 'PUT' : 'DELETE' });
  },
  getUserAnalytics() {
    return request('/analytics/me/summary');
  },
  getAdminOverview() {
    return request('/analytics/admin/overview');
  },
  listCollections() {
    return request('/admin/collections');
  },
  createCollection(name, description) {
    return request('/admin/collections', {
      method: 'POST',
      body: JSON.stringify({ name, description }),
    });
  },
  publishCollection(id, active) {
    return request(`/admin/collections/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify({ active }),
    });
  },
  addCollectionItem(id, seedType, seedValue) {
    return request(`/admin/collections/${id}/items`, {
      method: 'POST',
      body: JSON.stringify({ seedType, seedValue }),
    });
  },
  getJob(id) {
    return request(`/admin/jobs/${id}`);
  },
  createInvite() {
    return request('/admin/invites', { method: 'POST', body: JSON.stringify({}) });
  },
};
