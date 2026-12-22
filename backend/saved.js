// Each person's bookmarks and settings, so they are there on every device that person uses.
// One small file per person, in that person's own folder on the engine's computer. It goes
// nowhere else. Browsing history is never part of it.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const site = (b) => (/^(https?|skerry):/i.test(b?.url) && b.url.length < 4000 ? { url: b.url, title: text(b.title, 300) } : null);
const isPicture = (v) => typeof v === 'string' && /^data:image\/(png|jpeg|webp|gif|x-icon|svg\+xml|vnd\.microsoft\.icon)[;,]/.test(v);

const PREFS = {
  theme: 'string', search: 'string', scene: 'string', name: 'string',
  suggestions: 'boolean', saveHistory: 'boolean', restoreTabs: 'boolean', bookmarksBar: 'boolean', adBlock: 'boolean', clock: 'boolean',
};
/** Only what is known is kept, in the form that is expected. */
const CLEAN = {
  bookmarks(list) {
    if (!Array.isArray(list)) throw new Error('Bad request');
    return list.slice(0, 5000).map((b) => {
      const s = site(b);
      return s && { ...s, icon: (isPicture(b.icon) || /^https?:/.test(b.icon)) && b.icon.length < 8000 ? b.icon : '' };
    }).filter(Boolean);
  },
  prefs(given) {
    if (!given || typeof given !== 'object') throw new Error('Bad request');
    const prefs = {};
    for (const [key, type] of Object.entries(PREFS)) if (typeof given[key] === type) prefs[key] = type === 'string' ? given[key].slice(0, 100) : given[key];
    if (Array.isArray(given.shortcuts)) prefs.shortcuts = given.shortcuts.slice(0, 100).map(site).filter(Boolean);
    return prefs;
  },
  photo: (v) => (typeof v === 'string' && v.length < 3_000_000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : ''),
};

export class Saved {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'saved.json');
    this.forget(false);
    try {
      const { id, items } = JSON.parse(readFileSync(this.file, 'utf8'));
      if (typeof id === 'string' && items && typeof items === 'object') Object.assign(this, { id, items });
    } catch { /* nothing saved yet */ }
  }

  /** The number goes up with every change, so a device can tell whether it is behind. */
  describe() { return { t: 'saved', id: this.id, items: this.items }; }

  put(key, value) {
    if (!Object.hasOwn(CLEAN, key)) throw new Error('Bad request');
    const items = { ...this.items, [key]: { rev: (this.items[key]?.rev || 0) + 1, value: CLEAN[key](value) } };
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.new`, JSON.stringify({ id: this.id, items }), { mode: 0o600 });
    renameSync(`${this.file}.new`, this.file);
    this.items = items;
    return items[key].rev;
  }

  forget(onDisk = true) {
    if (onDisk) rmSync(this.file, { force: true });
    this.id = randomBytes(8).toString('hex');
    this.items = {};
  }
}
