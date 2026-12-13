import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env, Site } from '../src/worker/env';
import { connect, PROVIDERS, readPaypalTransaction, readRevenueCatEvent, syncStep } from '../src/worker/connections';
import { decryptSecret, encryptSecret } from '../src/worker/lib/crypto';
import { ctxFor, paymentsOverview } from '../src/worker/stats';
import { stripeKeyLink } from '../src/shared/connections';

/** The real schema, applied in migration order to an in-memory SQLite, behind a D1 stand-in. */
function d1() {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (sql: string, params: any[] = []): any => ({
    bind: (...p: any[]) => stmt(sql, p),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => (db.prepare(sql).run(...params), { success: true }),
    _exec: () => {
      const s = db.prepare(sql);
      return /^\s*(SELECT|WITH)/i.test(sql) ? { results: s.all(...params) } : (s.run(...params), { results: [] });
    },
  });
  return { db, D1: { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s._exec()) } as unknown as D1Database };
}

const site: Site = { id: 's1', name: 'One', domain: 'one.dev', timezone: 'UTC', currency: 'USD', api_key: 'k', dodo_webhook_secret: null, created_at: 0 };
const SECRET = 'a-long-random-session-secret-for-tests';

afterEach(() => vi.unstubAllGlobals());

describe('stored credentials', () => {
  it('round-trip, and stay unreadable under another secret', async () => {
    const sealed = await encryptSecret(SECRET, '{"key":"rk_live_abc"}');
    expect(sealed).not.toContain('rk_live');
    expect(await decryptSecret(SECRET, sealed)).toBe('{"key":"rk_live_abc"}');
    expect(await decryptSecret('another-secret', sealed)).toBeNull();
    expect(await decryptSecret(SECRET, 'garbage')).toBeNull();
  });
});

describe('Stripe key link', () => {
  it('opens the create form with read-only permissions', () => {
    const u = new URL(stripeKeyLink('Minilytics (one.dev)'));
    expect(u.origin + u.pathname).toBe('https://dashboard.stripe.com/apikeys/create');
    expect(u.searchParams.get('name')).toBe('Minilytics (one.dev)');
    const perms = u.searchParams.getAll('permissions[]');
    expect(perms).toContain('rak_charge_read');
    expect(perms.every((p) => p.endsWith('_read'))).toBe(true);
  });
  it('only accepts secret or restricted keys', () => {
    expect(() => PROVIDERS.stripe.parse({ key: 'pk_live_1234567890abc' })).toThrow(/restricted key/);
    expect(PROVIDERS.stripe.parse({ key: ' rk_live_1234567890abc ' })).toEqual({ key: 'rk_live_1234567890abc' });
  });
});

describe('PayPal transactions', () => {
  const tx = (code: string, value: string, extra: Record<string, unknown> = {}) => ({
    transaction_info: {
      transaction_id: 'TX1', transaction_event_code: code, transaction_status: 'S',
      transaction_initiation_date: '2026-11-02T10:00:00+0000', transaction_amount: { currency_code: 'EUR', value }, ...extra,
    },
    payer_info: { account_id: 'PAYER1', email_address: 'Jane@Acme.com', payer_name: { alternate_full_name: 'Jane Doe' } },
  });
  it('reads money received as a payment, in minor units', () => {
    expect(readPaypalTransaction(tx('T0006', '19.99'))).toMatchObject({
      id: 'paypal:TX1', kind: 'payment', amount: 1999, currency: 'EUR', email: 'jane@acme.com', name: 'Jane Doe', customerId: 'PAYER1',
    });
  });
  it('reads refunds, and links a custom_id to the visit', () => {
    expect(readPaypalTransaction(tx('T1107', '-5.00', { paypal_reference_id: 'TX0' }))).toMatchObject({ kind: 'refund', amount: -500, refundOf: 'TX0' });
    expect(readPaypalTransaction(tx('T0006', '5.00', { custom_field: 'ml_vis123__ses456' }))).toMatchObject({ visitorId: 'vis123', sessionId: 'ses456' });
  });
  it('skips money sent, fees, and pending transactions', () => {
    expect(readPaypalTransaction(tx('T0006', '-10.00'))).toBeNull();
    expect(readPaypalTransaction(tx('T0400', '50.00'))).toBeNull();
    expect(readPaypalTransaction({ ...tx('T0006', '10.00'), transaction_info: { ...tx('T0006', '10.00').transaction_info, transaction_status: 'P' } })).toBeNull();
  });
});

