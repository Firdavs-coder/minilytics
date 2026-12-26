import type { Context } from 'hono';
import type { AppEnv } from './env';

/**
 * A site's own icon, read from its home page. The dashboard asks for it when Google's icon service doesn't know the
 * site (new sites, subdomains, icons written into the page), see SiteIcon.tsx.
 */

const MAX_PAGE = 128 * 1024;
const MAX_ICON = 256 * 1024;
const TIMEOUT_MS = 5000;
/** How many of the icons a page lists are tried before giving up. */
const TRIES = 3;

export interface Icon {
  type: string;
  body: Uint8Array<ArrayBuffer>;
}

/** At most `max` bytes of a response; null when there's more and `whole` is needed. */
async function read(res: Response, max: number, whole: boolean): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  if (size > max) {
    await reader.cancel().catch(() => {});
    if (whole) return null;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return all.subarray(0, max);
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#39': "'", '#34': '"', '#x27': "'" };

function attributes(tag: string) {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    out[m[1].toLowerCase()] ??= (m[2] ?? m[3] ?? m[4]).replace(/&(#?\w+);/g, (all, e) => ENTITIES[e.toLowerCase()] ?? all);
  }
  return out;
}

/** The icons a page lists, best first for showing at about 20px on any screen, as absolute (or data:) URLs. */
export function iconLinks(html: string, pageUrl: string): string[] {
  const found: { url: string; score: number }[] = [];
  // Quoted values are skipped whole: an icon written into the page as SVG has ">" in its address.
  const start = /<link\s/gi;
  const rest = /(?:"[^"]*"|'[^']*'|[^'">])*>/y;
  while (start.exec(html)) {
    rest.lastIndex = start.lastIndex;
    const tag = rest.exec(html)?.[0];
    // Never closed, so neither is anything after it: looking again from every later tag could take seconds.
    if (tag === undefined) break;
    start.lastIndex = rest.lastIndex;
    const a = attributes(tag);
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/);
    const apple = rel.some((r) => r.startsWith('apple-touch-icon'));
    if (!a.href || !(apple || rel.includes('icon'))) continue;
    let url: URL;
    try {
      url = new URL(a.href.trim(), pageUrl);
    } catch {
      continue;
    }
    if (!/^(https?|data):$/.test(url.protocol)) continue;
    const size = Math.max(0, ...[...(a.sizes ?? '').matchAll(/(\d+)x\d+/gi)].map((m) => +m[1]));
    const svg = a.type === 'image/svg+xml' || /^data:image\/svg|\.svg$/i.test(url.protocol === 'data:' ? url.href.slice(0, 20) : url.pathname);
    // Apple's have a filled background, so they come after an icon made for tabs; a tiny one is the last choice.
    const score = svg ? 5 : apple ? 2 : size >= 32 && size <= 256 ? 4 : size && size < 32 ? 1 : 3;
    found.push({ url: url.href, score });
  }
  return [...new Set(found.sort((a, b) => b.score - a.score).map((f) => f.url))];
}

/** An icon written into the page itself (data: URL), often an emoji in a small SVG. */
export function dataIcon(url: string): Icon | null {
  const m = /^data:(image\/[\w.+-]+)((?:;[^,;]*)*),([\s\S]*)$/i.exec(url);
  if (!m || m[3].length > MAX_ICON) return null;
  try {
    const text = decodeURIComponent(m[3]);
    const body = /;base64/i.test(m[2]) ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0)) : new TextEncoder().encode(text);
    return body.length ? { type: m[1].toLowerCase(), body } : null;
  } catch {
    return null;
  }
}

const get = (url: string, accept: string) =>
  fetch(url, { headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; Minilytics icon)' }, signal: AbortSignal.timeout(TIMEOUT_MS) });

async function fetchIcon(url: string): Promise<Icon | null> {
  if (url.startsWith('data:')) return dataIcon(url);
  try {
    const res = await get(url, 'image/*');
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    // Many sites answer any missing file with their home page, so the answer has to be an image.
    const ico = !type || type === 'application/octet-stream';
    if (!res.ok || !(type.startsWith('image/') || ico)) {
      await res.body?.cancel();
      return null;
    }
    const body = await read(res, MAX_ICON, true);
    if (!body?.length) return null;
    if (ico) return body[0] === 0 && body[1] === 0 && body[2] === 1 && body[3] === 0 ? { type: 'image/x-icon', body } : null;
    return { type, body };
  } catch {
    return null;
  }
}

/** The icon of a website, or null when it has none or can't be reached. */
export async function findIcon(domain: string): Promise<Icon | null> {
  for (const host of [domain, `www.${domain}`]) {
    let page = `https://${host}/`;
    let links: string[] = [];
    try {
      const res = await get(page, 'text/html');
      page = res.url || page;
      if (res.ok) links = iconLinks(new TextDecoder().decode((await read(res, MAX_PAGE, false))!), page);
      else await res.body?.cancel();
    } catch {
      continue; // doesn't answer: some sites only exist with www
    }
    // Browsers look here when the page names no icon.
    for (const url of new Set([...links.slice(0, TRIES), new URL('/favicon.ico', page).href])) {
      const icon = await fetchIcon(url);
      if (icon) return icon;
    }
    return null;
  }
  return null;
}

export async function siteIcon(c: Context<AppEnv>) {
  const icon = await findIcon(c.get('site').domain);
  if (!icon) {
    c.header('Cache-Control', 'private, max-age=3600');
    return c.json({ error: 'This website has no icon' }, 404);
  }
  return c.body(icon.body, 200, {
    'Content-Type': icon.type,
    'Cache-Control': 'private, max-age=604800',
    // Someone else's file on the dashboard's address: opened on its own, an SVG must not be able to run scripts here.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  });
}
