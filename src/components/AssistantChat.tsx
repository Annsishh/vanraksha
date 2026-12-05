import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Loader2, Mic, MicOff, Send, Trash2, X } from 'lucide-react';
import {
  AssistantError, CHAT_LANGS, LANG_LABEL, MAX_INPUT, SPEECH_LANG, assistantChat, assistantStatus, buildHistory, uiStrings,
  type AssistantStatus, type ChatCitation, type ChatLang, type ChatMessage,
} from '../lib/assistant';

const LANG_KEY = 'sentree.assistant.lang';
const readLang = (): ChatLang => {
  try { const v = localStorage.getItem(LANG_KEY); return CHAT_LANGS.includes(v as ChatLang) ? (v as ChatLang) : 'auto'; } catch { return 'auto'; }
};

/** Browser speech-to-text (Chrome/Edge/Safari); absent elsewhere, then the mic button is simply not shown. */
const SpeechRec: any = typeof window !== 'undefined' ? (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition : undefined;

/**
 * Small round button (bottom-right) that opens the assistant chat. Rendered
 * through a portal into <body> so the glassy cards' backdrop-filter can't trap
 * or clip the fixed panel. Replies are shown as plain text (never as HTML).
 */
export function AssistantChat({ onOpenWatch }: { onOpenWatch?: (aoiId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [lang, setLang] = useState<ChatLang>(readLang);
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [notice, setNotice] = useState('');
  const recRef = useRef<any>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const t = uiStrings(lang, typeof navigator !== 'undefined' ? navigator.language : '');

  useEffect(() => {
    if (!open || status) return;
    assistantStatus().then(setStatus).catch(() => setStatus({ enabled: true, role: 'citizen' }));
  }, [open, status]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages, busy, open]);
  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  useEffect(() => () => recRef.current?.abort?.(), []);

  const chooseLang = (l: ChatLang) => {
    setLang(l);
    try { localStorage.setItem(LANG_KEY, l); } catch { /* private mode */ }
  };

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy) return;
    if (message.length > MAX_INPUT) { setNotice(t.tooLong); return; }
    setNotice('');
    const history = buildHistory(messages);
    setMessages((m) => [...m, { role: 'user', text: message }]);
    setDraft('');
    setBusy(true);
    try {
      const r = await assistantChat(message, history, lang);
      setMessages((m) => [...m, { role: 'model', text: r.reply, citations: r.citations }]);
    } catch (err) {
      const kind = err instanceof AssistantError ? err.kind : 'failed';
      const text = kind === 'unavailable' ? t.unavailable : kind === 'offline' ? t.offline
        : err instanceof AssistantError && (kind === 'limited' || kind === 'invalid') ? err.message : t.failed;
      setMessages((m) => [...m, { role: 'model', text, error: true }]);
      if (kind === 'unavailable') setStatus((s) => (s ? { ...s, enabled: false } : s));
    } finally {
      setBusy(false);
    }
  };

  const toggleMic = () => {
    if (listening) { recRef.current?.stop?.(); return; }
    if (!SpeechRec) { setNotice(t.micDenied); return; }
    try {
      const rec = new SpeechRec();
      rec.lang = SPEECH_LANG[lang];
      rec.interimResults = true;
      rec.continuous = false;
      rec.onresult = (e: any) => setDraft(Array.from(e.results as ArrayLike<any>).map((r) => r[0].transcript).join(''));
      rec.onerror = () => { setListening(false); setNotice(t.micDenied); };
      rec.onend = () => setListening(false);
      recRef.current = rec;
      setListening(true);
      setNotice('');
      rec.start();
    } catch { setListening(false); setNotice(t.micDenied); }
  };

  const cite = (c: ChatCitation) => (
    c.kind === 'watch' && onOpenWatch
      ? <button key={`${c.kind}:${c.id}`} type="button" onClick={() => { onOpenWatch(c.id); setOpen(false); }} className="chip hover:border-emerald-400/40" title={c.id}>{c.label}</button>
      : <span key={`${c.kind}:${c.id}`} className="chip" title={c.id}>{c.label}</span>
  );

  const disabled = status?.enabled === false;

  return createPortal(
    <>
      {open && (
        <div role="dialog" aria-label={t.title}
          className="fixed bottom-24 right-4 z-[90] flex h-[min(34rem,calc(100dvh-8rem))] w-[min(24rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0c110d]/95 shadow-2xl shadow-black/60 backdrop-blur-md">
          <div className="flex items-start justify-between gap-2 border-b border-white/10 px-3 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-semibold"><Bot size={15} className="text-emerald-300" /> <span className="truncate">{t.title}</span></div>
              <p className="truncate text-[11px] text-white/50">{t.subtitle}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {messages.length > 0 && (
                <button type="button" onClick={() => setMessages([])} className="rounded-md p-1.5 text-white/50 hover:bg-white/10 hover:text-white" aria-label={t.clear} title={t.clear}><Trash2 size={14} /></button>
              )}
              <button type="button" onClick={() => setOpen(false)} className="rounded-md p-1.5 text-white/50 hover:bg-white/10 hover:text-white" aria-label={t.close}><X size={15} /></button>
            </div>
          </div>

          <div className="flex gap-1 border-b border-white/10 px-3 py-1.5" role="group" aria-label="Language">
            {CHAT_LANGS.map((l) => (
              <button key={l} type="button" onClick={() => chooseLang(l)} aria-pressed={lang === l}
                className={`rounded-md px-2 py-0.5 text-xs ${lang === l ? 'bg-emerald-500/20 text-emerald-200' : 'text-white/55 hover:text-white'}`}>{LANG_LABEL[l]}</button>
            ))}
          </div>

          <div className="flex-1 space-y-2.5 overflow-y-auto px-3 py-3 text-sm" aria-live="polite">
            {messages.length === 0 && (
              <div className="space-y-2.5">
                <p className="text-white/70">{disabled ? t.unavailable : t.empty}</p>
                {!disabled && (
                  <div className="flex flex-col items-start gap-1.5">
                    {t.suggestions.map((s) => (
                      <button key={s} type="button" onClick={() => send(s)} className="chip text-left hover:border-emerald-400/40 hover:text-white">{s}</button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
                <div className={`max-w-[88%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 ${
                  m.role === 'user' ? 'bg-emerald-500/20 text-emerald-50' : m.error ? 'border border-amber-400/30 bg-amber-500/10 text-amber-100' : 'border border-white/10 bg-white/[0.04] text-white/90'}`}>
                  {m.text}
                  {m.citations && m.citations.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{m.citations.map(cite)}</div>}
                </div>
              </div>
            ))}
            {busy && <p className="flex items-center gap-1.5 text-xs text-white/50"><Loader2 size={12} className="animate-spin" /> {t.thinking}</p>}
            <div ref={endRef} />
          </div>

          {notice && <p className="px-3 pb-1 text-[11px] text-amber-200/90" role="status">{notice}</p>}
          <form className="flex items-end gap-1.5 border-t border-white/10 p-2.5" onSubmit={(e) => { e.preventDefault(); void send(draft); }}>
            {SpeechRec && (
              <button type="button" onClick={toggleMic} aria-pressed={listening} aria-label={listening ? t.listening : t.mic} title={listening ? t.listening : t.mic} disabled={disabled}
                className={`shrink-0 rounded-lg border p-2 ${listening ? 'border-red-400/50 bg-red-500/20 text-red-200' : 'border-white/10 text-white/60 hover:text-white'} disabled:opacity-40`}>
                {listening ? <MicOff size={16} /> : <Mic size={16} />}
              </button>
            )}
            <textarea ref={inputRef} rows={1} value={draft} maxLength={MAX_INPUT} disabled={disabled}
              placeholder={listening ? t.listening : t.placeholder} aria-label={t.placeholder}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(draft); } }}
              className="input max-h-24 min-h-[2.4rem] flex-1 resize-none !py-2 disabled:opacity-40" />
            <button type="submit" disabled={busy || disabled || !draft.trim()} aria-label={t.send} title={t.send}
              className="shrink-0 rounded-lg bg-emerald-500/90 p-2 text-black hover:bg-emerald-400 disabled:opacity-40"><Send size={16} /></button>
          </form>
        </div>
      )}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-label={open ? t.close : t.open} aria-expanded={open} title={open ? t.close : t.open}
        className="fixed bottom-4 right-4 z-[90] grid h-16 w-16 place-items-center rounded-full border border-emerald-300/30 bg-[#0c110d]/95 text-emerald-300 shadow-lg shadow-black/50 transition hover:scale-105 hover:border-emerald-300/60">
        {open ? <X size={26} /> : <Bot size={30} />}
      </button>
    </>,
    document.body,
  );
}
