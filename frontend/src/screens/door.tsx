import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { go } from '../router';
import { boot, me, say } from '../state';
import { ErrorCard, Field, Icon, Loading, Mascot, useAction } from '../ui';

/** The screens for people who are not signed in. */

type Mode = 'open' | 'closed';
function useRegistration() {
  const [mode, setMode] = useState<Mode | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = () => {
    setError(null);
    // Invites are not offered, so a server left on "invite" is closed as far as this screen goes.
    api.registration().then(({ mode }) => setMode(mode === 'open' ? 'open' : 'closed'), setError);
  };
  useEffect(load, []);
  return { mode, error, load };
}

async function enter(first: string) {
  await boot();
  if (!me.value) throw new Error('Your browser did not keep the sign-in. Allow cookies for this site and try again.');
  go(me.value.hasOnboarding ? '' : first, { replace: true });
}

const Back = () => <a class="back-link" href="#/welcome"><Icon name="back" />Back</a>;
const Heading = ({ title, children }: { title: string; children: preact.ComponentChildren }) => (
  <div class="door-top"><Mascot height={96} /><div><h1 tabIndex={-1}>{title}</h1><p>{children}</p></div></div>
);

export function Welcome() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();
  const { mode } = useRegistration();
  return (
    <main class="door welcome">
      <div class="fan" aria-hidden="true">
        <div class="fan-card left"><b>Mpemba effect</b><i /></div>
        <div class="fan-card right"><b>Lake Nyos disaster</b><i /></div>
        <Mascot height={270} />
      </div>
      <h1 class="big-mark" tabIndex={-1}>nerdscroll</h1>
      <p class="tagline">Doomscroll your way smarter.<br />Every card tells you why it's yours.</p>
      <form onSubmit={(event) => { event.preventDefault(); void run(async () => { await api.login(email.trim(), password); await enter('start'); }); }}>
        <Field label="Email" type="email" autocomplete="username" placeholder="you@example.com" required value={email} onValue={setEmail} />
        <Field label="Password" type="password" autocomplete="current-password" required value={password} onValue={setPassword} />
        {error && <p class="error-text" role="alert">{error}</p>}
        <button class="button main" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <div class="door-links">
        <a href="#/forgot">Forgot password</a>
        {mode === 'open' && <a class="strong-link" href="#/signup">Create an account</a>}
        {mode === 'closed' && <span>Sign-ups are closed</span>}
      </div>
    </main>
  );
}

export function SignUp() {
  const { mode, error: failed, load } = useRegistration();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState('');
  const { busy, error, run } = useAction();
  const submit = () => run(async () => {
    setEmailError('');
    try {
      await api.register(email.trim(), password);
    } catch (problem) {
      if (problem instanceof ApiError && problem.code === 'EMAIL_ALREADY_EXISTS') {
        setEmailError('That email already has an account. Sign in instead.');
        return;
      }
      if (problem instanceof ApiError && problem.code === 'REGISTRATION_CLOSED') load();
      throw problem;
    }
    await enter('start');
  });
  return (
    <main class="door">
      <Back />
      {failed !== null && <ErrorCard error={failed} onRetry={load} />}
      {!mode && !failed && <Loading>Checking the door…</Loading>}
      {mode === 'closed' && (
        <>
          <Heading title="Sign-ups are closed">NerdScroll isn't taking new members right now.</Heading>
          <p class="door-note">If you already have an account, you can still sign in. Nothing about it has changed.</p>
          <a class="button main bottom" href="#/welcome">Sign in</a>
        </>
      )}
      {mode === 'open' && (
        <>
          <Heading title="Come on in">Make an account and the scroll will start stocking a shelf for you.</Heading>
          <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <Field label="Email" type="email" autocomplete="username" placeholder="you@example.com" required value={email} onValue={setEmail} error={emailError} />
            <Field label="Password" type="password" autocomplete="new-password" placeholder="At least 8 characters" minLength={8} maxLength={1024} required value={password} onValue={setPassword} />
            {error && <p class="error-text" role="alert">{error}</p>}
            <button class="button main bottom" disabled={busy || !/^\S+@\S+\.\S+$/.test(email.trim()) || password.length < 8}>{busy ? 'Creating…' : 'Create account'}</button>
          </form>
          <p class="fine centre">Your reading stays private. Other members never see what you save or read.</p>
        </>
      )}
    </main>
  );
}

export function Forgot() {
  return (
    <main class="door">
      <Back />
      <Heading title="Forgot your password?">NerdScroll doesn't send email, so a person has to help.</Heading>
      <div class="panel notice"><h2>Ask for a reset link</h2><p>Whoever runs this NerdScroll can make one for you. It works once, within 24 hours, and lets you choose a new password.</p></div>
      <a class="button main bottom" href="#/welcome">Back to sign in</a>
    </main>
  );
}

export function Reset({ token }: { token: string }) {
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();
  return (
    <main class="door">
      <Back />
      <Heading title="Choose a new password">Every device signed in to this account will be signed out.</Heading>
      <form onSubmit={(event) => {
        event.preventDefault();
        void run(async () => { await api.resetPassword(token, password); go('welcome', { replace: true }); await boot(); say('Password changed. Sign in with the new one.'); });
      }}>
        <Field label="New password" type="password" autocomplete="new-password" placeholder="At least 8 characters" minLength={8} maxLength={1024} required value={password} onValue={setPassword} error={error} />
        <button class="button main bottom" disabled={busy || password.length < 8}>Set password</button>
      </form>
    </main>
  );
}
