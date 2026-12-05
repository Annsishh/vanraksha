import { useState } from 'react';
import { KeyRound, LogOut, ShieldCheck, X } from 'lucide-react';
import { api, getSession, setSession } from '../lib/api';

/**
 * Tapping the green "Officer" chip opens this instead of signing out at once:
 * a single stray tap used to drop the ranger back to "Sign in".
 */
export function OfficerSheet({ onClose, onSignOut }: { onClose: () => void; onSignOut: () => void }) {
  const until = getSession()?.expiresAt;
  return (
    <div className="fixed inset-0 z-40 bg-black/70 flex items-end" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Officer account"
        className="w-full max-w-xl mx-auto rounded-t-3xl bg-[#0e1310] border-t border-white/10 p-5 pb-8 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold flex items-center gap-2"><ShieldCheck size={18} className="text-emerald-400" />Signed in as officer</h2>
          <button type="button" onClick={onClose} className="p-2 -mr-2 text-white/50" aria-label="Close"><X size={18} /></button>
        </div>
        <p className="text-sm text-white/55">
          {until ? <>You stay signed in until <b className="text-white/80">{new Date(until).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</b>. </> : null}
          Field checks are sent with your officer sign-in.
        </p>
        <button className="btn-primary w-full" onClick={onClose}>Stay signed in</button>
        <button className="btn-outline w-full text-red-200" onClick={onSignOut}><LogOut size={16} />Sign out</button>
      </div>
    </div>
  );
}

/** Officer PIN → signed token (12 h), needed to send field checks when the server has OFFICER_PIN set. */
export function SignInSheet({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const s = await api.login(pin);
      setSession({ token: s.token, expiresAt: s.expiresAt });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-40 bg-black/70 flex items-end" onClick={onClose}>
      <form onSubmit={submit} onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl mx-auto rounded-t-3xl bg-[#0e1310] border-t border-white/10 p-5 pb-8 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold flex items-center gap-2"><KeyRound size={18} className="text-emerald-400" />Officer sign-in</h2>
          <button type="button" onClick={onClose} className="p-2 -mr-2 text-white/50" aria-label="Close"><X size={18} /></button>
        </div>
        <p className="text-sm text-white/55">Enter the officer PIN once per shift. Field checks you made offline are sent as soon as you sign in.</p>
        <input className="field tracking-[0.4em] text-center text-xl" inputMode="numeric" autoComplete="one-time-code" autoFocus
          placeholder="PIN" value={pin} onChange={(e) => setPin(e.target.value)} />
        {error && <p className="text-sm text-red-300">{error}</p>}
        <button className="btn-primary w-full" disabled={busy || !pin}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </div>
  );
}
