import { Hono } from 'hono';
import { clearSessionCookie, readSessionId, setSessionCookie } from '../utils/auth';
import { loginUser, logoutSession, registerUser } from '../services/auth';

const auth = new Hono();

auth.post('/register', async (c) => {
  const body = await c.req.json();
  const email = String(body.email || '').trim();
  const password = String(body.password || '');

  if (!email || !password || password.length < 8) {
    return c.json({ error: 'Email and password (8+ chars) are required', code: 'INVALID_INPUT' }, 400);
  }

  try {
    const { sessionId, expiresAt } = await registerUser(email, password);
    setSessionCookie(c, sessionId, expiresAt);
    return c.json({ success: true });
  } catch (error) {
    if ((error as Error).message === 'EMAIL_ALREADY_EXISTS') {
      return c.json({ error: 'Email already exists', code: 'EMAIL_ALREADY_EXISTS' }, 409);
    }
    throw error;
  }
});

auth.post('/login', async (c) => {
  const body = await c.req.json();
  const email = String(body.email || '').trim();
  const password = String(body.password || '');

  if (!email || !password) {
    return c.json({ error: 'Email and password are required', code: 'INVALID_INPUT' }, 400);
  }

  try {
    const { sessionId, expiresAt } = await loginUser(email, password);
    setSessionCookie(c, sessionId, expiresAt);
    return c.json({ success: true });
  } catch (error) {
    if ((error as Error).message === 'INVALID_CREDENTIALS') {
      return c.json({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' }, 401);
    }
    throw error;
  }
});

auth.post('/logout', async (c) => {
  await logoutSession(readSessionId(c.req.raw));
  clearSessionCookie(c);
  return c.json({ success: true });
});

export default auth;
