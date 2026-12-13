import { useEffect, useRef, useState } from 'react';
import { Bar, CartesianGrid, ComposedChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { persona } from '../../shared/names';
import { PROVIDER_NAMES, type PaymentProvider } from '../../shared/connections';
import { currencyDecimals } from '../../shared/currency';
import { navigate } from '../App';
import { qs, type PaymentRow, type PaymentsData, type PaymentTotals, type ProviderMetrics } from '../lib/api';
import { useDash } from '../lib/context';
import { bucketLabel, fmtAgo, fmtDateTime, fmtMoney, fmtNumber, fmtPaidIn } from '../lib/format';
import { useSync } from './PaymentConnections';
import type { Site } from '../lib/api';
import { useChartAnim, useCountUp } from '../lib/motion';
import { useApi } from '../lib/useApi';
import { Avatar, Favicon } from './Icons';
import { ChartSkeleton, KpiSkeleton } from './Skeleton';

/** Every provider a payment can come from, webhooks included, with the site its logo is taken from. */
const PROVIDERS: Record<string, { name: string; domain?: string }> = {
  stripe: { name: 'Stripe', domain: 'stripe.com' },
  polar: { name: 'Polar', domain: 'polar.sh' },
  paypal: { name: 'PayPal', domain: 'paypal.com' },
  revenuecat: { name: 'RevenueCat', domain: 'revenuecat.com' },
  dodo: { name: 'Dodo Payments', domain: 'dodopayments.com' },
  razorpay: { name: 'Razorpay', domain: 'razorpay.com' },
  api: { name: 'API' },
  datafast: { name: 'Imported' },
};

export function ProviderLogo({ provider, size = 16 }: { provider: string; size?: number }) {
  const p = PROVIDERS[provider];
  if (p?.domain) return <Favicon domain={p.domain} size={size} />;
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded bg-zinc-100 font-mono text-[0.625rem] text-zinc-500" style={{ width: size, height: size }}>
      {'{}'}
    </span>
  );
}

const providerName = (p: string) => PROVIDERS[p]?.name ?? p;

function Change({ cur, prev, invert = false }: { cur: number; prev: number; invert?: boolean }) {
  if (!prev) return <span className="text-xs text-stone-400">—</span>;
  const pct = (cur - prev) / Math.abs(prev);
  if (!Number.isFinite(pct)) return null;
  const up = pct >= 0;
  return (
    <span className={`text-xs ${up !== invert ? 'text-emerald-600' : 'text-red-500'}`}>
      {Math.abs(Math.round(pct * 100))}% {up ? '↑' : '↓'}
    </span>
  );
}

function CountUp({ value, fmt }: { value: number; fmt: (n: number) => string }) {
  return <>{fmt(useCountUp(value))}</>;
}

