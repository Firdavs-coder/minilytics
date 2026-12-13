import { Glyph } from './Glyph';

export type View = 'visitors' | 'payments';

const OPTIONS: { value: View; label: string; icon: 'eye' | 'coin' }[] = [
  { value: 'visitors', label: 'Visitors', icon: 'eye' },
  { value: 'payments', label: 'Payments', icon: 'coin' },
];

/** Two-way switch between the visitor analytics and the payment analytics. */
export function ViewSwitch({ value, onChange, className = '' }: { value: View; onChange: (v: View) => void; className?: string }) {
  return (
    <div role="radiogroup" aria-label="Show" className={`flex h-9 shrink-0 items-center rounded-lg border border-zinc-200 bg-zinc-100/70 p-0.5 ${className}`}>
      {OPTIONS.map((o) => {
        const on = value === o.value;
        return (
          <button
            key={o.value}
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            title={`Show ${o.label.toLowerCase()}`}
            className={`flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
              on ? 'bg-surface text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-900'
            }`}
          >
            <Glyph name={o.icon} size={14} className={on ? (o.value === 'payments' ? 'text-emerald-600' : 'text-indigo-500') : ''} />
            <span className="max-[380px]:sr-only">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
