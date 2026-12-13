import type { Context } from 'hono';
import { getSite, type AppEnv, type Env, type Site } from './env';
import { siteOwnerActive } from './auth';
import { decryptSecret, encryptSecret, passwordsMatch, randomId } from './lib/crypto';
import { recordPayment, refundMoney, stripePaymentIsElsewhere, type OriginalPayment } from './payments';
import { readOrder, storeOrder } from './polar';
import { convertMinor, getRate } from './fx';
import { POLAR_API_VERSION } from '../shared/polar';
import { currencyDecimals } from '../shared/currency';
import { PAYMENT_PROVIDERS, PROVIDER_NAMES, type PaymentProvider, type ProviderMetrics } from '../shared/connections';

/**
 * Payment providers connected with an API key. Each sync pass reads the provider's payments one page at a time
 * (a Worker request may only make so many subrequests) and stores them like the webhooks do, under the same
 * payment ids, so a payment that arrives both ways is counted once. Passes resume where the last one stopped:
 * the first imports the whole history, later ones only what changed since (with an overlap for late refunds).
 */

export type { PaymentProvider, ProviderMetrics };

const DAY = 86_400_000;
/** Each incremental pass looks back this far again, for refunds and payments that show up late (PayPal: up to 3 hours). */
const OVERLAP = 2 * DAY;
/** Rows read from a provider per sync step: with attribution, each one costs several database queries. */
const PAGE = 20;

