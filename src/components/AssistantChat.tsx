import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Bot, History, Loader2, Mic, MicOff, Plus, Send, Square, Trash2, Volume2, VolumeX, X } from 'lucide-react';
import {
  AssistantError, CHAT_LANGS, LANG_LABEL, MAX_INPUT, SPEECH_LANG, assistantChat, assistantSpeech, assistantStatus, buildHistory, deleteConversation,
  listConversations, loadConversation, pickVoice, replyLang, speakableText, speechChunks, uiStrings,
  type AssistantStatus, type ChatCitation, type ChatLang, type ChatMessage, type ConversationSummary,
} from '../lib/assistant';

const LANG_KEY = 'sentree.assistant.lang';
const SPEAK_KEY = 'sentree.assistant.readAloud';
const CONV_KEY = 'sentree.assistant.conversation';
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/** Browser text-to-speech (instant, free, offline). Where it has no voice or won't start, the server voice is used. */
const synth: SpeechSynthesis | undefined = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
/** How long browser speech may take to start before we switch to the server voice. */
const START_TIMEOUT_MS = 1500;
/** Chrome can garbage-collect a queued utterance and then never speak it: keep references. */
const keepAlive: SpeechSynthesisUtterance[] = [];
/** A 0-sample WAV: playing it inside a tap lets Safari/iOS play the real clip after the network request. */
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
let player: HTMLAudioElement | null = null;
const getPlayer = () => (player ??= new Audio());
/** Call inside a tap/click. */
const unlockAudio = () => {
  try { const a = getPlayer(); if (a.paused) { a.src = SILENT_WAV; void a.play().catch(() => {}); } } catch { /* no audio element */ }
};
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
  const [conversationId, setConversationId] = useState<string | null>(() => store.get(CONV_KEY));
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const [past, setPast] = useState<ConversationSummary[] | null>(null);
  const [readAloud, setReadAloud] = useState(() => store.get(SPEAK_KEY) === '1');
  const [speaking, setSpeaking] = useState<number | null>(null);
  const [loadingVoice, setLoadingVoice] = useState<number | null>(null);
  /** Bumped on every play/stop, so a late callback from an older one does nothing. */
  const playId = useRef(0);
  const clipUrl = useRef<string | null>(null);
  /** The question being sent was dictated: answer by voice too. */
  const dictated = useRef(false);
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
  useEffect(() => () => { recRef.current?.abort?.(); synth?.cancel(); player?.pause(); }, []);

  // Chrome loads its voice list only after the first getVoices() call
  useEffect(() => { synth?.getVoices(); }, []);

  // Reopen the last conversation once (the server only returns it to its owner)
  const restored = useRef(false);
  useEffect(() => {
    if (!open || restored.current) return;
    restored.current = true;
    if (!conversationId || messages.length) return;
    loadConversation(conversationId).then((c) => setMessages(c.messages)).catch(() => { setConversationId(null); store.set(CONV_KEY, null); });
  }, [open, conversationId, messages.length]);

  useEffect(() => { if (!open) stopSpeaking(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const stopSpeaking = () => {
    playId.current++;
    if (synth && (synth.speaking || synth.pending)) synth.cancel();
    player?.pause();
    setSpeaking(null);
    setLoadingVoice(null);
  };

  /**
   * Plays the reply with the server (Gemini) voice, sentence by sentence: the
   * first sentence starts playing as soon as it is ready while the next ones
   * are made in the background (one clip for the whole reply took many seconds).
   */
  const speakWithServer = async (text: string, index: number, id: number) => {
    if (status?.voice === false) { setSpeaking(null); setNotice(t.noVoice); return; }
    const chunks = speechChunks(speakableText(text));
    if (!chunks.length) return;
    setSpeaking(null);
    setLoadingVoice(index);
    const clips: Promise<Blob>[] = [];
    const clip = (i: number) => (clips[i] ??= assistantSpeech(chunks[i]));
    try {
      const a = getPlayer();
      for (let i = 0; i < chunks.length; i++) {
        const next = clip(i);
        if (i + 1 < chunks.length) void clip(i + 1).catch(() => {}); // make the next sentence while this one plays
        const blob = await next;
        if (playId.current !== id) return;
        if (clipUrl.current) URL.revokeObjectURL(clipUrl.current);
        clipUrl.current = URL.createObjectURL(blob);
        a.src = clipUrl.current;
        setLoadingVoice(null);
        setSpeaking(index);
        await new Promise<void>((resolve, reject) => {
          a.onended = () => resolve();
          a.onerror = () => reject(new Error('playback'));
          a.play().catch(reject);
        });
        if (playId.current !== id) return;
      }
      setSpeaking(null);
    } catch (err) {
      if (playId.current !== id) return;
      setLoadingVoice(null);
      setSpeaking(null);
      const kind = err instanceof AssistantError ? err.kind : 'failed';
      setNotice(kind === 'unavailable' ? t.noVoice : kind === 'offline' ? t.offline : kind === 'limited' ? (err as Error).message : t.voiceFailed);
    }
  };

  /**
   * Reads one reply aloud in the language it is written in. Browser voice first;
   * the server voice when the device has no voice for that language, or when
   * browser speech has not started within START_TIMEOUT_MS (Safari can drop it).
   */
  const speak = (text: string, index: number) => {
    const id = ++playId.current;
    if (synth && (synth.speaking || synth.pending)) synth.cancel();
    player?.pause();
    unlockAudio();
    setNotice('');
    const lang = replyLang(text);
    const tag = SPEECH_LANG[lang];
    const voice = synth ? pickVoice(synth.getVoices(), tag) : null;
    const chunks = speechChunks(speakableText(text));
    if (!chunks.length) return;
    if (!synth || !voice) { void speakWithServer(text, index, id); return; }

    let started = false;
    const fallBack = () => {
      if (playId.current !== id || started) return;
      synth.cancel();
      void speakWithServer(text, index, id);
    };
    setLoadingVoice(null);
    setSpeaking(index);
    chunks.forEach((chunk, i) => {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = tag;
      u.voice = voice;
      u.rate = lang === 'en' ? 1 : 0.95;
      u.onstart = () => { started = true; };
      if (i === chunks.length - 1) u.onend = () => { if (playId.current === id) setSpeaking(null); };
      u.onerror = (e) => {
        if (e.error === 'interrupted' || e.error === 'canceled' || playId.current !== id) return;
        if (!started) fallBack(); else setSpeaking(null);
      };
      keepAlive.push(u);
      synth.speak(u);
    });
    keepAlive.splice(0, Math.max(0, keepAlive.length - 60));
    synth.resume(); // Chrome sometimes leaves the engine paused
    setTimeout(fallBack, START_TIMEOUT_MS);
  };

  const toggleReadAloud = () => {
    const next = !readAloud;
    setReadAloud(next);
    store.set(SPEAK_KEY, next ? '1' : '0');
    if (next) unlockAudio(); else stopSpeaking();
  };

  const newChat = () => {
    stopSpeaking();
    setMessages([]);
    setConversationId(null);
    store.set(CONV_KEY, null);
    setView('chat');
    setNotice('');
  };

  const showHistory = async () => {
    stopSpeaking();
    setView('history');
    setPast(null);
    try { setPast(await listConversations()); } catch { setPast([]); setNotice(t.historyFailed); }
  };

  const openPast = async (id: string) => {
    try {
      const c = await loadConversation(id);
      setMessages(c.messages);
      setConversationId(id);
      store.set(CONV_KEY, id);
      setView('chat');
      setNotice('');
    } catch { setNotice(t.historyFailed); }
  };

  const removePast = async (id: string) => {
    try {
      await deleteConversation(id);
      setPast((p) => (p ?? []).filter((c) => c.id !== id));
      if (id === conversationId) newChat();
    } catch { setNotice(t.historyFailed); }
  };

  const chooseLang = (l: ChatLang) => {
    setLang(l);
    try { localStorage.setItem(LANG_KEY, l); } catch { /* private mode */ }
  };

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy) return;
    if (message.length > MAX_INPUT) { setNotice(t.tooLong); return; }
    setNotice('');
    setView('chat');
    const spoken = dictated.current;
    dictated.current = false;
    const history = buildHistory(messages);
    const replyIndex = messages.length + 1;
    setMessages((m) => [...m, { role: 'user', text: message, ...(spoken ? { spoken: true } : {}) }]);
    setDraft('');
    setBusy(true);
    // Safari/iOS only play sound after a tap: unlock the audio player now, inside the tap
    if (readAloud || spoken) unlockAudio();
    try {
      const r = await assistantChat(message, history, lang, { conversationId, spoken });
      setMessages((m) => [...m, { role: 'model', text: r.reply, citations: r.citations }]);
      if (r.conversationId) { setConversationId(r.conversationId); store.set(CONV_KEY, r.conversationId); }
      if (readAloud || spoken) speak(r.reply, replyIndex);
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
      rec.onresult = (e: any) => { dictated.current = true; setDraft(Array.from(e.results as ArrayLike<any>).map((r) => r[0].transcript).join('')); };
      rec.onerror = () => { setListening(false); setNotice(t.micDenied); };
      rec.onend = () => setListening(false);
      stopSpeaking();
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
            <div className="flex shrink-0 items-center gap-0.5">
              {(synth || status?.voice) && (
                <button type="button" onClick={toggleReadAloud} aria-pressed={readAloud} title={readAloud ? t.readAloud : t.readAloudOff} aria-label={readAloud ? t.readAloud : t.readAloudOff}
                  className={`rounded-md p-1.5 hover:bg-white/10 ${readAloud ? 'text-emerald-300' : 'text-white/50 hover:text-white'}`}>
                  {readAloud ? <Volume2 size={15} /> : <VolumeX size={15} />}
                </button>
              )}
              {status?.history !== 'off' && (
                <button type="button" onClick={() => (view === 'history' ? setView('chat') : void showHistory())} aria-pressed={view === 'history'} title={t.history} aria-label={t.history}
                  className={`rounded-md p-1.5 hover:bg-white/10 ${view === 'history' ? 'text-emerald-300' : 'text-white/50 hover:text-white'}`}><History size={15} /></button>
              )}
              {(messages.length > 0 || view === 'history') && (
                <button type="button" onClick={newChat} className="rounded-md p-1.5 text-white/50 hover:bg-white/10 hover:text-white" aria-label={t.newChat} title={t.newChat}><Plus size={15} /></button>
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

          {view === 'history' ? (
            <div className="flex-1 space-y-1.5 overflow-y-auto px-3 py-3 text-sm">
              <button type="button" onClick={() => setView('chat')} className="mb-1 flex items-center gap-1 text-xs text-white/55 hover:text-white"><ArrowLeft size={12} /> {t.back}</button>
              {past === null && <p className="flex items-center gap-1.5 text-xs text-white/50"><Loader2 size={12} className="animate-spin" /></p>}
              {past?.length === 0 && <p className="text-white/60">{t.noHistory}</p>}
              {past?.map((c) => (
                <div key={c.id} className={`flex items-center gap-1 rounded-xl border px-2.5 py-2 ${c.id === conversationId ? 'border-emerald-400/40 bg-emerald-500/10' : 'border-white/10 bg-white/[0.03]'}`}>
                  <button type="button" onClick={() => void openPast(c.id)} className="min-w-0 flex-1 text-left">
                    <div className="truncate text-white/90">{c.title}</div>
                    <div className="text-[11px] text-white/45">{new Date(c.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · {c.messages} {t.messagesCount}</div>
                  </button>
                  <button type="button" onClick={() => void removePast(c.id)} aria-label={`${t.deleteChat}: ${c.title}`} title={t.deleteChat}
                    className="shrink-0 rounded-md p-1.5 text-white/40 hover:bg-red-500/15 hover:text-red-200"><Trash2 size={13} /></button>
                </div>
              ))}
            </div>
          ) : (
          <div className="flex-1 space-y-2.5 overflow-y-auto px-3 py-3 text-sm" aria-live="polite">
            {messages.length === 0 && (
              <div className="space-y-2.5">
                <p className="text-white/70">{disabled ? t.unavailable : t.empty}</p>
                {!disabled && status?.history && status.history !== 'off' && <p className="text-[11px] text-white/45">{status.history === 'saved' ? t.savedNote : t.sessionNote}</p>}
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
                  {m.role === 'user' && m.spoken && <Mic size={11} className="mr-1 inline align-[-1px] text-emerald-200/60" aria-hidden />}
                  {m.text}
                  {m.citations && m.citations.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{m.citations.map(cite)}</div>}
                  {m.role === 'model' && !m.error && (synth || status?.voice) && (
                    <div className="mt-1.5">
                      <button type="button" onClick={() => (speaking === i || loadingVoice === i ? stopSpeaking() : speak(m.text, i))} aria-pressed={speaking === i || loadingVoice === i}
                        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] ${speaking === i || loadingVoice === i ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200' : 'border-white/10 text-white/55 hover:text-white'}`}>
                        {loadingVoice === i ? <><Loader2 size={11} className="animate-spin" /> {t.loadingVoice}</>
                          : speaking === i ? <><Square size={10} /> {t.stopListen}</> : <><Volume2 size={11} /> {t.listen}</>}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {busy && <p className="flex items-center gap-1.5 text-xs text-white/50"><Loader2 size={12} className="animate-spin" /> {t.thinking}</p>}
            <div ref={endRef} />
          </div>
          )}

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
