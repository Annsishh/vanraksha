import { useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, HelpCircle, KeyRound, LogOut, ShieldCheck, XCircle } from 'lucide-react';
import { api, type Verification } from '../lib/api';
import type { TransferRejection } from '../../backend/store';
import { setSession, useSession } from '../lib/auth';
import { setCitizen } from '../lib/citizen';

const VERDICT_UI: Record<Verification['verdict'], { label: string; color: string; icon: typeof CheckCircle2 }> = {
  confirmed: { label: 'Confirmed on ground', color: '#0aac23', icon: CheckCircle2 },
  false_alarm: { label: 'False alarm', color: '#f18a59', icon: XCircle },
  unsure: { label: 'Could not tell', color: '#9c9c9c', icon: HelpCircle },
};

export function VerdictTag({ v }: { v: Verification }) {
  const m = VERDICT_UI[v.verdict];
  const Icon = m.icon;
  return (
    <span className="text-[11px] font-medium" style={{ color: m.color }}
      title={`${v.by ? `${v.by} · ` : ''}${new Date(v.at).toLocaleString()}${v.note ? ` — ${v.note}` : ''}${v.relay ? ` · relayed phone-to-phone by QR from ${v.relay.from} (${v.relay.hops} hop(s)), fingerprint intact, ${v.relay.device ? `signed by ${v.relay.deviceLabel ?? v.relay.device}` : 'unsigned'}` : ''}`}>
      <Icon size={12} className="inline align-[-2px] mr-1" />{m.label}
      {/* Checked on the ground with no network and passed on by QR (airplane mode) */}
      {v.relay && <span className="font-normal text-white/55"> · relayed via {v.relay.from} · intact{v.relay.device ? ` · signed by ${v.relay.deviceLabel ?? 'a registered phone'} ✓` : ' · unsigned'}</span>}
      {v.photo && <FieldPhoto b64={v.photo} />}
    </span>
  );
}

/**
 * The ranger's photo from the spot: a small thumbnail; click opens it over the page.
 * The overlay goes to <body> (a portal): the glassy cards' backdrop-filter would
 * otherwise trap a position:fixed overlay inside the card.
 */
function FieldPhoto({ b64 }: { b64: string }) {
  const [big, setBig] = useState(false);
  const src = `data:image/jpeg;base64,${b64}`;
  return (
    <>
      <button type="button" className="ml-1 align-middle" title="Photo from the spot (click to enlarge)"
        onClick={(e) => { e.stopPropagation(); setBig(true); }}>
        <img src={src} alt="Photo from the spot" className="inline-block h-5 w-5 rounded object-cover" />
      </button>
      {big && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4" role="dialog" aria-label="Photo from the spot"
          onClick={() => setBig(false)}>
          <figure className="space-y-2 text-center">
            <img src={src} alt="Photo from the spot, enlarged" className="mx-auto w-80 max-w-full rounded-lg" />
            <figcaption className="text-xs text-white/70">Photo from the spot · click anywhere to close</figcaption>
          </figure>
        </div>,
        document.body,
      )}
    </>
  );
}

const REJECTION_TEXT: Record<TransferRejection['reason'], string> = {
  altered: 'Rejected ✗ — altered in transit',
  time: 'Rejected ✗ — impossible time',
  gps: 'Rejected ✗ — GPS not at the spot',
  signature: 'Rejected ✗ — unknown phone or bad signature',
};

/** A field check relayed phone-to-phone by QR that the server refused (officers only). */
export function RejectionTag({ r }: { r: TransferRejection }) {
  return (
    <span className="text-[11px] font-medium text-red-300"
      title={`${r.detail} · sealed on ${r.from}${r.uploadedBy ? `, uploaded by ${r.uploadedBy}` : ''} · ${new Date(r.at).toLocaleString()}`}>
      <XCircle size={12} className="inline align-[-2px] mr-1" />{REJECTION_TEXT[r.reason]}
      <span className="font-normal text-white/55"> · relayed check from {r.from}{r.uploadedBy ? ` via ${r.uploadedBy}` : ''}</span>
    </span>
  );
}