/** An error whose message is meant for the site owner. */
export class ProviderError extends Error {
  constructor(message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

type Creds = Record<string, string | boolean>;

interface ConnRow {
  site_id: string;
  provider: PaymentProvider;
  credentials: string;
  account: string | null;
  created_at: number;
  sync_cursor: string | null;
  synced_until: number;
  synced_at: number | null;
  last_error: string | null;
  metrics: string | null;
  webhook_token: string | null;
}

interface Provider {
  /** Check the form's fields; throws ProviderError for the owner to fix. */
  parse(body: Record<string, unknown>): Creds;
  /** Call the provider once to prove the key works; may complete the credentials (e.g. RevenueCat's project). */
  verify(creds: Creds, site: Site): Promise<{ account: string; creds: Creds }>;
  /** One page of payments. `floor` 0 = full history. Returns null as the cursor when the pass is complete. */
  step(db: D1Database, site: Site, creds: Creds, cursor: any, floor: number): Promise<{ cursor: unknown | null; processed: number }>;
  /** Latest subscription snapshot, or null when the key may not read it. */
  metrics?(db: D1Database, site: Site, creds: Creds): Promise<ProviderMetrics | null>;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const obj = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null);
const tracking = (v: unknown) => (typeof v === 'string' && /^[\w-]{4,64}$/.test(v) ? v : null);

/** GET/POST to a provider with a timeout, turning HTTP failures into messages for the owner. */
async function call(provider: PaymentProvider, url: string, init: RequestInit & { forbidden?: string } = {}): Promise<any> {
  const name = PROVIDER_NAMES[provider];
  const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res) throw new ProviderError(`Couldn't reach ${name}. Try again in a moment.`);
  if (res.status === 401) throw new ProviderError(`${name} rejected the key. It may have been deleted or rolled: connect again with a new one.`);
  if (res.status === 403) throw new ProviderError(init.forbidden ?? `The key doesn't have the permissions Minilytics needs. Create it again with the permissions listed.`, { forbidden: true });
  if (res.status === 429) throw new ProviderError(`${name} is rate limiting requests. The next sync will carry on.`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ProviderError(`${name} answered ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return res.json();
}

const isForbidden = (e: unknown) => e instanceof ProviderError && e.extra?.forbidden === true;

/** Sum of amounts in several currencies, in the site's currency at today's rate (amounts with no known rate are left out). */
async function inSiteCurrency(db: D1Database, site: Site, byCurrency: Map<string, number>): Promise<number> {
  let total = 0;
  for (const [cur, amount] of byCurrency) {
    if (cur === site.currency.toUpperCase()) total += amount;
    else {
      const rate = await getRate(db, cur, site.currency, Date.now()).catch(() => null);
      if (rate) total += convertMinor(amount, cur, site.currency, rate);
    }
  }
  return Math.round(total);
}

// ---------------------------------------------------------------- Stripe

/** Pinned so a charge still names its invoice (newer versions dropped charge.invoice), which keeps the ids the webhook uses. */
const STRIPE_VERSION = '2024-06-20';

function stripe(key: string, path: string, params: Record<string, string | number | string[] | undefined> = {}, forbidden?: string) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) for (const x of Array.isArray(v) ? v : [v]) q.append(k, String(x));
  return call('stripe', `https://api.stripe.com/v1/${path}?${q}`, {
    headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': STRIPE_VERSION },
    forbidden,
  });
}

/** Record a Stripe charge (and its refunds) under the ids the Stripe webhook uses. false when it isn't this site's. */
export async function storeStripeCharge(db: D1Database, site: Site, ch: Record<string, any>, refundTs?: number): Promise<boolean> {
  if (!ch.paid || !ch.captured || ch.status !== 'succeeded') return false;
  const meta = obj(ch.metadata) ?? {};
  const visitorId = tracking(meta.ml_visitor_id) ?? tracking(meta.visitor_id);
  const customerId = text(ch.customer);
  if (await stripePaymentIsElsewhere(db, site, { taggedSite: text(meta.ml_site_id), visitorId, customerId })) return false;
  // Checkout counts a one-time payment by its PaymentIntent and a subscription payment by its invoice.
  const id = text(ch.invoice) ?? text(ch.payment_intent) ?? String(ch.id);
  const ts = (Number(ch.created) || Date.now() / 1000) * 1000;
  const currency = String(ch.currency ?? site.currency);
  await recordPayment(db, site, {
    id,
    provider: 'stripe',
    ts,
    amount: Number(ch.amount_captured ?? ch.amount) || 0,
    kind: 'payment',
    currency,
    visitorId,
    sessionId: tracking(meta.ml_session_id),
    customerId,
    email: (text(ch.billing_details?.email) ?? text(ch.receipt_email))?.toLowerCase() ?? null,
    name: text(ch.billing_details?.name),
  });
  const refunded = Math.abs(Number(ch.amount_refunded) || 0);
  if (refunded > 0) {
    const original = await db.prepare('SELECT * FROM payments WHERE site_id = ? AND id = ?').bind(site.id, id)
      .first<{ visitor_id: string | null; session_id: string | null } & OriginalPayment>();
    if (original) {
      const refundDates: number[] = (ch.refunds?.data ?? []).map((r: any) => Number(r?.created) * 1000).filter(Number.isFinite);
      const when = refundTs ?? (refundDates.length ? Math.max(...refundDates) : ts);
      const m = await refundMoney(db, site, original, refunded, currency, when);
      // Same id as the webhook's: amount_refunded is a running total, so a later partial refund replaces the row.
      await db.prepare(
        `INSERT OR REPLACE INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, name, original_amount, original_currency)
         VALUES (?, ?, 'stripe', ?, ?, 'refund', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(`${ch.id}:refund`, site.id, when, -Math.abs(m.amount), m.currency, original.visitor_id, original.session_id, customerId,
          text(ch.billing_details?.email)?.toLowerCase() ?? null, text(ch.billing_details?.name),
          m.originalAmount == null ? null : -Math.abs(m.originalAmount), m.originalCurrency)
        .run();
    }
  }
  return true;
}

const stripeProvider: Provider = {
  parse(b) {
    const key = text(b.key);
    if (!key || !/^(rk|sk)_(live|test)_[A-Za-z0-9]{10,}$/.test(key)) {
      throw new ProviderError('Paste a Stripe restricted key (it starts with rk_live_).');
    }
    return { key };
  },
  async verify(creds) {
    const key = creds.key as string;
    await stripe(key, 'charges', { limit: 1 }, 'The key needs Read access to Charges. Create it again from the link.');
    // Naming the account needs no permission on most keys; it's only a label, so a refusal is fine.
    const acct = await stripe(key, 'account').catch(() => null);
    const name = text(acct?.settings?.dashboard?.display_name) ?? text(acct?.business_profile?.name) ?? text(acct?.email) ?? 'Stripe account';
    return { account: key.includes('_test_') ? `${name} · test mode` : name, creds };
  },
  async step(db, site, creds, cursor: { phase?: 'charges' | 'refunds'; after?: string } | null, floor) {
    const key = creds.key as string;
    const phase = cursor?.phase ?? 'charges';
    const range = floor ? { 'created[gte]': Math.floor(floor / 1000) } : {};
    const page = cursor?.after ? { starting_after: cursor.after } : {};
    let processed = 0;
    if (phase === 'charges') {
      const list = await stripe(key, 'charges', { limit: PAGE, ...range, ...page, 'expand[]': 'data.refunds' });
      for (const ch of list.data ?? []) if (await storeStripeCharge(db, site, ch)) processed++;
      if (list.has_more && list.data?.length) return { cursor: { phase, after: list.data.at(-1).id }, processed };
      // The full import saw every refund on its charges; later passes also look for new refunds of older charges.
      return { cursor: floor ? { phase: 'refunds' } : null, processed };
    }
    const list = await stripe(key, 'refunds', { limit: PAGE, ...range, ...page, 'expand[]': 'data.charge' });
    for (const r of list.data ?? []) {
      if (r.status === 'succeeded' && obj(r.charge) && (await storeStripeCharge(db, site, r.charge, Number(r.created) * 1000))) processed++;
    }
    return { cursor: list.has_more && list.data?.length ? { phase, after: list.data.at(-1).id } : null, processed };
  },
  async metrics(db, site, creds) {
    const key = creds.key as string;
    const mrr = new Map<string, number>();
    let active = 0;
    let trials = 0;
    let after: string | null = null;
    // Up to 2,000 subscriptions per refresh; beyond that MRR is a lower bound.
    for (let i = 0; i < 20; i++) {
      let list: any;
      try {
        list = await stripe(key, 'subscriptions', { limit: 100, ...(after ? { starting_after: after } : {}) });
      } catch (e) {
        if (isForbidden(e)) return null;
        throw e;
      }
      for (const s of list.data ?? []) {
        if (s.status === 'trialing') trials++;
        if (s.status !== 'active' && s.status !== 'past_due') continue;
        active++;
        for (const item of s.items?.data ?? []) {
          const price = item.price ?? item.plan;
          const unit = Number(price?.unit_amount ?? price?.amount);
          const rec = price?.recurring ?? (price?.interval ? price : null);
          if (!Number.isFinite(unit) || !rec) continue;
          const every = Number(rec.interval_count) || 1;
          const perMonth = { day: 30, week: 52 / 12, month: 1, year: 1 / 12 }[rec.interval as string] ?? 0;
          const cur = String(price.currency ?? site.currency).toUpperCase();
          mrr.set(cur, (mrr.get(cur) ?? 0) + (unit * (Number(item.quantity) || 1) * perMonth) / every);
        }
      }
      if (!list.has_more || !list.data?.length) break;
      after = list.data.at(-1).id;
    }
    return { currency: site.currency, mrr: await inSiteCurrency(db, site, mrr), activeSubscriptions: active, trials, at: Date.now() };
  },
};

// ---------------------------------------------------------------- Polar

const polarBase = (creds: Creds) => (creds.sandbox ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh');
const polar = (creds: Creds, path: string, params: URLSearchParams, forbidden?: string) =>
  call('polar', `${polarBase(creds)}${path}?${params}`, {
    headers: { Authorization: `Bearer ${creds.token}`, 'Polar-Version': POLAR_API_VERSION, Accept: 'application/json' },
    forbidden,
  });

const polarProvider: Provider = {
  parse(b) {
    const token = text(b.token);
    if (!token || token.length > 1024 || /\s/.test(token)) throw new ProviderError('Paste a Polar organization access token.');
    return { token, sandbox: b.sandbox === true };
  },
  async verify(creds) {
    await polar(creds, '/v1/orders/', new URLSearchParams({ limit: '1' }), 'The token needs the orders:read scope. Create it again with the scopes listed.');
    const orgs = await polar(creds, '/v1/organizations/', new URLSearchParams({ limit: '1' })).catch(() => null);
    const org = obj(orgs?.items?.[0]);
    const currency = text(org?.default_presentment_currency)?.toUpperCase();
    return {
      account: `${text(org?.name) ?? 'Polar organization'}${creds.sandbox ? ' · sandbox' : ''}`,
      creds: { ...creds, ...(currency && /^[A-Z]{3}$/.test(currency) ? { currency } : {}) },
    };
  },
  async step(db, site, creds, cursor: { page?: number } | null, floor) {
    const page = cursor?.page ?? 1;
    // The full import walks oldest first; later passes newest first, stopping once past the floor.
    const q = new URLSearchParams({ page: String(page), limit: String(PAGE), sorting: floor ? '-created_at' : 'created_at' });
    for (const status of ['paid', 'partially_refunded', 'refunded']) q.append('status', status);
    for (const id of site.polar_product_ids?.split(',') ?? []) q.append('product_id', id);
    const data = await polar(creds, '/v1/orders/', q);
    let processed = 0;
    let oldest = Infinity;
    for (const entry of data.items ?? []) {
      const order = readOrder(entry);
      if (!order) continue;
      oldest = Math.min(oldest, order.createdAt);
      const refundedAt = Number.isFinite(order.modifiedAt) ? order.modifiedAt : order.createdAt;
      if (await storeOrder(db, site, order, { refundedAt })) processed++;
    }
    const last = Number(data.pagination?.max_page) || 1;
    const more = page < last && (data.items?.length ?? 0) > 0 && !(floor && oldest < floor);
    return { cursor: more ? { page: page + 1 } : null, processed };
  },
  async metrics(_db, site, creds) {
    const day = (t: number) => new Date(t).toISOString().slice(0, 10);
    const q = new URLSearchParams({ start_date: day(Date.now() - DAY), end_date: day(Date.now()), interval: 'day' });
    let data: any;
    try {
      data = await polar(creds, '/v1/metrics/', q);
    } catch (e) {
      if (isForbidden(e)) return null;
      throw e;
    }
    const last = obj(data.periods?.at(-1)) ?? obj(data.totals) ?? {};
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const currency = (creds.currency as string | undefined) ?? 'USD';
    const mrr = num(last.monthly_recurring_revenue);
    return {
      currency: site.currency,
      // Polar reports cents in the organization's currency.
      mrr: mrr === null ? null : await inSiteCurrency(_db, site, new Map([[currency, mrr]])),
      activeSubscriptions: num(last.active_subscriptions),
      trials: null,
      at: Date.now(),
    };
  },
};

// ---------------------------------------------------------------- PayPal

const paypalBase = (creds: Creds) => (creds.sandbox ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com');
const paypalTokens = new Map<string, { token: string; until: number; app: string | null }>();

async function paypalToken(creds: Creds) {
  const cacheKey = `${creds.sandbox ? 's' : 'l'}:${creds.client_id}`;
  const hit = paypalTokens.get(cacheKey);
  if (hit && hit.until > Date.now() + 60_000) return hit;
  const res = await fetch(`${paypalBase(creds)}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${creds.client_id}:${creds.secret}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res) throw new ProviderError("Couldn't reach PayPal. Try again in a moment.");
  if (res.status === 401 || res.status === 400) {
    throw new ProviderError(`PayPal rejected the Client ID or Secret. Check they're from the ${creds.sandbox ? 'Sandbox' : 'Live'} tab of the app.`);
  }
  if (!res.ok) throw new ProviderError(`PayPal answered ${res.status} when signing in.`);
  const j = await res.json<{ access_token: string; expires_in: number; app_id?: string }>();
  const t = { token: j.access_token, until: Date.now() + (Number(j.expires_in) || 3000) * 1000, app: text(j.app_id) };
  paypalTokens.set(cacheKey, t);
  return t;
}

const PAYPAL_NO_SEARCH = 'Turn on Transaction search for this app: Apps & Credentials → your app → Features → Transaction search, then connect again (it can take a few minutes to apply).';

async function paypalSearch(creds: Creds, from: number, to: number, page: number, size = 100) {
  const { token } = await paypalToken(creds);
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const q = new URLSearchParams({ start_date: iso(from), end_date: iso(to), fields: 'all', page_size: String(size), page: String(page) });
  return call('paypal', `${paypalBase(creds)}/v1/reporting/transactions?${q}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    forbidden: PAYPAL_NO_SEARCH,
  });
}

/** PayPal history goes back 3 years; one search covers at most 31 days. */
const PAYPAL_LOOKBACK = 3 * 365 * DAY - DAY;
const PAYPAL_WINDOW = 31 * DAY - 1000;

/** A PayPal transaction as a payment or refund, or null for anything else (transfers, fees, money sent...). */
export function readPaypalTransaction(d: Record<string, any>) {
  const info = obj(d.transaction_info);
  if (!info || info.transaction_status !== 'S') return null;
  const code = String(info.transaction_event_code ?? '');
  const value = Number(info.transaction_amount?.value);
  const currency = text(info.transaction_amount?.currency_code)?.toUpperCase();
  const ts = Date.parse(info.transaction_initiation_date ?? '');
  const id = text(info.transaction_id);
  if (!id || !currency || !Number.isFinite(value) || !Number.isFinite(ts)) return null;
  // T00xx: payments; incoming ones are credits. T11xx: refunds and reversals, debits.
  const kind = /^T00/.test(code) && value > 0 ? 'payment' : /^T11/.test(code) && value < 0 ? 'refund' : null;
  if (!kind) return null;
  const payer = obj(d.payer_info) ?? {};
  const pn = obj(payer.payer_name) ?? {};
  // A custom_id of ml_<visitor>__<session> on the order links the payment to the visit.
  const ref = /^ml_([\w-]+?)__([\w-]+)$/.exec(String(info.custom_field ?? ''));
  return {
    id: `paypal:${id}`,
    kind: kind as 'payment' | 'refund',
    ts,
    amount: Math.round(value * 10 ** currencyDecimals(currency)),
    currency,
    customerId: text(payer.account_id),
    email: text(payer.email_address)?.toLowerCase() ?? null,
    name: text(pn.alternate_full_name) ?? (([pn.given_name, pn.surname].filter(Boolean).join(' ') || null) as string | null),
    visitorId: ref?.[1] ?? null,
    sessionId: ref?.[2] ?? null,
    productId: text(d.cart_info?.item_details?.[0]?.item_code) ?? text(d.cart_info?.item_details?.[0]?.item_name),
    refundOf: kind === 'refund' ? text(info.paypal_reference_id) : null,
  };
}

const paypalProvider: Provider = {
  parse(b) {
    const client_id = text(b.client_id);
    const secret = text(b.secret);
    if (!client_id || !secret || /\s/.test(client_id + secret) || client_id.length > 256 || secret.length > 256) {
      throw new ProviderError("Paste the app's Client ID and Secret.");
    }
    return { client_id, secret, sandbox: b.sandbox === true };
  },
  async verify(creds) {
    paypalTokens.delete(`${creds.sandbox ? 's' : 'l'}:${creds.client_id}`);
    const t = await paypalToken(creds);
    await paypalSearch(creds, Date.now() - DAY, Date.now(), 1, 1);
    return { account: `PayPal${t.app ? ` ${t.app}` : ' app'}${creds.sandbox ? ' · sandbox' : ''}`, creds };
  },
  async step(db, site, creds, cursor: { start?: number; page?: number } | null, floor) {
    const now = Date.now();
    const start = cursor?.start ?? (floor || now - PAYPAL_LOOKBACK);
    const page = cursor?.page ?? 1;
    const end = Math.min(start + PAYPAL_WINDOW, now);
    const data = await paypalSearch(creds, start, end, page);
    let processed = 0;
    for (const d of data.transaction_details ?? []) {
      const t = readPaypalTransaction(d);
      if (!t) continue;
      let linked: { visitor_id: string | null; session_id: string | null } | null = null;
      if (t.refundOf) {
        linked = await db.prepare('SELECT visitor_id, session_id FROM payments WHERE site_id = ? AND id = ?')
          .bind(site.id, `paypal:${t.refundOf}`).first();
      }
      await recordPayment(db, site, {
        id: t.id,
        provider: 'paypal',
        ts: t.ts,
        amount: t.amount,
        kind: t.kind,
        currency: t.currency,
        visitorId: t.visitorId ?? linked?.visitor_id ?? null,
        sessionId: t.sessionId ?? linked?.session_id ?? null,
        customerId: t.customerId,
        email: t.email,
        name: t.name,
        productId: t.productId,
      });
      processed++;
    }
    if (page < (Number(data.total_pages) || 1)) return { cursor: { start, page: page + 1 }, processed };
    if (end >= now - 1000) return { cursor: null, processed };
    return { cursor: { start: end + 1000, page: 1 }, processed };
  },
};

// ---------------------------------------------------------------- RevenueCat

const RC = 'https://api.revenuecat.com/v2';
const rc = (creds: Creds, path: string, forbidden?: string) =>
  call('revenuecat', `${RC}${path}`, { headers: { Authorization: `Bearer ${creds.key}`, Accept: 'application/json' }, forbidden });

const revenuecatProvider: Provider = {
  parse(b) {
    const key = text(b.key);
    if (!key || !/^sk_[A-Za-z0-9]{10,}$/.test(key)) throw new ProviderError('Paste a RevenueCat V2 secret API key (it starts with sk_).');
    const project = text(b.project_id);
    if (project && !/^[\w-]{3,64}$/.test(project)) throw new ProviderError('That project ID looks wrong. Copy it from Project settings → General.');
    const creds: Creds = { key };
    if (project) creds.project_id = project;
    return creds;
  },
  async verify(creds) {
    let projects: { id: string; name: string }[] = [];
    try {
      const list = await rc(creds, '/projects?limit=100');
      projects = (list.items ?? []).map((p: any) => ({ id: String(p.id), name: String(p.name ?? p.id) }));
    } catch (e) {
      // A key without project read access still works when the project id is given.
      if (!(isForbidden(e) && creds.project_id)) throw e;
    }
    let project = creds.project_id ? projects.find((p) => p.id === creds.project_id) : projects.length === 1 ? projects[0] : undefined;
    if (!project && creds.project_id && !projects.length) project = { id: creds.project_id as string, name: 'RevenueCat project' };
    if (!project) {
      if (projects.length > 1) {
        throw new ProviderError('This key can see several projects. Pick the one for this website.', { projects });
      }
      throw new ProviderError(creds.project_id ? 'No project with that ID is visible to this key.' : 'This key cannot see any project.');
    }
    const next = { ...creds, project_id: project.id };
    await rc(next, `/projects/${project.id}/metrics/overview`, 'The key needs Read access to Charts & metrics (charts_metrics:overview:read).');
    return { account: project.name, creds: next };
  },
  // RevenueCat's API has no list of transactions; individual purchases come in through its webhook.
  async step() {
    return { cursor: null, processed: 0 };
  },
  async metrics(_db, site, creds) {
    let data: any;
    try {
      data = await rc(creds, `/projects/${creds.project_id}/metrics/overview?currency=${encodeURIComponent(site.currency)}`).catch(async (e) => {
        // Not every currency is offered: fall back to the project's default.
        if (e instanceof ProviderError && /answered 4\d\d/.test(e.message)) return rc(creds, `/projects/${creds.project_id}/metrics/overview`);
        throw e;
      });
    } catch (e) {
      if (isForbidden(e)) return null;
      throw e;
    }
    const currency = (text(data.currency) ?? site.currency).toUpperCase();
    const metrics: any[] = Array.isArray(data.metrics) ? data.metrics : [];
    const val = (id: string) => {
      const v = Number(metrics.find((m) => m.id === id)?.value);
      return Number.isFinite(v) ? v : null;
    };
    const mrrMajor = val('mrr');
    return {
      currency,
      mrr: mrrMajor === null ? null : Math.round(mrrMajor * 10 ** currencyDecimals(currency)),
      activeSubscriptions: val('active_subscriptions'),
      trials: val('active_trials'),
      extra: metrics
        .filter((m) => !['mrr', 'active_subscriptions', 'active_trials'].includes(m.id) && Number.isFinite(Number(m.value)))
        .slice(0, 8)
        .map((m) => ({ id: String(m.id), name: String(m.name ?? m.id), value: Number(m.value), unit: String(m.unit ?? ''), period: text(m.period) })),
      at: Date.now(),
    };
  },
};

export const PROVIDERS: Record<PaymentProvider, Provider> = {
  stripe: stripeProvider,
  revenuecat: revenuecatProvider,
  polar: polarProvider,
  paypal: paypalProvider,
};

export const isPaymentProvider = (p: string): p is PaymentProvider => (PAYMENT_PROVIDERS as readonly string[]).includes(p);

// ---------------------------------------------------------------- storage and sync

/** What the dashboard sees of a connection: never the credentials. */
export function publicConnection(row: ConnRow, origin?: string) {
  return {
    provider: row.provider,
    account: row.account,
    created_at: row.created_at,
    synced_at: row.synced_at,
    syncing: !!row.sync_cursor,
    imported: row.synced_until > 0,
    last_error: row.last_error,
    metrics: row.metrics ? (JSON.parse(row.metrics) as ProviderMetrics) : null,
    ...(row.provider === 'revenuecat' && origin
      ? { webhook_url: `${origin}/api/webhooks/revenuecat/${row.site_id}`, webhook_token: row.webhook_token }
      : {}),
  };
}

export async function listConnections(db: D1Database, siteId: string) {
  const r = await db.prepare('SELECT * FROM payment_connections WHERE site_id = ? ORDER BY created_at').bind(siteId).all<ConnRow>();
  return r.results;
}

async function getConnection(db: D1Database, siteId: string, provider: PaymentProvider) {
  return db.prepare('SELECT * FROM payment_connections WHERE site_id = ? AND provider = ?').bind(siteId, provider).first<ConnRow>();
}

/** Check the key with the provider, then store it encrypted. A new key starts a fresh full import (payments are merged, never doubled). */
export async function connect(env: Env, site: Site, provider: PaymentProvider, body: Record<string, unknown>) {
  const p = PROVIDERS[provider];
  const { account, creds } = await p.verify(p.parse(body), site);
  const existing = await getConnection(env.DB, site.id, provider);
  const token = provider === 'revenuecat' ? (existing?.webhook_token ?? `rcwh_${randomId(18)}`) : null;
  const sealed = await encryptSecret(env.SESSION_SECRET, JSON.stringify(creds));
  await env.DB.prepare(
    `INSERT INTO payment_connections (site_id, provider, credentials, account, created_at, webhook_token) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (site_id, provider) DO UPDATE SET credentials = excluded.credentials, account = excluded.account,
       sync_cursor = NULL, synced_until = 0, last_error = NULL, webhook_token = COALESCE(payment_connections.webhook_token, excluded.webhook_token)`,
  )
    .bind(site.id, provider, sealed, account.slice(0, 200), Date.now(), token)
    .run();
  await refreshMetrics(env, site, (await getConnection(env.DB, site.id, provider))!);
  return (await getConnection(env.DB, site.id, provider))!;
}

export async function disconnect(db: D1Database, siteId: string, provider: PaymentProvider) {
  await db.prepare('DELETE FROM payment_connections WHERE site_id = ? AND provider = ?').bind(siteId, provider).run();
}

async function credsOf(env: Env, row: ConnRow): Promise<Creds | null> {
  const plain = await decryptSecret(env.SESSION_SECRET, row.credentials);
  return plain ? (JSON.parse(plain) as Creds) : null;
}

const RECONNECT = 'The saved key can no longer be read (the server secret changed). Connect again.';
const failure = (provider: PaymentProvider, e: unknown) =>
  e instanceof ProviderError ? e.message : `Something went wrong reading from ${PROVIDER_NAMES[provider]}. The next sync will try again.`;

async function refreshMetrics(env: Env, site: Site, row: ConnRow) {
  const p = PROVIDERS[row.provider];
  if (!p.metrics) return;
  const creds = await credsOf(env, row);
  if (!creds) return;
  try {
    const m = await p.metrics(env.DB, site, creds);
    await env.DB.prepare('UPDATE payment_connections SET metrics = ? WHERE site_id = ? AND provider = ?')
      .bind(m ? JSON.stringify(m) : null, site.id, row.provider)
      .run();
  } catch (e) {
    console.error('payment metrics', row.provider, e);
  }
}

/**
 * Run one step of the connection's current sync pass (starting a pass if none is running).
 * `done` is true once the pass is complete, or when it failed (the error is saved on the connection).
 */
export async function syncStep(env: Env, site: Site, provider: PaymentProvider): Promise<{ done: boolean; processed: number; error?: string }> {
  const row = await getConnection(env.DB, site.id, provider);
  if (!row) return { done: true, processed: 0, error: 'Not connected.' };
  const creds = await credsOf(env, row);
  const db = env.DB;
  const save = (sql: string, ...args: unknown[]) => db.prepare(`UPDATE payment_connections SET ${sql} WHERE site_id = ? AND provider = ?`).bind(...args, site.id, provider).run();
  if (!creds) {
    await save('last_error = ?, sync_cursor = NULL', RECONNECT);
    return { done: true, processed: 0, error: RECONNECT };
  }
  const state = row.sync_cursor ? (JSON.parse(row.sync_cursor) as { started: number; p: unknown }) : { started: Date.now(), p: null };
  try {
    const r = await PROVIDERS[provider].step(db, site, creds, state.p, row.synced_until);
    const now = Date.now();
    if (r.cursor === null) {
      await save('sync_cursor = NULL, synced_until = ?, synced_at = ?, last_error = NULL', Math.max(1, state.started - OVERLAP), now);
      await refreshMetrics(env, site, row);
      return { done: true, processed: r.processed };
    }
    await save('sync_cursor = ?, synced_at = ?, last_error = NULL', JSON.stringify({ started: state.started, p: r.cursor }), now);
    return { done: false, processed: r.processed };
  } catch (e) {
    if (!(e instanceof ProviderError)) console.error('payment sync', provider, e);
    const error = failure(provider, e);
    // The cursor is kept, so the next sync resumes from the same page.
    await save('last_error = ?, synced_at = ?, sync_cursor = ?', error, Date.now(), JSON.stringify(state));
    return { done: true, processed: 0, error };
  }
}

/** How often the scheduled sync starts a new pass for a connection that's up to date. */
const SYNC_EVERY = 55 * 60_000;

/**
 * The cron trigger: keeps every connection current. Unfinished passes (a first import of a long history) carry on
 * a few pages at a time; finished ones start a new pass about every hour.
 */
export async function syncAllConnections(env: Env, budgetMs = 25_000) {
  const startedAt = Date.now();
  const rows = await env.DB.prepare(
    `SELECT site_id, provider FROM payment_connections
     WHERE sync_cursor IS NOT NULL OR synced_at IS NULL OR synced_at < ?
     ORDER BY COALESCE(synced_at, 0) LIMIT 25`,
  )
    .bind(startedAt - SYNC_EVERY)
    .all<{ site_id: string; provider: PaymentProvider }>();
  for (const r of rows.results) {
    if (Date.now() - startedAt > budgetMs) break;
    const site = await getSite(env.DB, r.site_id);
    // A hosted site whose plan lapsed stops recording, as it does for visits.
    if (!site || !siteOwnerActive(env, site) || !isPaymentProvider(r.provider)) continue;
    // A first import keeps going for as long as the run allows; an hourly top-up is a page or two.
    for (let i = 0; i < 200 && Date.now() - startedAt < budgetMs; i++) {
      if ((await syncStep(env, site, r.provider)).done) break;
    }
  }
}

// ---------------------------------------------------------------- RevenueCat webhook

const RC_PAYMENTS = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE']);

/** A RevenueCat webhook event as a payment or refund, or null for everything else (trials, cancellations, sandbox...). */
export function readRevenueCatEvent(e: Record<string, any>) {
  if (e.environment === 'SANDBOX') return null;
  const type = String(e.type ?? '');
  let amount = Number(e.price_in_purchased_currency);
  let currency = text(e.currency)?.toUpperCase();
  if (!Number.isFinite(amount) || !currency) [amount, currency] = [Number(e.price), 'USD'];
  if (!Number.isFinite(amount) || !/^[A-Z]{3}$/.test(currency)) return null;
  // Refunds arrive as a CANCELLATION with a negative price.
  const kind = RC_PAYMENTS.has(type) && amount > 0 ? 'payment' : type === 'CANCELLATION' && amount < 0 ? 'refund' : null;
  if (!kind) return null;
  const tx = text(e.transaction_id) ?? text(e.id);
  if (!tx) return null;
  const attrs = obj(e.subscriber_attributes) ?? {};
  const attr = (k: string) => text(obj(attrs[k])?.value);
  return {
    id: `rc:${tx}${kind === 'refund' ? ':refund' : ''}`,
    kind: kind as 'payment' | 'refund',
    ts: Number(kind === 'refund' ? e.event_timestamp_ms : (e.purchased_at_ms ?? e.event_timestamp_ms)) || Date.now(),
    amount: Math.round(amount * 10 ** currencyDecimals(currency)),
    currency,
    renewal: type === 'RENEWAL',
    customerId: text(e.original_app_user_id) ?? text(e.app_user_id),
    email: attr('$email')?.toLowerCase() ?? null,
    name: attr('$displayName'),
    visitorId: tracking(attr('ml_visitor_id')),
    sessionId: tracking(attr('ml_session_id')),
    productId: text(e.product_id),
    subscriptionId: text(e.original_transaction_id),
  };
}

/** RevenueCat webhook: POST /api/webhooks/revenuecat/:siteId with the Authorization value shown in settings. */
export async function handleRevenueCatWebhook(c: Context<AppEnv>) {
  const site = await getSite(c.env.DB, c.req.param('siteId') ?? '');
  if (!site) return c.json({ error: 'unknown site' }, 404);
  const row = await getConnection(c.env.DB, site.id, 'revenuecat');
  if (!row?.webhook_token) return c.json({ error: 'RevenueCat is not connected for this site' }, 400);
  const auth = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!(await passwordsMatch(auth, row.webhook_token))) return c.json({ error: 'invalid authorization' }, 401);
  const body = await c.req.json<{ event?: Record<string, any> }>().catch(() => null);
  const e = obj(body?.event);
  if (!e) return c.json({ error: 'invalid payload' }, 400);
  const p = readRevenueCatEvent(e);
  if (!p) return c.json({ ok: true });
  await recordPayment(c.env.DB, site, { ...p, provider: 'revenuecat' });
  return c.json({ ok: true });
}

/** Each site's MRR from its connected providers, in the site's currency (null for a site with no MRR reported). */
export async function sitesMrr(db: D1Database, siteIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!siteIds.length) return out;
  const rows: { site_id: string; metrics: string; currency: string }[] = [];
  // D1 allows 100 bound parameters per statement.
  for (let i = 0; i < siteIds.length; i += 90) {
    const ids = siteIds.slice(i, i + 90);
    const r = await db
      .prepare(
        `SELECT c.site_id, c.metrics, s.currency FROM payment_connections c JOIN sites s ON s.id = c.site_id
         WHERE c.site_id IN (${ids.map(() => '?').join(',')}) AND c.metrics IS NOT NULL`,
      )
      .bind(...ids)
      .all<{ site_id: string; metrics: string; currency: string }>();
    rows.push(...r.results);
  }
  for (const r of rows) {
    const m = JSON.parse(r.metrics) as ProviderMetrics;
    if (m.mrr == null) continue;
    let amount = m.mrr;
    if (m.currency.toUpperCase() !== r.currency.toUpperCase()) {
      const rate = await getRate(db, m.currency, r.currency, Date.now()).catch(() => null);
      if (!rate) continue;
      amount = convertMinor(amount, m.currency, r.currency, rate);
    }
    out.set(r.site_id, (out.get(r.site_id) ?? 0) + amount);
  }
  return out;
}

/** The connections' snapshots without the account names, for a public dashboard. */
export async function publicMetrics(db: D1Database, siteId: string) {
  return (await listConnections(db, siteId)).map((r) => ({ provider: r.provider, metrics: r.metrics ? (JSON.parse(r.metrics) as ProviderMetrics) : null }));
}
