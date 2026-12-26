import { useState } from 'react';

type Props = { site: { id: string; name: string; domain: string }; size?: number; /** Public dashboard: nobody is signed in to ask for the site's own icon. */ shared?: boolean };

/** The first source that had an icon, per website, so it isn't searched for again on every page. */
const known = new Map<string, number>();

/**
 * The icon of one of the owner's websites: Google's icon service, else the site's own icon (worker/icon.ts), else the
 * first letter of its name.
 */
export function SiteIcon(props: Props) {
  // Starts over when another website, or a new domain, takes its place.
  return <Icon key={props.site.domain} {...props} />;
}

function Icon({ site, size = 18, shared = false }: Props) {
  const sources = [`https://www.google.com/s2/favicons?domain=${encodeURIComponent(site.domain)}&sz=64`];
  // The domain is only there so the browser doesn't reuse the old icon after it changes.
  if (!shared) sources.push(`/api/sites/${site.id}/icon?d=${encodeURIComponent(site.domain)}`);
  const [at, setAt] = useState(() => known.get(site.domain) ?? 0);
  const [loaded, setLoaded] = useState(false);
  const next = () => {
    known.set(site.domain, at + 1);
    setAt(at + 1);
  };

  if (at >= sources.length) {
    return (
      <span
        className="inline-flex shrink-0 items-center justify-center rounded bg-zinc-200 font-semibold leading-none text-zinc-700"
        style={{ width: size, height: size, fontSize: size * 0.6 }}
        aria-hidden
      >
        {([...site.name.trim()][0] ?? '?').toUpperCase()}
      </span>
    );
  }
  return (
    <img
      key={at}
      src={sources[at]}
      width={size}
      height={size}
      className="shrink-0 rounded object-contain"
      // Hidden until it's known to be the real one, so the globe below never flashes.
      style={{ width: size, height: size, visibility: loaded ? undefined : 'hidden' }}
      alt=""
      loading="lazy"
      // For a website it doesn't know, Google sends a 16px globe, which counts as loaded. Asked for 64px, real icons are bigger.
      onLoad={(e) => (at === 0 && e.currentTarget.naturalWidth <= 16 ? next() : setLoaded(true))}
      onError={next}
    />
  );
}