/** Revenue, refunds and customers in place of the visitor charts: what the payment providers report. */
export function PaymentsView() {
  const { base, q, reloadKey, money, shared, site } = useDash();
  // Bumped when an import running on this page brings in more payments.
  const [imported, setImported] = useState(0);
  const { data, loading, error } = useApi<PaymentsData>(`${base}/payments?${qs(q)}`, reloadKey + imported);
  // Providers still importing their history (owner only: a public link doesn't see sync state).
  const importing = shared ? [] : (data?.connections ?? []).filter((x) => (x.syncing || x.imported === false) && !x.last_error);
  const emptyPeriod = !!data && data.series.every((x) => !x.gross && !x.refunded);
  const anim = useChartAnim();
  const c = data?.current;
  const p = data?.previous;
  const g = data?.range.granularity ?? 'day';

  // MRR across the connected providers, each in its own currency until the site's is the same.
  const snapshots = (data?.connections ?? []).filter((x) => x.metrics) as { provider: PaymentProvider; metrics: ProviderMetrics }[];
  const mrr = snapshots.reduce<{ amount: number; ok: boolean }>(
    (acc, s) => (s.metrics.mrr == null ? acc : s.metrics.currency === site.currency ? { ...acc, amount: acc.amount + s.metrics.mrr } : { ...acc, ok: false }),
    { amount: 0, ok: true },
  );
  const hasMrr = snapshots.some((s) => s.metrics.mrr != null);
  const subs = snapshots.reduce((n, s) => n + (s.metrics.activeSubscriptions ?? 0), 0);

  const kpis: { key: keyof PaymentTotals; label: string; fmt: (n: number) => string; invert?: boolean; hint?: string }[] = [
    { key: 'net', label: 'Net revenue', fmt: (n) => money(n, true), hint: 'Payments minus refunds' },
    { key: 'payments', label: 'Payments', fmt: fmtNumber },
    { key: 'newCustomers', label: 'New customers', fmt: fmtNumber, hint: 'First payment from this customer' },
    { key: 'average', label: 'Avg. payment', fmt: (n) => money(n) },
    { key: 'refunded', label: 'Refunded', fmt: (n) => money(n, true), invert: true },
  ];

  if (error) return <p className="card p-6 text-sm text-red-600">Couldn't load payments: {error}</p>;

  const empty = data && !c!.payments && !c!.refunds && !data.connections.length;

  return (
    <div className="space-y-6">
      {importing.map((x) => (
        <ImportRunner key={x.provider} site={site} provider={x.provider} onProgress={() => setImported((n) => n + 1)} />
      ))}
      <div className="card overflow-hidden shadow-none">
        <div className="grid grid-cols-2 divide-y divide-zinc-100 border-b border-zinc-100 sm:grid-cols-3 sm:divide-y-0 lg:grid-cols-6 lg:divide-x lg:divide-zinc-100">
          {data && (
            <div className="px-4 py-4 sm:px-5 sm:py-5" title={hasMrr ? 'Monthly recurring revenue reported by your connected providers' : undefined}>
              <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-500">
                <span className="h-2 w-2 rounded-full bg-emerald-500" /> {hasMrr ? 'MRR' : 'Gross revenue'}
              </div>
              <div className="mt-1.5 text-2xl font-semibold leading-none tracking-tight tabular-nums text-zinc-900 sm:mt-2 sm:text-[1.75rem]">
                {hasMrr ? (mrr.ok ? <CountUp value={mrr.amount} fmt={(n) => money(n, true)} /> : <MixedMrr snapshots={snapshots} />) : <CountUp value={c!.gross} fmt={(n) => money(n, true)} />}
              </div>
              <div className="mt-2 text-xs text-zinc-500">
                {hasMrr ? `${fmtNumber(subs)} active subscription${subs === 1 ? '' : 's'}` : <Change cur={c!.gross} prev={p!.gross} />}
              </div>
            </div>
          )}
          {data &&
            kpis.map((k) => (
              <div key={k.key} className="px-4 py-4 sm:px-5 sm:py-5" title={k.hint}>
                <div className="text-xs font-medium text-zinc-500">{k.label}</div>
                <div className="mt-1.5 text-2xl font-semibold leading-none tracking-tight tabular-nums text-zinc-900 sm:mt-2 sm:text-[1.75rem]">
                  <CountUp value={c![k.key]} fmt={k.fmt} />
                </div>
                <div className="mt-2">
                  <Change cur={c![k.key]} prev={p![k.key]} invert={k.invert} />
                </div>
              </div>
            ))}
          {!data && Array.from({ length: 6 }, (_, i) => <KpiSkeleton key={i} />)}
        </div>

        <div className={`relative h-[22rem] px-2 pb-4 pt-5 transition-opacity duration-300 sm:px-5 ${loading && data ? 'opacity-50' : ''}`}>
          {!data && <ChartSkeleton />}
          {emptyPeriod && (
            <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1 px-6 text-center">
              <p className="font-medium text-zinc-700">No payments in this period</p>
              <p className="text-sm text-zinc-500">
                {data!.lastPaymentAt
                  ? `The last one was ${fmtAgo(Date.now() - data!.lastPaymentAt)} ago (${new Date(data!.lastPaymentAt).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric', timeZone: site.timezone })}). Pick a longer period to see it.`
                  : importing.length
                    ? 'Your history is still importing.'
                    : 'Payments show up here as soon as one comes in.'}
              </p>
            </div>
          )}
          {data && (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={data.series.map((s) => ({ ...s, fresh: s.gross - s.renewals, refundBar: -s.refunded }))} stackOffset="sign" margin={{ top: 10, right: 5, left: 0, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="rgb(var(--zinc-100))" strokeDasharray="3 3" />
                <XAxis dataKey="bucket" tickFormatter={(b) => bucketLabel(b, g)} tick={{ fill: 'rgb(var(--zinc-500))', fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={28} />
                <YAxis tick={{ fill: 'rgb(var(--zinc-500))', fontSize: 11 }} axisLine={false} tickLine={false} width={56} tickFormatter={(v) => money(v, true)} hide={emptyPeriod} />
                <ReferenceLine y={0} stroke="rgb(var(--zinc-200))" />
                <Tooltip
                  cursor={{ fill: 'rgba(16, 185, 129, 0.05)' }}
                  animationDuration={220}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const d = payload[0].payload as PaymentsData['series'][number];
                    return (
                      <div className="card min-w-[200px] rounded-xl border-zinc-200 bg-surface/95 px-3.5 py-2.5 text-xs shadow-lg backdrop-blur">
                        <div className="mb-2 font-semibold text-zinc-900">{bucketLabel(d.bucket, g, true)}</div>
                        <Row color="bg-emerald-500" label="New sales" value={money(d.gross - d.renewals)} />
                        <Row color="bg-emerald-300" label="Renewals" value={money(d.renewals)} />
                        {d.refunded > 0 && <Row color="bg-red-400" label="Refunds" value={`−${money(d.refunded)}`} />}
                        <div className="mt-1.5 border-t border-zinc-100 pt-1.5">
                          <Row color="bg-transparent" label={`Net · ${d.payments} payment${d.payments === 1 ? '' : 's'}`} value={money(d.net)} />
                        </div>
                      </div>
                    );
                  }}
                />
                <Bar dataKey="fresh" stackId="m" fill="#10b981" maxBarSize={32} {...anim.bar} />
                <Bar dataKey="renewals" stackId="m" fill="#6ee7b7" radius={[3, 3, 0, 0]} maxBarSize={32} {...anim.bar} />
                <Bar dataKey="refundBar" stackId="m" fill="#f87171" radius={[0, 0, 3, 3]} maxBarSize={32} {...anim.bar} />
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>
        {data && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-100 px-5 py-3 text-xs text-zinc-500">
            <Legend color="bg-emerald-500" label="New sales" />
            <Legend color="bg-emerald-300" label="Renewals" />
            <Legend color="bg-red-400" label="Refunds" />
            {c!.gross > 0 && (
              <span className="ml-auto" title="Payments linked to the visit that brought the buyer">
                {Math.round((c!.attributed / c!.gross) * 100)}% of revenue traced to a traffic source
              </span>
            )}
          </div>
        )}
      </div>

      {empty && !shared && (
        <div className="card flex flex-col items-start gap-3 p-6 sm:flex-row sm:items-center">
          <div className="flex -space-x-1.5">
            {(['stripe', 'revenuecat', 'polar', 'paypal'] as const).map((x) => (
              <span key={x} className="rounded-md ring-2 ring-surface">
                <ProviderLogo provider={x} size={24} />
              </span>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-medium">No payments yet</p>
            <p className="text-sm text-stone-500">Connect Stripe, RevenueCat, Polar or PayPal with an API key to import your payments and subscription metrics.</p>
          </div>
          <button className="btn-dark shrink-0" onClick={() => navigate(`/site/${site.id}/settings#payment-apis`)}>
            Connect a provider
          </button>
        </div>
      )}

      {snapshots.length > 0 && <Subscriptions snapshots={snapshots} />}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Breakdown title="By provider" rows={data?.providers} label={(l) => (
          <span className="flex items-center gap-2"><ProviderLogo provider={l} /> {providerName(l)}</span>
        )} />
        <Breakdown title="Top products" rows={data?.products} empty="Products show up for providers that report them." label={(l) => <span className="truncate font-mono text-xs">{l}</span>} />
      </div>

      <RecentPayments rows={data?.recent} />
    </div>
  );
}

/**
 * A provider still importing its payment history: carried on from this page (a page of payments at a time) so it
 * doesn't wait for the background sync, with the dashboard refreshing as payments come in.
 */
function ImportRunner({ site, provider, onProgress }: { site: Site; provider: PaymentProvider; onProgress: () => void }) {
  const sync = useSync(site, provider, async () => onProgress());
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    sync.run();
  }, []);
  // Refresh the figures every few hundred payments, so the chart fills in while it imports.
  const shown = useRef(0);
  useEffect(() => {
    if (sync.count - shown.current >= 100) {
      shown.current = sync.count;
      onProgress();
    }
  }, [sync.count]);
  if (!sync.running && !sync.error) return null;
  return (
    <div role="status" className={`flex items-center gap-3 rounded-xl border px-4 py-3 text-sm ${sync.error ? 'border-red-200 bg-red-50 text-red-700' : 'border-emerald-200 bg-emerald-50/60 text-emerald-900'}`}>
      <ProviderLogo provider={provider} size={18} />
      {sync.error ? (
        <span className="min-w-0 flex-1">{PROVIDER_NAMES[provider]}: {sync.error}</span>
      ) : (
        <>
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500" />
          <span className="min-w-0 flex-1">
            Importing your {PROVIDER_NAMES[provider]} payment history{sync.count ? ` · ${fmtNumber(sync.count)} so far` : '…'}. It also carries on in the background if you leave.
          </span>
        </>
      )}
    </div>
  );
}

function MixedMrr({ snapshots }: { snapshots: { metrics: ProviderMetrics }[] }) {
  const parts = snapshots.filter((s) => s.metrics.mrr != null).map((s) => fmtMoney(s.metrics.mrr!, s.metrics.currency, currencyDecimals(s.metrics.currency), true));
  return <span className="text-xl">{parts.join(' + ')}</span>;
}

/** Each connected provider's subscription snapshot (MRR, active subscriptions, trials, and RevenueCat's other figures). */
function Subscriptions({ snapshots }: { snapshots: { provider: PaymentProvider; metrics: ProviderMetrics }[] }) {
  const { site } = useDash();
  return (
    <div className="card shadow-none">
      <div className="flex items-baseline justify-between border-b border-zinc-100 px-5 py-4">
        <h3 className="font-semibold">Subscriptions</h3>
        <span className="text-xs text-zinc-400">Live from your providers · updated hourly</span>
      </div>
      <div className="divide-y divide-zinc-100">
        {snapshots.map(({ provider, metrics: m }) => {
          const fmt = (minor: number) => fmtMoney(minor, m.currency, currencyDecimals(m.currency));
          const items: [string, string][] = [];
          if (m.mrr != null) items.push(['MRR', fmt(m.mrr)]);
          if (m.activeSubscriptions != null) items.push(['Active subscriptions', fmtNumber(m.activeSubscriptions)]);
          if (m.trials != null) items.push(['Trials', fmtNumber(m.trials)]);
          for (const x of m.extra ?? []) {
            const isMoney = /^[$€£¥₹]|^[A-Z]{3}$/.test(x.unit) || /revenue/i.test(x.id);
            const value = isMoney ? fmtMoney(Math.round(x.value * 10 ** currencyDecimals(m.currency)), m.currency, currencyDecimals(m.currency)) : fmtNumber(x.value);
            items.push([`${x.name}${x.period === 'P28D' ? ' (28 days)' : ''}`, value]);
          }
          return (
            <div key={provider} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center">
              <div className="flex w-40 shrink-0 items-center gap-2 text-sm font-medium">
                <ProviderLogo provider={provider} size={18} /> {PROVIDER_NAMES[provider]}
              </div>
              <dl className="grid flex-1 grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
                {items.map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-xs text-zinc-500">{k}</dt>
                    <dd className="font-semibold tabular-nums">{v}</dd>
                  </div>
                ))}
                {!items.length && <p className="col-span-full text-sm text-zinc-400">No subscription figures from this key.</p>}
              </dl>
              {m.currency !== site.currency && <span className="text-xs text-zinc-400">in {m.currency}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Breakdown({ title, rows, label, empty = 'Nothing in this period.' }: {
  title: string;
  rows?: { label: string; revenue: number; payments: number }[];
  label: (l: string) => React.ReactNode;
  empty?: string;
}) {
  const { money } = useDash();
  const max = Math.max(1, ...(rows ?? []).map((r) => r.revenue));
  return (
    <div className="card shadow-none">
      <div className="flex items-baseline justify-between border-b border-zinc-100 px-5 py-4">
        <h3 className="font-semibold">{title}</h3>
        <span className="text-xs text-zinc-400">Revenue</span>
      </div>
      <div className="space-y-1 p-3">
        {!rows && Array.from({ length: 3 }, (_, i) => <div key={i} className="h-9 animate-pulse rounded-lg bg-zinc-100/70" />)}
        {rows?.length === 0 && <p className="px-2 py-6 text-center text-sm text-zinc-400">{empty}</p>}
        {rows?.map((r) => (
          <div key={r.label} className="relative flex items-center justify-between gap-3 overflow-hidden rounded-lg px-3 py-2 text-sm">
            <span className="absolute inset-y-0 left-0 rounded-lg bg-emerald-50" style={{ width: `${Math.max(0, (r.revenue / max) * 100)}%` }} aria-hidden />
            <span className="relative min-w-0 truncate">{label(r.label)}</span>
            <span className="relative shrink-0 tabular-nums text-zinc-500">
              {fmtNumber(r.payments)} · <span className="font-semibold text-ink">{money(r.revenue)}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function RecentPayments({ rows }: { rows?: PaymentRow[] }) {
  const { money, site, openVisitor, shared } = useDash();
  return (
    <div className="card shadow-none">
      <div className="flex items-baseline justify-between border-b border-zinc-100 px-5 py-4">
        <h3 className="font-semibold">Latest payments</h3>
        <span className="text-xs text-zinc-400">{site.timezone}</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-left text-sm">
          <thead>
            <tr className="text-xs text-zinc-400">
              <th scope="col" className="px-5 py-2.5 font-medium">Customer</th>
              <th scope="col" className="py-2.5 pr-4 font-medium">Provider</th>
              <th scope="col" className="py-2.5 pr-4 font-medium">Date</th>
              <th scope="col" className="py-2.5 pr-5 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {!rows && (
              <tr>
                <td colSpan={4} className="px-5 py-6">
                  <div className="h-24 animate-pulse rounded-lg bg-zinc-100/70" />
                </td>
              </tr>
            )}
            {rows?.length === 0 && (
              <tr>
                <td colSpan={4} className="px-5 py-8 text-center text-zinc-400">No payments in this period.</td>
              </tr>
            )}
            {rows?.map((r) => {
              const key = r.visitor_id ?? r.id;
              const who = shared ? persona(key).name : (r.name ?? r.email ?? (r.visitor_id ? persona(r.visitor_id).name : 'Unknown buyer'));
              const paidIn = fmtPaidIn(r);
              return (
                <tr key={r.id} className="border-t border-zinc-100">
                  <td className="px-5 py-2.5">
                    <button
                      className="flex min-w-0 items-center gap-2.5 text-left disabled:cursor-default"
                      disabled={!r.visitor_id || shared}
                      onClick={() => r.visitor_id && openVisitor(r.visitor_id)}
                      title={r.visitor_id && !shared ? 'Open the visitor’s journey' : undefined}
                    >
                      <Avatar id={key} size={24} />
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{who}</span>
                        {!shared && r.email && r.name && <span className="block truncate text-xs text-zinc-400">{r.email}</span>}
                      </span>
                    </button>
                  </td>
                  <td className="py-2.5 pr-4">
                    <span className="flex items-center gap-2 whitespace-nowrap">
                      <ProviderLogo provider={r.provider} /> {providerName(r.provider)}
                    </span>
                  </td>
                  <td className="whitespace-nowrap py-2.5 pr-4 text-zinc-500">{fmtDateTime(r.ts, site.timezone)}</td>
                  <td className="whitespace-nowrap py-2.5 pr-5 text-right tabular-nums">
                    {r.kind === 'refund' ? (
                      <span className="font-semibold text-red-500" title="Refund">−{money(Math.abs(r.amount))}</span>
                    ) : (
                      <span className="font-semibold text-emerald-600">{money(r.amount)}</span>
                    )}
                    {!!r.renewal && r.kind === 'payment' && <span className="ml-2 rounded bg-zinc-100 px-1.5 py-0.5 text-[0.625rem] font-medium text-zinc-500">Renewal</span>}
                    {paidIn && <span className="block text-xs text-zinc-400">paid {paidIn}</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Row({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-6 py-0.5">
      <span className="flex items-center gap-2 text-stone-500">
        <span className={`h-2.5 w-2.5 rounded-sm ${color}`} />
        {label}
      </span>
      <span className="font-medium">{value}</span>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`h-2.5 w-2.5 rounded-sm ${color}`} /> {label}
    </span>
  );
}
