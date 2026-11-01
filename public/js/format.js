// Small text helpers with no dependence on the page, so they can be unit tested.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

export const tildify = (p) => String(p).replace(/^\/Users\/[^/]+/, '~');

// Keeps the end of a long path, since that's the part that tells apps apart.
export const shortPath = (p) => {
  const t = tildify(p);
  return t.length <= 36 ? t : `…/${t.split('/').slice(-2).join('/')}`;
};

export function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export const memory = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
export const portUrl = (p) => `http://localhost:${Number(p)}`;
export const portLink = (p) => `<a href="${portUrl(p)}" target="_blank" rel="noopener noreferrer" title="Open in a new tab">:${Number(p)} ↗</a>`;
export const busyAttr = (on) => (on ? 'disabled' : '');
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
