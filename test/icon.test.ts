import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/worker';
import { signToken } from '../src/worker/lib/crypto';
import { dataIcon, findIcon, iconLinks } from '../src/worker/icon';
import { d1, schemaDb } from './helpers/sqlite-d1';

const text = (b?: Uint8Array | null) => new TextDecoder().decode(b ?? undefined);
const png = () => new Response('png', { headers: { 'content-type': 'image/png' } });
const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });

/** The whole internet, by URL. Anything else doesn't answer. */
function web(pages: Record<string, () => Response>) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    if (!pages[url]) throw new TypeError('fetch failed');
    return pages[url]();
  });
  return asked;
}
afterEach(() => vi.unstubAllGlobals());

describe('icons named by a page', () => {
  it('lists the best first, with full addresses', () => {
    expect(
      iconLinks(
        `<link rel="stylesheet" href="/a.css"><link rel="apple-touch-icon" href="/apple.png"><link sizes=16x16 rel=icon href=/16.png>
         <LINK REL="shortcut icon" HREF="fav.ico?a=1&amp;b=2"><link rel="icon" sizes="32x32" href="//cdn.example.com/32.png"><link rel='icon' href='/i.svg'>
         <link rel="mask-icon" href="/mask.svg"><link rel="icon" href="javascript:alert(1)">`,
        'https://example.com/en/',
      ),
    ).toEqual(['https://example.com/i.svg', 'https://cdn.example.com/32.png', 'https://example.com/en/fav.ico?a=1&b=2', 'https://example.com/apple.png', 'https://example.com/16.png']);
  });

  it('reads an emoji icon written into the page', () => {
    const [url] = iconLinks(`<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22><text>🎯</text></svg>">`, 'https://example.com/');
    expect(dataIcon(url)?.type).toBe('image/svg+xml');
    expect(text(dataIcon(url)?.body)).toBe('<svg xmlns="http://www.w3.org/2000/svg"><text>🎯</text></svg>');
    expect(text(dataIcon('data:image/png;base64,aGk=')?.body)).toBe('hi');
    for (const bad of ['data:text/html,<script>', 'data:image/png;base64,***', 'data:image/svg+xml,%', 'data:image/png,']) expect(dataIcon(bad)).toBeNull();
  });

  it('is quick on a page made to be slow', () => {
    const start = Date.now();
    iconLinks('<link "'.repeat(18_000), 'https://example.com/');
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('finding the icon', () => {
  it('skips one that is missing or is really a page', async () => {
    web({
      'https://example.com/': () => html('<link rel="icon" href="/a.svg"><link rel="icon" href="/b.png">'),
      'https://example.com/a.svg': () => html('home page'),
      'https://example.com/b.png': png,
    });
    expect(await findIcon('example.com')).toMatchObject({ type: 'image/png' });
  });

  it('falls back to /favicon.ico, whatever type it is served as', async () => {
    web({ 'https://example.com/': () => html('hi'), 'https://example.com/favicon.ico': () => new Response(new Uint8Array([0, 0, 1, 0, 9]), { headers: { 'content-type': 'application/octet-stream' } }) });
    expect((await findIcon('example.com'))?.type).toBe('image/x-icon');
  });

  it('tries www when the bare domain does not answer', async () => {
    web({ 'https://www.example.com/': () => html(''), 'https://www.example.com/favicon.ico': png });
    expect((await findIcon('example.com'))?.type).toBe('image/png');
  });

  it('gives up on huge files and sites without an icon', async () => {
    web({ 'https://example.com/': () => html(''), 'https://example.com/favicon.ico': () => new Response(new Uint8Array(300 * 1024), { headers: { 'content-type': 'image/png' } }) });
    expect(await findIcon('example.com')).toBeNull();
    web({});
    expect(await findIcon('example.com')).toBeNull();
  });
});

it('is served to the owner only, unable to run scripts', async () => {
  const db = schemaDb();
  db.prepare("INSERT INTO sites (id, name, domain, api_key, created_at) VALUES ('s1', 'S', 'example.com', 'k', 0)").run();
  const asked = web({ 'https://example.com/': () => html('<link rel=icon href=/i.svg>'), 'https://example.com/i.svg': () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }) });
  const secret = 'test-secret-that-is-long-enough-32';
  const get = (headers: Record<string, string>) =>
    app.fetch(new Request('https://a.example.com/api/sites/s1/icon', { headers }), { DB: d1(db), SESSION_SECRET: secret, ASSETS: {} } as any, { waitUntil() {}, passThroughOnException() {} } as any);
  expect((await get({})).status).toBe(401);
  expect(asked).toEqual([]);
  const res = await get({ cookie: `ml_auth=${encodeURIComponent(await signToken(secret, `admin.0.${Date.now() + 60_000}`))}` });
  expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([200, 'image/svg+xml', 'private, max-age=604800']);
  expect(res.headers.get('content-security-policy')).toContain('sandbox');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
});
