/** A button at the top right of the dashboard that opens one of the owner's own pages (admin panel, live website, docs...). */
export interface SiteLink {
  label: string;
  url: string;
}

export const MAX_LINKS = 10;
export const LINK_LABEL_MAX = 40;
export const LINK_URL_MAX = 1000;

/** A full http(s) URL from what was typed; "example.com/admin" gets https://. null when it isn't one. */
export function linkUrl(input: string): string | null {
  const typed = input.trim();
  if (!typed || /\s/.test(typed)) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
    // A password in the address would sit in plain sight, and "mailto:me@example.com" also parses as one.
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    return u.href.length <= LINK_URL_MAX ? u.href : null;
  } catch {
    return null;
  }
}

/** Checks a whole list of links as sent by the dashboard. */
export function cleanLinks(input: unknown): { links: SiteLink[] } | { error: string } {
  if (!Array.isArray(input)) return { error: 'Send the links as a list' };
  if (input.length > MAX_LINKS) return { error: `A site can have at most ${MAX_LINKS} links` };
  const links: SiteLink[] = [];
  for (const l of input) {
    const label = typeof l?.label === 'string' ? l.label.trim() : '';
    if (!label) return { error: 'Every link needs a name' };
    if (label.length > LINK_LABEL_MAX) return { error: `Link names can have at most ${LINK_LABEL_MAX} characters` };
    const url = typeof l.url === 'string' ? linkUrl(l.url) : null;
    if (!url) return { error: `"${label}" needs a web address like https://example.com/admin` };
    links.push({ label, url });
  }
  return { links };
}

/** The links as stored on the site row. */
export function parseLinks(stored: string | null | undefined): SiteLink[] {
  if (!stored) return [];
  try {
    const links = JSON.parse(stored);
    return Array.isArray(links) ? links : [];
  } catch {
    return [];
  }
}