/** Officer marks an alert (or a citizen report) as confirmed / false alarm after a field visit. */
export function VerifyActions({ id, kind, verification, onDone, compact, by }: {
  id: string; kind: 'alert' | 'report'; verification?: Verification; onDone?: (v: Verification) => void; compact?: boolean;
  /** Who is recording the verdict (shown on the Ranger desk and in the PDF). */
  by?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);
  if (verification) return <VerdictTag v={verification} />;

  const send = async (verdict: Verification['verdict']) => {
    setBusy(true); setError(null);
    try {
      const v = kind === 'alert' ? await api.verifyAlert(id, verdict, note || undefined, by) : await api.verifyReport(id, verdict, note || undefined, by);
      onDone?.(v);
      setOpen(false);
    } catch (e) {
      setError((e as Error).message);
    } finally { setBusy(false); }
  };

  if (!open) {
    return <button className="btn-ghost border border-white/10" onClick={() => setOpen(true)}><ShieldCheck size={12} /> Verify{compact ? '' : ' in field'}</button>;
  }
  return (
    <div className="space-y-1.5 rounded-lg border border-white/10 bg-black/30 p-2">
      <input className="input py-1.5 text-xs" placeholder="Field note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="flex flex-wrap gap-1.5">
        {(['confirmed', 'false_alarm', 'unsure'] as const).map((v) => {
          const m = VERDICT_UI[v]; const Icon = m.icon;
          return (
            <button key={v} disabled={busy} onClick={() => send(v)} className="btn-ghost border border-white/10" style={{ color: m.color }}>
              <Icon size={12} />{m.label}
            </button>
          );
        })}
        <button className="btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {error && <p className="text-[11px] text-red-300">{error}{/sign-in/i.test(error) ? ' — use “Officer sign-in” at the top right.' : ''}</p>}
    </div>
  );
}

/**
 * Officer sign-in replaces any citizen session (one role at a time on a
 * device), then hands over to the officer's desk.
 */
export async function signInOfficer(pin: string, onSignedIn?: () => void) {
  const r = await api.login(pin);
  setCitizen(null);
  setSession({ token: r.token, expiresAt: r.expiresAt });
  onSignedIn?.();
}

/** Header control: sign in with the officer PIN (or shows open/dev mode). */
export function OfficerButton({ mode, onSignedIn }: { mode?: 'pin' | 'open'; onSignedIn?: () => void }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  if (mode === 'open') {
    return <span className="chip" title="OFFICER_PIN is not set on the server — every visitor can verify and delete. Set it in .env for production."><KeyRound size={11} /> <span className="hidden sm:inline">Open mode</span></span>;
  }
  if (session) {
    // One click used to sign out at once; now it opens this panel and "Sign out" is a deliberate second click
    return (
      <div className="relative">
        <button className="chip hover:border-white/25" onClick={() => setOpen((v) => !v)} title={`Signed in until ${new Date(session.expiresAt).toLocaleString()}`}
          aria-label="Officer signed in" aria-expanded={open}>
          <ShieldCheck size={11} className="text-emerald-400" /> <span className="hidden sm:inline">Officer</span>
        </button>
        {open && (
          <div className="absolute right-0 top-8 w-56 glass p-3 space-y-2 z-[1100]" role="dialog" aria-label="Officer account">
            <p className="text-xs text-white/70">Signed in as officer until <b className="text-white/90">{new Date(session.expiresAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</b>.</p>
            <button className="btn-secondary w-full justify-center" onClick={() => { setSession(null); setOpen(false); }}><LogOut size={13} /> Sign out</button>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="relative">
      <button className="chip hover:border-white/25" onClick={() => setOpen((v) => !v)} aria-label="Officer sign-in" title="Officer sign-in"><KeyRound size={11} /> <span className="hidden sm:inline">Officer sign-in</span></button>
      {open && (
        <form className="absolute right-0 top-8 w-56 glass p-3 space-y-2 z-[1100]" onSubmit={async (e) => {
          e.preventDefault(); setError(null);
          try { await signInOfficer(pin, onSignedIn); setOpen(false); setPin(''); }
          catch (err) { setError((err as Error).message); }
        }}>
          <input className="input" type="password" inputMode="numeric" autoFocus placeholder="Officer PIN" value={pin} onChange={(e) => setPin(e.target.value)} />
          <button className="btn-primary w-full justify-center" disabled={!pin}>Sign in</button>
          {error && <p className="text-[11px] text-red-300">{error}</p>}
        </form>
      )}
    </div>
  );
}
