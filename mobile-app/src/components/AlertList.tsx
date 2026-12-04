import { useState } from 'react';
import { CheckCircle2, ChevronRight, Clock, Inbox, Navigation, RadioTower, UserRound } from 'lucide-react';
import { partitionAlerts, ago, SEVERITY_COLOR, TYPE_LABEL, type FieldAlert } from '../lib/alerts';
import { distanceM, formatDistance } from '../lib/geo';
import type { FieldState } from '../lib/useField';
import type { Fix } from '../lib/device';

const VERDICT_LABEL: Record<string, string> = { confirmed: 'Confirmed', false_alarm: 'False alarm', unsure: 'Could not tell' };

export function AlertList({ field, fix, onOpen }: { field: FieldState; fix: Fix | null; onOpen: (id: string) => void }) {
  const [tab, setTab] = useState<'todo' | 'done'>('todo');
  const pendingIds = new Set(field.pending.map((p) => p.alertId));
  const { todo, done } = partitionAlerts(field.alerts, pendingIds);
  const list = tab === 'todo' ? todo : done;

  if (!field.ready) return <p className="text-sm text-white/50">Loading saved alerts…</p>;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#0c110d]/90 backdrop-blur-sm border border-white/[0.08]">
        {(['todo', 'done'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`rounded-lg py-2 text-sm font-medium ${tab === t ? 'bg-white/10 text-white' : 'text-white/60'}`}>
            {t === 'todo' ? `To check (${todo.length})` : `Checked (${done.length})`}
          </button>
        ))}
      </div>

      {list.length === 0 ? (
        <div className="card p-6 text-center text-sm text-white/55">
          <Inbox size={28} className="mx-auto mb-2 text-white/25" />
          {tab === 'todo'
            ? <>No alerts waiting. New ones appear here the moment the control room sends them{field.connected ? '' : ' (when you have signal)'}.</>
            : 'Nothing checked yet.'}
        </div>
      ) : (
        <ul className="space-y-2.5">
          {list.map((a) => (
            <AlertCard key={a.id} a={a} fix={fix} isNew={!field.seen.has(a.id) && !a.verification}
              waiting={pendingIds.has(a.id)} onOpen={() => onOpen(a.id)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function AlertCard({ a, fix, isNew, waiting, onOpen }: { a: FieldAlert; fix: Fix | null; isNew: boolean; waiting: boolean; onOpen: () => void }) {
  const color = SEVERITY_COLOR[a.severity] ?? '#9c9c9c';
  const dist = fix ? formatDistance(distanceM(fix, a.coords)) : null;
  const dispatched = a.type === 'field_check';
  return (
    <li>
      <button onClick={onOpen} className="card w-full text-left p-3.5 flex gap-3 items-stretch active:bg-white/[0.06]">
        <span className="w-1 rounded-full shrink-0" style={{ background: color }} />
        <span className="flex-1 min-w-0 space-y-1">
          <span className="flex items-center gap-2 text-[11px]">
            <span className="font-bold tracking-wide" style={{ color }}>{a.severity.toUpperCase()}</span>
            <span className="text-white/45 flex items-center gap-1">
              {dispatched ? <RadioTower size={11} /> : null}{TYPE_LABEL[a.type] ?? a.type}
            </span>
            {isNew && <span className="ml-auto rounded-full bg-emerald-400 text-black px-1.5 text-[10px] font-bold">NEW</span>}
          </span>
          <span className="block text-[15px] font-semibold leading-snug">{a.title}</span>
          {a.dispatch?.note && <span className="block text-xs text-white/65 line-clamp-2">“{a.dispatch.note}”</span>}
          <span className="flex items-center gap-3 text-[11px] text-white/45 pt-0.5">
            <span className="flex items-center gap-1"><Clock size={11} />{ago(a.createdAt)}</span>
            {dist && <span className="flex items-center gap-1"><Navigation size={11} />{dist}</span>}
            {a.dispatch?.by && <span className="flex items-center gap-1 truncate"><UserRound size={11} />{a.dispatch.by}</span>}
            {waiting && <span className="text-amber-300">waiting for signal</span>}
            {a.verification && <span className="flex items-center gap-1 text-emerald-300"><CheckCircle2 size={11} />{VERDICT_LABEL[a.verification.verdict]}</span>}
          </span>
        </span>
        <ChevronRight size={18} className="self-center text-white/25" />
      </button>
    </li>
  );
}
