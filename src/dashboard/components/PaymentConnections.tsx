import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PROVIDER_NAMES, stripeKeyLink, type PaymentProvider } from '../../shared/connections';
import { currencyDecimals } from '../../shared/currency';
import { navigate } from '../App';
import { api, ApiError, type PaymentConnection, type Site } from '../lib/api';
import { fmtAgo, fmtMoney, fmtNumber } from '../lib/format';
import { CopyField } from './Copy';
import { Glyph } from './Glyph';
import { ProviderLogo } from './PaymentsView';

const ORDER: PaymentProvider[] = ['stripe', 'revenuecat', 'polar', 'paypal'];

/**
 * Settings → Payment analytics: connect a provider with a read-only API key. Minilytics imports its payment history,
 * keeps it in sync every hour and shows MRR and subscriptions on the dashboard's Payments view.
 */
export function PaymentConnections({ site }: { site: Site }) {
  const [conns, setConns] = useState<PaymentConnection[] | null>(null);
  const [tab, setTab] = useState<PaymentProvider>('stripe');
  const ref = useRef<HTMLElement>(null);
  const load = () =>
    api<PaymentConnection[]>(`/api/sites/${site.id}/payment-connections`).then((list) => {
      setConns(list);
      return list;
    });
  useEffect(() => {
    load().then((list) => list[0] && setTab((t) => (list.some((c) => c.provider === t) ? t : list[0].provider)));
    // Arriving from the dashboard's "Connect a provider": bring this section into view.
    if (window.location.hash === '#payment-apis') setTimeout(() => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  }, [site.id]);
  const conn = conns?.find((c) => c.provider === tab);

  return (
    <section id="payment-apis" ref={ref} className="card scroll-mt-6 p-6">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-lg font-semibold">Payment analytics</h2>
        <button className="shrink-0 text-sm font-medium text-stone-500 hover:text-ink" onClick={() => navigate(`/site/${site.id}?view=payments`)}>
          View payments →
        </button>
      </div>
      <p className="mt-1 text-sm text-stone-500">
        Connect your payment provider with a read-only API key. Minilytics imports your past payments, syncs new ones every hour, and shows revenue,
        refunds, MRR and subscriptions on the dashboard's <b>Payments</b> view.
      </p>
      <div className="mb-5 mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {ORDER.map((p) => {
          const on = conns?.some((c) => c.provider === p);
          return (
            <button
              key={p}
              onClick={() => setTab(p)}
              aria-pressed={tab === p}
              className={`relative flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-medium transition ${
                tab === p ? 'border-ink bg-stone-50 ring-1 ring-ink' : 'border-stone-200 text-stone-600 hover:bg-stone-50'
              }`}
            >
              <ProviderLogo provider={p} size={18} />
              <span className="truncate">{PROVIDER_NAMES[p]}</span>
              {on && <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-emerald-500" title="Connected" />}
            </button>
          );
        })}
      </div>
      {!conns && <div className="h-32 animate-pulse rounded-xl bg-stone-100/70" />}
      {conns && (
        <ProviderPanel key={`${tab}:${conn ? 'on' : 'off'}`} site={site} provider={tab} conn={conn ?? null} reload={load} />
      )}
    </section>
  );
}

function ProviderPanel({ site, provider, conn, reload }: { site: Site; provider: PaymentProvider; conn: PaymentConnection | null; reload: () => Promise<unknown> }) {
  const [replacing, setReplacing] = useState(false);
  const sync = useSync(site, provider, reload);
  // A connection made a moment ago (or given a new key) starts importing straight away; one left half-imported carries on.
  const autostarted = useRef(false);
  const pending = !!conn && (conn.syncing || !conn.imported) && !conn.last_error;
  useEffect(() => {
    if (pending && !autostarted.current) {
      autostarted.current = true;
      sync.run();
    }
    if (!pending) autostarted.current = false;
  }, [pending]);

  if (conn && !replacing) {
    return (
      <div className="space-y-4">
        <Connected conn={conn} site={site} sync={sync} onReplace={() => setReplacing(true)} onRemoved={reload} />
        {provider === 'revenuecat' && <RevenueCatWebhook conn={conn} />}
      </div>
    );
  }
  return (
    <ConnectForm
      site={site}
      provider={provider}
      onCancel={conn ? () => setReplacing(false) : undefined}
      onConnected={async () => {
        await reload();
        setReplacing(false);
      }}
    />
  );
}

