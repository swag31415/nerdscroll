import { Hono, type Context } from 'hono';
import { env } from '../config';
import { resetPassword } from '../services/account';
import { isEmail, loginUser, logoutSession, registerUser } from '../services/auth';
import { clearSessionCookie, readDeviceToken, readSessionId, setDeviceCookie, setSessionCookie } from '../utils/auth';
import { clientBucket } from '../utils/clientIp';
import { invalid, nameField, readJson, stringField, type JsonObject } from '../utils/http';

const auth = new Hono();

function credentials(body: JsonObject) {
  const { email, password } = body;
  if (typeof email !== 'string' || typeof password !== 'string') throw invalid('email and password must be strings');
  if (!isEmail(email.trim())) throw invalid('Enter a valid email address');
  if (password.length < 1 || password.length > 1024) throw invalid('password must be 1-1024 characters');
  return { email, password };
}

function signIn(c: Context, session: { sessionId: string; expiresAt: Date; deviceToken: string | null }) {
  setSessionCookie(c, session.sessionId, session.expiresAt);
  if (session.deviceToken) setDeviceCookie(c, session.deviceToken);
  return c.json({ success: true });
}

auth.get('/registration', (c) => c.json({ mode: env.registrationMode }));

auth.post('/register', async (c) => {
  const body = await readJson(c);
  const { email, password } = credentials(body);
  if (password.length < 8) throw invalid('password must be at least 8 characters');
  const inviteCode = body.inviteCode ?? '';
  if (typeof inviteCode !== 'string' || inviteCode.length > 100) throw invalid('inviteCode must be a string');
  return signIn(c, await registerUser({ name: nameField(body, true), email, password, inviteCode, client: clientBucket(c) }));
});

auth.post('/login', async (c) => {
  const { email, password } = credentials(await readJson(c));
  return signIn(c, await loginUser({ email, password, client: clientBucket(c), deviceToken: readDeviceToken(c) }));
});

/** Signs nobody in: the reader uses the new password next. */
auth.post('/reset', async (c) => {
  const body = await readJson(c);
  const { newPassword } = body;
  if (typeof newPassword !== 'string') throw invalid('newPassword must be a string');
  await resetPassword(clientBucket(c), stringField(body, 'token', { max: 100 }), newPassword);
  return c.json({ success: true });
});

auth.post('/logout', (c) => {
  logoutSession(readSessionId(c.req.raw));
  clearSessionCookie(c);
  return c.json({ success: true });
});

export default auth;
