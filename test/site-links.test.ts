import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker';
import { signToken } from '../src/worker/lib/crypto';
import { cleanLinks, linkUrl, MAX_LINKS, parseLinks } from '../src/shared/siteLinks';
import { d1, schemaDb } from './helpers/sqlite-d1';

const SECRET = 'test-secret-that-is-long-enough-32';
const ADMIN = { label: 'Admin', url: 'https://example.com/admin' };
let db: DatabaseSync;

const call = async (path: string, { as = 'u:ann', method = 'GET', json }: { as?: string | null; method?: string; json?: unknown } = {}) => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (as) headers.cookie = `ml_auth=${encodeURIComponent(await signToken(SECRET, `${as}.0.${Date.now() + 60_000}`))}`;
  const res = await app.fetch(
    new Request(`https://a.example.com${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }),
    { DB: d1(db), SESSION_SECRET: SECRET, ASSETS: {}, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' } as any,
    { waitUntil() {}, passThroughOnException() {} } as any,
  );
  return { status: res.status, body: (await res.json()) as any };
};
const put = (site: string, links: unknown, as: string | null = 'u:ann') => call(`/api/sites/${site}/links`, { as, method: 'PUT', json: { links } });

beforeEach(() => {
  db = schemaDb();
  for (const id of ['ann', 'bob']) {
    db.prepare("INSERT INTO users (id, google_sub, email, created_at, plan_status) VALUES (?, ?, ?, 0, 'active')").run(id, id, `${id}@example.com`);
    db.prepare('INSERT INTO sites (id, name, domain, api_key, created_at, owner_id, share_token) VALUES (?, ?, ?, ?, 0, ?, ?)').run(
      `${id}site`, id, 'example.com', `key-${id}`, id, id.repeat(8),
    );
  }
});

describe('link addresses', () => {
  it.each([
    ['https://example.com/admin?a=1#b', 'https://example.com/admin?a=1#b'],
    [' example.com/admin ', 'https://example.com/admin'],
    ['http://localhost:3000/admin', 'http://localhost:3000/admin'],
    ['localhost:3000', 'https://localhost:3000/'],
    ['javascript:alert(1)', null],
    ['javascript://example.com/%0aalert(1)', null],
    ['data:text/html,hi', null],
    ['ftp://example.com', null],
    ['mailto:me@example.com', null],
    ['https://me:secret@example.com', null],
    ['not a link', null],
    ['', null],
  ])('%s becomes %s', (typed, url) => expect(linkUrl(typed)).toBe(url));

  it('refuses unnamed, too many and malformed links', () => {
    for (const bad of [null, 'x', [null], [{ url: ADMIN.url }], [{ label: ' ', url: ADMIN.url }], [{ label: 'x'.repeat(41), url: ADMIN.url }], Array(MAX_LINKS + 1).fill(ADMIN)])
      expect(cleanLinks(bad)).toHaveProperty('error');
  });

  it('survives a broken stored value', () => {
    for (const stored of [null, undefined, '', '{', '{}']) expect(parseLinks(stored)).toEqual([]);
  });
});

describe('saving links', () => {
  it('keeps them in order, on that site only, until they are removed', async () => {
    const website = { label: 'Website', url: 'example.com' };
    const saved = [ADMIN, { label: 'Website', url: 'https://example.com/' }];
    expect(await put('annsite', [ADMIN, website])).toEqual({ status: 200, body: { links: saved } });
    expect((await call('/api/sites')).body[0].links).toEqual(saved);
    expect((await call('/api/sites/bobsite', { as: 'u:bob' })).body.links).toEqual([]);
    // Saving the settings page leaves them alone.
    expect((await call('/api/sites/annsite', { method: 'PATCH', json: { name: 'New' } })).body.links).toEqual(saved);
    expect((await call('/api/sites/annsite')).body.links).toEqual(saved);
    await put('annsite', []);
    expect((await call('/api/sites/annsite')).body.links).toEqual([]);
  });

  it('changes nothing when one link is wrong', async () => {
    await put('annsite', [ADMIN]);
    expect((await put('annsite', [{ label: 'Bad', url: 'javascript:alert(1)' }])).status).toBe(400);
    expect((await call('/api/sites/annsite', { method: 'PUT' })).status).toBe(404);
    expect((await call('/api/sites/annsite/links', { method: 'PUT' })).status).toBe(400);
    expect((await call('/api/sites/annsite')).body.links).toEqual([ADMIN]);
  });

  it('is only for the owner of the site', async () => {
    expect((await put('bobsite', [ADMIN])).status).toBe(404);
    expect((await put('annsite', [ADMIN], null)).status).toBe(401);
  });

  it('never shows them on the public dashboard', async () => {
    await put('annsite', [ADMIN]);
    const r = await call(`/api/share/${'ann'.repeat(8)}/site`, { as: null });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('admin');
    expect(r.body).not.toHaveProperty('links');
  });
});