describe('RevenueCat webhook events', () => {
  const ev = (type: string, price: number, extra: Record<string, unknown> = {}) => ({
    type, environment: 'PRODUCTION', transaction_id: 'T1', original_transaction_id: 'O1', app_user_id: 'u1', original_app_user_id: 'u1',
    price_in_purchased_currency: price, currency: 'GBP', purchased_at_ms: 1000, event_timestamp_ms: 2000, product_id: 'pro_monthly',
    subscriber_attributes: { $email: { value: 'A@B.co' }, ml_visitor_id: { value: 'vis123' } }, ...extra,
  });
  it('reads purchases and renewals', () => {
    expect(readRevenueCatEvent(ev('INITIAL_PURCHASE', 4.99))).toMatchObject({
      id: 'rc:T1', kind: 'payment', amount: 499, currency: 'GBP', renewal: false, email: 'a@b.co', visitorId: 'vis123', ts: 1000,
    });
    expect(readRevenueCatEvent(ev('RENEWAL', 4.99))).toMatchObject({ renewal: true });
  });
  it('reads a refund (a cancellation with a negative price)', () => {
    expect(readRevenueCatEvent(ev('CANCELLATION', -4.99))).toMatchObject({ id: 'rc:T1:refund', kind: 'refund', amount: -499, ts: 2000 });
  });
  it('ignores free trials, plain cancellations and sandbox purchases', () => {
    expect(readRevenueCatEvent(ev('INITIAL_PURCHASE', 0))).toBeNull();
    expect(readRevenueCatEvent(ev('CANCELLATION', 0))).toBeNull();
    expect(readRevenueCatEvent(ev('INITIAL_PURCHASE', 4.99, { environment: 'SANDBOX' }))).toBeNull();
  });
});

describe('payments view', () => {
  it('adds up payments, refunds and customers for the period', async () => {
    const { db, D1 } = d1();
    db.exec(`INSERT INTO sites (id, name, domain, api_key, created_at) VALUES ('s1', 'One', 'one.dev', 'k', 0)`);
    const now = Date.now();
    const pay = db.prepare(`INSERT INTO payments (id, site_id, provider, ts, amount, kind, currency, customer_id, renewal) VALUES (?, 's1', ?, ?, ?, ?, 'USD', ?, ?)`);
    pay.run('p1', 'stripe', now - 3_600_000, 3000, 'payment', 'c1', 0);
    pay.run('p2', 'stripe', now - 7_200_000, 3000, 'payment', 'c1', 1);
    pay.run('p3', 'paypal', now - 8_000_000, 1000, 'payment', 'c2', 0);
    pay.run('r1', 'paypal', now - 3_000_000, -1000, 'refund', 'c2', 0);
    pay.run('old', 'stripe', now - 90 * 86_400_000, 9999, 'payment', 'c3', 0);
    const r = await paymentsOverview(ctxFor(D1, site, { period: '7d' }));
    expect(r.current).toMatchObject({ net: 6000, gross: 7000, refunded: 1000, payments: 3, refunds: 1, renewals: 3000, customers: 2, newCustomers: 2, average: 2333 });
    expect(r.providers).toEqual([
      { label: 'stripe', revenue: 6000, payments: 2 },
      { label: 'paypal', revenue: 0, payments: 1 },
    ]);
    expect(r.recent.map((p: any) => p.id)).toEqual(['r1', 'p1', 'p2', 'p3']);
    expect(r.series.reduce((n, s) => n + s.net, 0)).toBe(6000);
  });

  it('never returns who paid on a public link', async () => {
    const { db, D1 } = d1();
    db.exec(`INSERT INTO sites (id, name, domain, api_key, created_at) VALUES ('s1', 'One', 'one.dev', 'k', 0)`);
    db.prepare(`INSERT INTO payments (id, site_id, provider, ts, amount, kind, currency, email, name, visitor_id) VALUES ('p1', 's1', 'api', ?, 100, 'payment', 'USD', 'a@b.co', 'Ann', 'v1')`).run(Date.now() - 1000);
    const r = await paymentsOverview(ctxFor(D1, site, { period: '7d' }), { shared: true });
    expect(r.recent[0]).toMatchObject({ name: null, email: null, visitor_id: null });
  });
});

