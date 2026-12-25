import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { keepsOffline, kept, measureOffline, setKeepsOffline } from '../offline';
import { go } from '../router';
import { forgetReader, me, say, signOut } from '../state';
import { Dialog, Field, Mascot, Title, useAction } from '../ui';
import { plural, size } from '../words';

const mask = (email: string) => email.replace(/^(.)[^@]*/, '$1•••');

const Row = ({ name, note, onClick, danger = false }: { name: string; note?: ComponentChildren; onClick: () => void; danger?: boolean }) => (
  <li><button class={danger ? 'danger' : ''} onClick={onClick}><span>{name}</span><small>{note}</small></button></li>
);

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Dialog title="Change your password" note="Every other device is signed out. This one stays." onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void run(async () => { await api.changePassword(current, next); onClose(); say('Password changed'); }); }}>
        <Field label="Current password" type="password" autocomplete="current-password" required value={current} onValue={setCurrent} />
        <Field label="New password" type="password" autocomplete="new-password" placeholder="At least 8 characters" minLength={8} required value={next} onValue={setNext} error={error} />
        <button class="button main" disabled={busy || !current || next.length < 8}>Change password</button>
        <button type="button" class="button" onClick={onClose}>Cancel</button>
      </form>
    </Dialog>
  );
}

function DeleteDialog({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Dialog title="Delete your account?" note="Your binder, history and decks are deleted with it. This can't be undone." onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        void run(async () => { await api.deleteAccount(password); await forgetReader(); go('welcome'); say('Your account is gone. Thanks for reading.'); });
      }}>
        <Field label="Your password" type="password" autocomplete="current-password" required value={password} onValue={setPassword} error={error} />
        <button class="button danger" disabled={busy || !password}>Delete my account</button>
        <button type="button" class="button" onClick={onClose}>Keep my account</button>
      </form>
    </Dialog>
  );
}

function NameDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState(me.value?.name ?? '');
  const { busy, error, run } = useAction();
  return (
    <Dialog title="Your name" note="Only you and whoever runs this NerdScroll see it." onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        void run(async () => { await api.rename(name.trim()); me.value = { ...me.value!, name: name.trim() || null }; onClose(); say('Name saved'); });
      }}>
        <Field label="Name" type="text" autocomplete="name" placeholder="What should we call you?" maxLength={60} value={name} onValue={setName} error={error} />
        <button class="button main" disabled={busy}>Save name</button>
        <button type="button" class="button" onClick={onClose}>Cancel</button>
      </form>
    </Dialog>
  );
}

export function Account() {
  const [open, setOpen] = useState<'name' | 'password' | 'delete' | 'offline' | 'everywhere' | ''>('');
  const [showEmail, setShowEmail] = useState(false);
  const everywhere = useAction();
  const offline = useAction();
  const user = me.value!;
  const close = () => setOpen('');
  useEffect(() => { void measureOffline(); }, [open]);
  const since = `Member since ${new Date(user.createdAt).toLocaleDateString('en', { month: 'short', year: 'numeric' })}`;

  return (
    <div class="screen">
      <Title backTo="tuning">Account</Title>
      <div class="panel who"><Mascot height={64} /><div><b>{user.name ?? mask(user.email)}</b><small>{since}{user.role === 'admin' ? ' · admin' : ''}</small></div></div>
      <ul class="panel settings">
        <Row name="Name" note={user.name ? 'Change' : 'Add'} onClick={() => setOpen('name')} />
        <Row name="Email" note={showEmail ? user.email : `${mask(user.email)} · show`} onClick={() => setShowEmail(!showEmail)} />
        <Row name="Password" note="Change" onClick={() => setOpen('password')} />
        <Row name="Cards kept offline" onClick={() => setOpen('offline')}
          note={!keepsOffline.value ? 'Off' : kept.value ? `Last ${kept.value.cards} · ${size(kept.value.bytes)}` : '…'} />
        {user.role === 'admin' && <Row name="Library admin" note="Members, restocking" onClick={() => go('admin')} />}
      </ul>
      <ul class="panel settings">
        <li><a href="/api/me/export" download="nerdscroll.json"><span>Download my data</span><small>JSON</small></a></li>
        <Row name="Sign out" onClick={() => void signOut()} />
        <Row name="Sign out everywhere" note="Every device" onClick={() => setOpen('everywhere')} />
        <Row name="Delete account" note="Can’t be undone" danger onClick={() => setOpen('delete')} />
      </ul>
      <section class="about">
        <h2 class="eyebrow mono">About</h2>
        <p>NerdScroll grew out of <a href="https://github.com/rebane2001/xikipedia" target="_blank" rel="noreferrer">Xikipedia by rebane2001</a>.</p>
        <p>Articles come from <a href="https://en.wikipedia.org/" target="_blank" rel="noreferrer">Wikipedia</a> and its editors, and photos from <a href="https://commons.wikimedia.org/" target="_blank" rel="noreferrer">Wikimedia Commons</a>, each with its credit and licence. NerdScroll isn't part of the Wikimedia Foundation.</p>
        <p>Set in Archivo, Literata and JetBrains Mono, under the <a href="/fonts/archivo.LICENSE.txt" target="_blank">SIL Open Font License</a>.</p>
      </section>
      {open === 'name' && <NameDialog onClose={close} />}
      {open === 'password' && <PasswordDialog onClose={close} />}
      {open === 'delete' && <DeleteDialog onClose={close} />}
      {open === 'everywhere' && (
        <Dialog title="Sign out everywhere?" note="Every device is signed out, this one too." onClose={close}>
          {everywhere.error && <p class="error-text" role="alert">{everywhere.error}</p>}
          <button class="button main" disabled={everywhere.busy} onClick={() => void everywhere.run(async () => { await api.signOutEverywhere(); await forgetReader(); go('welcome'); })}>Sign out everywhere</button>
          <button class="button" onClick={close}>Cancel</button>
        </Dialog>
      )}
      {open === 'offline' && (
        <Dialog title="Cards kept offline" onClose={close}
          note={keepsOffline.value ? `This device keeps the last 50 cards you were dealt, with their photos: ${plural(kept.value?.cards ?? 0, 'card')} so far, ${size(kept.value?.bytes ?? 0)}. They're removed when you sign out.` : 'This device keeps nothing. Turn it on to have your last 50 cards without a connection.'}>
          <button class="button main" disabled={offline.busy} onClick={() => void offline.run(() => setKeepsOffline(!keepsOffline.value))}>{keepsOffline.value ? 'Stop and remove them' : 'Keep cards offline'}</button>
          <button class="button" onClick={close}>Done</button>
        </Dialog>
      )}
    </div>
  );
}