/** Runs sync steps until the pass is done, counting what came in. */
export function useSync(site: Site, provider: PaymentProvider, reload: () => Promise<unknown>) {
  const [running, setRunning] = useState(false);
  const [count, setCount] = useState(0);
  const [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  async function run() {
    if (running) return;
    setRunning(true);
    setError('');
    setCount(0);
    let total = 0;
    try {
      // A long history takes many pages; the scheduled sync finishes it if this page is closed.
      for (let i = 0; i < 2000 && alive.current; i++) {
        const r = await api<{ done: boolean; processed: number; error?: string }>(`/api/sites/${site.id}/payment-connections/${provider}/sync`, { method: 'POST' });
        total += r.processed;
        if (alive.current) setCount(total);
        if (r.error) {
          setError(r.error);
          break;
        }
        if (r.done) break;
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (alive.current) {
        setRunning(false);
        await reload();
      }
    }
  }
  return { running, count, error, run };
}

function Connected({ conn, site, sync, onReplace, onRemoved }: {
  conn: PaymentConnection;
  site: Site;
  sync: ReturnType<typeof useSync>;
  onReplace: () => void;
  onRemoved: () => Promise<unknown>;
}) {
  const m = conn.metrics;
  const fmt = (minor: number) => fmtMoney(minor, m!.currency, currencyDecimals(m!.currency));
  const error = sync.error || (!sync.running && conn.last_error);
  return (
    <div className="rounded-xl border border-stone-200 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <ProviderLogo provider={conn.provider} size={28} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{conn.account ?? PROVIDER_NAMES[conn.provider]}</p>
          <p className="text-sm text-stone-500" role="status">
            {sync.running ? (
              <>
                <span className="mr-1.5 inline-block h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                {conn.imported ? 'Syncing' : 'Importing your payment history'}… {sync.count ? `${fmtNumber(sync.count)} payment${sync.count === 1 ? '' : 's'} so far` : ''}
              </>
            ) : conn.provider === 'revenuecat' ? (
              <>Metrics {conn.synced_at ? `updated ${fmtAgo(Date.now() - conn.synced_at)} ago` : 'connected'} · purchases arrive by webhook</>
            ) : conn.synced_at ? (
              <>
                ✓ {conn.imported ? 'Synced' : 'Import in progress, last page'} {fmtAgo(Date.now() - conn.synced_at)} ago
                {conn.imported && ' · syncs every hour'}
              </>
            ) : (
              'Connected'
            )}
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn" onClick={sync.run} disabled={sync.running}>
            {sync.running ? 'Syncing…' : 'Sync now'}
          </button>
          <button className="btn" onClick={onReplace} disabled={sync.running}>
            Change key
          </button>
          <button
            className="btn border-red-200 text-red-600"
            disabled={sync.running}
            onClick={async () => {
              if (!confirm(`Disconnect ${PROVIDER_NAMES[conn.provider]}? The saved key is deleted. Payments already imported stay.`)) return;
              await api(`/api/sites/${site.id}/payment-connections/${conn.provider}`, { method: 'DELETE' });
              await onRemoved();
            }}
          >
            Disconnect
          </button>
        </div>
      </div>
      {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {m && (m.mrr != null || m.activeSubscriptions != null || m.trials != null) && (
        <dl className="mt-4 grid grid-cols-3 gap-3 border-t border-stone-100 pt-4 text-sm">
          {m.mrr != null && <Stat label="MRR" value={fmt(m.mrr)} />}
          {m.activeSubscriptions != null && <Stat label="Active subscriptions" value={fmtNumber(m.activeSubscriptions)} />}
          {m.trials != null && <Stat label="Trials" value={fmtNumber(m.trials)} />}
        </dl>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-stone-500">{label}</dt>
      <dd className="font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function RevenueCatWebhook({ conn }: { conn: PaymentConnection }) {
  return (
    <details className="rounded-xl border border-stone-200 p-4 text-sm" open={!conn.synced_at || undefined}>
      <summary className="cursor-pointer font-medium">Send purchases to Minilytics (webhook)</summary>
      <p className="mt-2 text-stone-500">
        RevenueCat's API reports totals only. To chart each purchase, renewal and refund, add a webhook in RevenueCat →{' '}
        <b>Project settings → Integrations → Webhooks → + Add new configuration</b>, with:
      </p>
      <div className="mt-3 space-y-3">
        <div>
          <p className="label">Webhook URL</p>
          <CopyField value={conn.webhook_url ?? ''} />
        </div>
        <div>
          <p className="label">Authorization header value</p>
          <CopyField value={conn.webhook_token ?? ''} />
        </div>
        <p className="text-stone-500">
          Environment: <b>Production</b>, events: <b>All events</b>. Selling on the web too? Set the subscriber attribute <code>ml_visitor_id</code> to the{' '}
          <code>ml_vid</code> cookie and purchases are credited to the visit that brought the buyer.
        </p>
      </div>
    </details>
  );
}

// ---------------------------------------------------------------- connect forms

interface Guide {
  /** Where the key is made. */
  link: string;
  linkLabel: string;
  steps: ReactNode[];
  fields: { name: string; label: string; placeholder: string; secret?: boolean; optional?: boolean; hint?: ReactNode }[];
  sandbox?: string;
  note?: ReactNode;
}

function guide(provider: PaymentProvider, site: Site): Guide {
  switch (provider) {
    case 'stripe':
      return {
        link: stripeKeyLink(`Minilytics (${site.domain})`),
        linkLabel: 'Create the key in Stripe',
        steps: [
          <>
            Click the button. Stripe opens <b>Create restricted key</b> with the name filled in and <b>Read</b> access already chosen for Charges,
            Subscriptions, Invoices, Customers, Checkout Sessions and PaymentIntents. Nothing else is allowed, so the key can't move money or change anything.
          </>,
          <>
            Press <b>Create key</b> at the bottom, then copy the key (<code>rk_live_…</code>) and paste it here.
          </>,
        ],
        fields: [{ name: 'key', label: 'Restricted key', placeholder: 'rk_live_...', secret: true }],
        note: (
          <>
            Permissions not ticked when the page opened? In Stripe → <b>Developers → API keys → Create restricted key</b>, pick “Providing this key to another
            website”, then set the six resources above to Read. To try it in test mode first, switch Stripe to test mode before clicking.
          </>
        ),
      };
    case 'revenuecat':
      return {
        link: 'https://app.revenuecat.com/',
        linkLabel: 'Open RevenueCat',
        steps: [
          <>
            In your project, go to <b>Project settings → API keys</b> and click <b>+ New secret API key</b>.
          </>,
          <>
            Name it “Minilytics”, choose <b>V2</b>, and set <b>Charts &amp; metrics</b> to <b>Read only</b> (and <b>Project configuration</b> to Read only, so
            the project's name shows here). Leave the rest on No access.
          </>,
          <>
            Click <b>Generate</b>, copy the key (<code>sk_…</code>) and paste it below.
          </>,
        ],
        fields: [
          { name: 'key', label: 'Secret API key (V2)', placeholder: 'sk_...', secret: true },
          {
            name: 'project_id',
            label: 'Project ID',
            placeholder: 'proj1a2b3c4d',
            optional: true,
            hint: <>Only if the key can see several projects. It's in the address bar: app.revenuecat.com/projects/<b>proj…</b></>,
          },
        ],
      };
    case 'polar':
      return {
        link: 'https://polar.sh/dashboard',
        linkLabel: 'Open Polar',
        steps: [
          <>
            Open your organization, then <b>Settings → General → Developers</b> and click <b>New token</b>.
          </>,
          <>
            Name it “Minilytics”, set <b>Expiration</b> to <b>No expiration</b> (or syncing stops when it expires), and tick only{' '}
            <code>orders:read</code>, <code>metrics:read</code> and <code>organizations:read</code>.
          </>,
          <>
            Click <b>Create</b>, copy the token (<code>polar_oat_…</code>) and paste it here.
          </>,
        ],
        fields: [{ name: 'token', label: 'Organization access token', placeholder: 'polar_oat_...', secret: true }],
        sandbox: 'The token is from Polar Sandbox',
        note: <>Only want some products counted for {site.name}? List them under Connect payments → Polar above; the sync follows that list.</>,
      };
    case 'paypal':
      return {
        link: 'https://developer.paypal.com/dashboard/applications/live',
        linkLabel: 'Open PayPal apps',
        steps: [
          <>
            Sign in with your PayPal business account. Under <b>Apps &amp; Credentials</b> (Live), click <b>Create App</b>, name it “Minilytics” and pick{' '}
            <b>Merchant</b>.
          </>,
          <>
            Open the app, find <b>Features</b> (scroll down), tick <b>Transaction search</b> and save. It's the only feature Minilytics uses, and it's
            read-only.
          </>,
          <>
            Copy the <b>Client ID</b> and <b>Secret</b> from the top of the app page and paste them below.
          </>,
        ],
        fields: [
          { name: 'client_id', label: 'Client ID', placeholder: 'AXy...' },
          { name: 'secret', label: 'Secret', placeholder: 'EL1...', secret: true },
        ],
        sandbox: 'These are Sandbox credentials',
        note: <>PayPal takes up to 3 hours to list a new transaction, so recent payments show up on the next syncs. History goes back 3 years.</>,
      };
  }
}

function ConnectForm({ site, provider, onConnected, onCancel }: { site: Site; provider: PaymentProvider; onConnected: () => void; onCancel?: () => void }) {
  const g = guide(provider, site);
  const [values, setValues] = useState<Record<string, string>>({});
  const [sandbox, setSandbox] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(null);
  const ready = g.fields.every((f) => f.optional || values[f.name]?.trim());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api(`/api/sites/${site.id}/payment-connections/${provider}`, { method: 'POST', json: { ...values, sandbox } });
      onConnected();
    } catch (err) {
      setError((err as Error).message);
      const list = err instanceof ApiError ? (err.data.projects as { id: string; name: string }[] | undefined) : undefined;
      if (list?.length) setProjects(list);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <ol className="space-y-4 text-sm">
        {g.steps.map((s, i) => (
          <li key={i} className="flex gap-3">
            <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-100 text-xs font-semibold text-stone-600">{i + 1}</span>
            <div className="min-w-0 flex-1 space-y-2">
              <p>{s}</p>
              {i === 0 && (
                <a className="btn-dark inline-flex" href={g.link} target="_blank" rel="noopener noreferrer">
                  <ProviderLogo provider={provider} size={16} /> {g.linkLabel} <Glyph name="arrowUpRight" size={14} />
                </a>
              )}
            </div>
          </li>
        ))}
      </ol>
      <div className="mt-5 space-y-3 border-t border-stone-100 pt-5">
        {g.fields.map((f) =>
          f.name === 'project_id' && projects ? (
            <div key={f.name}>
              <label className="label" htmlFor={`pc-${f.name}`}>Project</label>
              <select id={`pc-${f.name}`} className="input" value={values.project_id ?? ''} onChange={(e) => setValues({ ...values, project_id: e.target.value })}>
                <option value="">Choose the project for {site.name}</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div key={f.name}>
              <label className="label" htmlFor={`pc-${f.name}`}>
                {f.label} {f.optional && <span className="font-normal text-stone-400">(optional)</span>}
              </label>
              <input
                id={`pc-${f.name}`}
                className="input font-mono"
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                spellCheck={false}
                placeholder={f.placeholder}
                value={values[f.name] ?? ''}
                onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
              />
              {f.hint && <p className="mt-1 text-xs text-stone-500">{f.hint}</p>}
            </div>
          ),
        )}
        {g.sandbox && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={sandbox} onChange={(e) => setSandbox(e.target.checked)} /> {g.sandbox}
          </label>
        )}
        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn-dark" disabled={busy || !ready}>
            {busy ? 'Checking the key…' : `Connect ${PROVIDER_NAMES[provider]}`}
          </button>
          {onCancel && (
            <button type="button" className="btn" onClick={onCancel}>
              Cancel
            </button>
          )}
          <span className="flex items-center gap-1.5 text-xs text-stone-500">
            <Glyph name="lock" size={13} /> Stored encrypted, only ever used to read.
          </span>
        </div>
        {g.note && <p className="text-xs text-stone-500">{g.note}</p>}
      </div>
    </form>
  );
}