describe('Stripe sync', () => {
  /** A fake Stripe API: two pages of charges, one refunded, one failed. */
  function fakeStripe() {
    const charges = [
      { id: 'ch_3', paid: true, captured: true, status: 'succeeded', amount: 2000, amount_captured: 2000, amount_refunded: 500, currency: 'usd', created: 1_700_000_300, customer: 'cus_1', invoice: null, payment_intent: 'pi_3', billing_details: { email: 'A@x.io', name: 'Ann' }, refunds: { data: [{ created: 1_700_000_400 }] }, metadata: {} },
      { id: 'ch_2', paid: false, captured: false, status: 'failed', amount: 900, currency: 'usd', created: 1_700_000_200, metadata: {} },
      { id: 'ch_1', paid: true, captured: true, status: 'succeeded', amount: 1500, amount_captured: 1500, amount_refunded: 0, currency: 'usd', created: 1_700_000_100, customer: 'cus_2', invoice: 'in_1', payment_intent: 'pi_1', billing_details: {}, metadata: { ml_visitor_id: 'vis_abcd' } },
    ];
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const url = new URL(input);
      calls.push(url.pathname + url.search);
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer rk_live_1234567890abc');
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.pathname === '/v1/account') return json({ settings: { dashboard: { display_name: 'Acme' } } });
      if (url.pathname === '/v1/subscriptions') {
        return json({ has_more: false, data: [
          { id: 'sub_1', status: 'active', items: { data: [{ quantity: 2, price: { unit_amount: 1000, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } }] } },
          { id: 'sub_2', status: 'active', items: { data: [{ quantity: 1, price: { unit_amount: 12000, currency: 'usd', recurring: { interval: 'year', interval_count: 1 } } }] } },
          { id: 'sub_3', status: 'trialing', items: { data: [] } },
        ] });
      }
      if (url.pathname === '/v1/charges') {
        const limit = Number(url.searchParams.get('limit'));
        if (limit === 1) return json({ data: charges.slice(0, 1), has_more: true });
        // Two per page, so the pass takes two steps.
        const after = url.searchParams.get('starting_after');
        const from = after ? charges.findIndex((c) => c.id === after) + 1 : 0;
        return json({ data: charges.slice(from, from + 2), has_more: from + 2 < charges.length });
      }
      return new Response('{}', { status: 404 });
    });
    return calls;
  }

  it('connects, imports every page, and stores refunds under the webhook ids', async () => {
    const { db, D1 } = d1();
    db.exec(`INSERT INTO sites (id, name, domain, api_key, created_at, currency) VALUES ('s1', 'One', 'one.dev', 'k', 0, 'USD')`);
    db.exec(`INSERT INTO visitors (site_id, id, first_seen) VALUES ('s1', 'vis_abcd', 0)`);
    const calls = fakeStripe();
    const env = { DB: D1, SESSION_SECRET: SECRET } as Env;

    const row = await connect(env, site, 'stripe', { key: 'rk_live_1234567890abc' });
    expect(row.account).toBe('Acme');
    expect(row.credentials).not.toContain('rk_live');
    // 2 × $10 monthly + $120 yearly = $30 MRR, two active, one trial.
    expect(JSON.parse(row.metrics!)).toMatchObject({ mrr: 3000, activeSubscriptions: 2, trials: 1, currency: 'USD' });

    // Page size is 20 in production; the fake serves 2 per page, so the pass needs two steps.
    expect(await syncStep(env, site, 'stripe')).toMatchObject({ done: false, processed: 1 });
    expect(await syncStep(env, site, 'stripe')).toMatchObject({ done: true, processed: 1 });
    expect(calls.some((c) => c.includes('starting_after=ch_2'))).toBe(true);

    const payments = db.prepare('SELECT id, kind, amount, ts, visitor_id, email FROM payments ORDER BY id').all();
    expect(payments).toEqual([
      { id: 'ch_3:refund', kind: 'refund', amount: -500, ts: 1_700_000_400_000, visitor_id: null, email: 'a@x.io' },
      // A subscription charge is counted by its invoice and a one-time one by its PaymentIntent, as the webhook does.
      { id: 'in_1', kind: 'payment', amount: 1500, ts: 1_700_000_100_000, visitor_id: 'vis_abcd', email: null },
      { id: 'pi_3', kind: 'payment', amount: 2000, ts: 1_700_000_300_000, visitor_id: null, email: 'a@x.io' },
    ]);
    const conn = db.prepare('SELECT sync_cursor, synced_until, last_error FROM payment_connections').get() as any;
    expect(conn.sync_cursor).toBeNull();
    expect(conn.synced_until).toBeGreaterThan(0);
    expect(conn.last_error).toBeNull();

    // Syncing again merges: nothing is counted twice.
    await syncStep(env, site, 'stripe');
    await syncStep(env, site, 'stripe');
    expect((db.prepare('SELECT COUNT(*) AS n FROM payments').get() as any).n).toBe(3);
  });

  it('keeps its place and reports a rejected key', async () => {
    const { db, D1 } = d1();
    db.exec(`INSERT INTO sites (id, name, domain, api_key, created_at, currency) VALUES ('s1', 'One', 'one.dev', 'k', 0, 'USD')`);
    fakeStripe();
    const env = { DB: D1, SESSION_SECRET: SECRET } as Env;
    await connect(env, site, 'stripe', { key: 'rk_live_1234567890abc' });
    await syncStep(env, site, 'stripe');
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
    const r = await syncStep(env, site, 'stripe');
    expect(r.error).toMatch(/rejected the key/);
    const conn = db.prepare('SELECT sync_cursor, last_error FROM payment_connections').get() as any;
    expect(JSON.parse(conn.sync_cursor).p).toEqual({ phase: 'charges', after: 'ch_2' });
    expect(conn.last_error).toMatch(/rejected/);
  });

  it('asks to reconnect when the server secret changed', async () => {
    const { db, D1 } = d1();
    db.exec(`INSERT INTO sites (id, name, domain, api_key, created_at, currency) VALUES ('s1', 'One', 'one.dev', 'k', 0, 'USD')`);
    fakeStripe();
    await connect({ DB: D1, SESSION_SECRET: SECRET } as Env, site, 'stripe', { key: 'rk_live_1234567890abc' });
    const r = await syncStep({ DB: D1, SESSION_SECRET: 'rotated' } as Env, site, 'stripe');
    expect(r.error).toMatch(/Connect again/);
  });
});
