const API_BASE = 'http://localhost:3000/api';

export class API {
  static async registerUser(userId) {
    const response = await fetch(`${API_BASE}/profile/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId })
    });
    return await response.json();
  }

  static async setCategories(userId, categories) {
    const response = await fetch(`${API_BASE}/profile/${userId}/categories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ categories })
    });
    return await response.json();
  }

  static async resetUser(userId) {
    const response = await fetch(`${API_BASE}/profile/${userId}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    return await response.json();
  }

  static async getPosts(userId, count = 20) {
    const response = await fetch(`${API_BASE}/posts/batch?userId=${userId}&count=${count}`);
    return await response.json();
  }

  static async recordEngagement(userId, postId, action, timeSpent) {
    const response = await fetch(`${API_BASE}/engagement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, postId, action, timeSpent })
    });
    return await response.json();
  }

  static async checkHealth() {
    const response = await fetch(`${API_BASE}/health`);
    return await response.json();
  }
}
