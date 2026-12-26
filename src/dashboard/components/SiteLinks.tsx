import { useState } from 'react';
import { createPortal } from 'react-dom';
import { LINK_LABEL_MAX, LINK_URL_MAX, MAX_LINKS, type SiteLink } from '../../shared/siteLinks';
import { api } from '../lib/api';
import { useDash } from '../lib/context';
import { Glyph } from './Glyph';
import { Modal } from './Modal';

/** The owner's link buttons on the right of the toolbar, and the button to add or edit them. */
export function SiteLinks({ onChanged }: { onChanged: () => void }) {
  const { site } = useDash();
  const [editing, setEditing] = useState(false);
  const links = site.links ?? [];
  return (
    <>
      {links.map((l, i) => (
        <a key={i} className="btn h-9 max-w-[12rem] px-3" href={l.url} target="_blank" rel="noopener noreferrer" title={l.url}>
          <span className="truncate">{l.label}</span>
          <Glyph name="arrowUpRight" size={13} className="text-zinc-400" />
        </a>
      ))}
      {links.length ? (
        <button className="btn h-9 w-9 px-0 text-zinc-600" onClick={() => setEditing(true)} aria-label="Edit links" title="Edit links">
          <Glyph name="pencil" />
        </button>
      ) : (
        <button className="btn h-9 px-3" onClick={() => setEditing(true)} title="Add a button that opens your admin panel, website or any other page">
          + Link
        </button>
      )}
      {/* Outside the toolbar: its backdrop blur would make the modal's full-screen layer only as big as the bar. */}
      {editing && createPortal(<LinksModal links={links} onClose={() => setEditing(false)} onSaved={onChanged} />, document.body)}
    </>
  );
}

type Row = SiteLink & { id: number };
let nextId = 0;
const row = (l: SiteLink = { label: '', url: '' }): Row => ({ ...l, id: nextId++ });

function LinksModal({ links, onClose, onSaved }: { links: SiteLink[]; onClose: () => void; onSaved: () => void }) {
  const { site } = useDash();
  const [rows, setRows] = useState<Row[]>(() => (links.length ? links.map(row) : [row()]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (id: number, change: Partial<SiteLink>) => {
    setError(null);
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...change } : r)));
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // A row left completely empty is one that wasn't needed after all.
      const filled = rows.filter((r) => r.label.trim() || r.url.trim());
      await api(`/api/sites/${site.id}/links`, { method: 'PUT', json: { links: filled.map(({ label, url }) => ({ label, url })) } });
      onSaved();
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="Links" width="max-w-lg">
      <form onSubmit={save} className="space-y-3">
        <p className="text-xs text-zinc-500">Buttons shown at the top right of this dashboard. Only you see them: they're never on a public dashboard.</p>
        {rows.map((r, i) => (
          <div key={r.id} className="flex items-center gap-2">
            <input
              className="input w-2/5"
              aria-label={`Name of link ${i + 1}`}
              placeholder={i ? 'Website' : 'Admin'}
              maxLength={LINK_LABEL_MAX}
              value={r.label}
              onChange={(e) => set(r.id, { label: e.target.value })}
              autoFocus={!r.label && i === rows.length - 1}
            />
            <input
              className="input min-w-0 flex-1"
              aria-label={`Address of link ${i + 1}`}
              placeholder={i ? `https://${site.domain}` : `https://${site.domain}/admin`}
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={LINK_URL_MAX}
              value={r.url}
              onChange={(e) => set(r.id, { url: e.target.value })}
            />
            <button
              type="button"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-red-500"
              onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}
              aria-label={`Remove link ${i + 1}`}
              title="Remove"
            >
              <Glyph name="x" />
            </button>
          </div>
        ))}
        {rows.length < MAX_LINKS && (
          <button type="button" className="btn" onClick={() => setRows((rs) => [...rs, row()])}>
            <Glyph name="plus" size={13} /> Add {rows.length ? 'another' : 'a link'}
          </button>
        )}
        {error && <p className="text-xs text-red-600" role="alert">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
