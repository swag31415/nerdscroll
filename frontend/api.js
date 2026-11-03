const API_BASE = 'http://localhost:3080/api';

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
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
  register(email, password) {
    return request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },
  login(email, password) {
    return request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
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
  getFeed(count = 10) {
    return request(`/feed?count=${count}`);
  },
  recordEngagement(contentItemId, eventType, dwellSeconds) {
    return request('/feed/engagement', {
      method: 'POST',
      body: JSON.stringify({ contentItemId, eventType, dwellSeconds }),
    });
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
};
