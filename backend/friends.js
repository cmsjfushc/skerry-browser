// Friends, chat and screen sharing between the people of one Skerry.
// Only people who signed in with Google take part. Everything passes through this engine, so
// nobody learns anyone else's internet address. Shared screens are passed on and never saved.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const KEEP = 500;               // messages per conversation
const LATE = 700;               // ms a watcher may be behind before pictures are skipped
const clean = (s, max) => String(s ?? '').replace(/[\0-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, max);
const read = (file, other) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return other; } };

export class Friends {
  /**
   * @param {string} dataDir
   * @param {() => {id:string, name:string}[]} members   everyone who signed in with Google
   */
  constructor(dataDir, members) {
    Object.assign(this, { dir: path.join(dataDir, 'chats'), file: path.join(dataDir, 'friends.json'), members });
    /** state: asked, friends or declined. by: who asked, or who declined. */
    this.data = { ownerName: '', links: [], ...read(this.file, {}) };
    this.live = new Map();       // person -> their connection
    this.shares = new Map();     // person who shares -> { to: Set, watchers: Map, sound }
    this.recent = new Map();
  }

  // ---------- storage ----------

  write(file, data) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.new`, JSON.stringify(data), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  }
  save(change) { const data = { ...this.data, ...change }; this.write(this.file, data); this.data = data; }
  chatFile(a, b) { return path.join(this.dir, `${[a, b].sort().join('-')}.json`); }
  chat(a, b) { return read(this.chatFile(a, b), { items: [], unread: {} }); }

  // ---------- who knows whom ----------

  name(id) { return id === 'owner' ? this.data.ownerName || 'Owner' : this.members().find((m) => m.id === id)?.name || ''; }
  isMember(id) { return typeof id === 'string' && this.members().some((m) => m.id === id); }
  link(a, b) { return this.data.links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a)); }
  areFriends(a, b) { return this.link(a, b)?.state === 'friends' && this.isMember(a) && this.isMember(b); }
  setLink(a, b, state, by) {
    const old = this.link(a, b);
    this.save({ links: [...this.data.links.filter((l) => l !== old), ...(state ? [{ a, b, state, by }] : [])] });
  }

  describe(me) {
    if (!this.isMember(me)) return { t: 'friends', signedIn: false, list: [] };
    const list = this.members().filter((m) => m.id !== me).map(({ id }) => {
      const l = this.link(me, id);
      // A refused request still looks open to the one who asked.
      const state = l?.state === 'friends' ? 'friend' : !l ? 'none' : l.state === 'asked' ? (l.by === me ? 'asked' : 'asks') : (l.by === me ? 'none' : 'asked');
      const friend = state === 'friend';
      const share = friend && this.shares.get(id);
      return { id, name: this.name(id), state, online: friend && this.live.has(id), sharing: !!share && share.to.has(me), unread: friend ? this.chat(me, id).unread[me] || 0 : 0 };
    });
    return { t: 'friends', signedIn: true, me, name: this.name(me), list };
  }

  send(id, m) { const ws = this.live.get(id); if (ws?.readyState === 1) ws.send(JSON.stringify(m)); }
  refresh(...ids) { for (const id of ids.length ? ids : [...this.live.keys()]) if (this.live.has(id)) this.send(id, this.describe(id)); }

  // ---------- coming and going ----------

  joined(id, ws) {
    if (this.live.has(id) && this.live.get(id) !== ws) this.stopAll(id);
    this.live.set(id, ws);
    this.refresh();
  }
  left(id, ws) {
    if (this.live.get(id) !== ws) return;
    this.live.delete(id);
    this.stopAll(id);
    this.refresh();
  }
  /** Someone was removed from this Skerry. */
  forget(id) {
    this.stopAll(id);
    this.live.delete(id);
    for (const l of this.data.links.filter((x) => x.a === id || x.b === id)) rmSync(this.chatFile(l.a, l.b), { force: true });
    this.save({ links: this.data.links.filter((l) => l.a !== id && l.b !== id) });
    this.refresh();
  }

  // ---------- messages from a person ----------

  has(t) { return Object.hasOwn(Friends.actions, t); }
  handle(me, m) {
    if (!this.isMember(me)) return this.refresh(me);
    const id = typeof m.id === 'string' ? m.id : '';
    if (!['friendName', 'shareStop', 'shareLeave', 'shareSeen'].includes(m.t) && (id === me || !this.isMember(id))) throw new Error('That person is not here any more.');
    return Friends.actions[m.t].call(this, me, id, m);
  }
  needFriend(a, b) { if (!this.areFriends(a, b)) throw new Error('You are not friends.'); }
  slow(me, limit) {
    const times = (this.recent.get(me) || []).filter((t) => t > Date.now() - 10_000);
    if (times.length >= limit) throw new Error('That is a bit fast. Wait a few seconds.');
    this.recent.set(me, [...times, Date.now()]);
  }

  static actions = {
    friendName(me, id, { name }) { if (me === 'owner') { this.save({ ownerName: clean(name, 40) }); this.refresh(); } },
    friendAdd(me, id) {
      this.slow(me, 15);
      const l = this.link(me, id);
      if (l?.state === 'friends' || (l && l.by === me && l.state === 'asked')) return;
      if (l?.state === 'declined' && l.by !== me) return;
      this.setLink(me, id, l?.state === 'asked' ? 'friends' : 'asked', me);
      this.refresh(me, id);
    },
    friendRemove(me, id) {
      const l = this.link(me, id);
      if (!l || (l.state === 'declined' && l.by !== me)) return;
      this.unshare(me, id);
      this.unshare(id, me);
      rmSync(this.chatFile(me, id), { force: true });
      this.setLink(me, id, l.state === 'asked' && l.by !== me ? 'declined' : null, me);
      this.refresh(me, id);
    },
    chatOpen(me, id) {
      this.needFriend(me, id);
      const c = this.chat(me, id);
      if (c.unread[me]) { delete c.unread[me]; this.write(this.chatFile(me, id), c); this.refresh(me); }
      this.send(me, { t: 'chat', id, items: c.items });
    },
    chatSend(me, id, { text, seen }) {
      this.needFriend(me, id);
      if (seen) { const c = this.chat(me, id); if (c.unread[me]) { delete c.unread[me]; this.write(this.chatFile(me, id), c); } return; }
      text = clean(text, 2000);
      if (!text) return;
      this.slow(me, 15);
      const c = this.chat(me, id);
      const item = { by: me, text, at: Date.now() };
      c.items = [...c.items, item].slice(-KEEP);
      c.unread[id] = (c.unread[id] || 0) + 1;
      this.write(this.chatFile(me, id), c);
      this.send(me, { t: 'chatItem', id, item });
      this.send(id, { t: 'chatItem', id: me, item });
    },
    chatTyping(me, id) { if (this.areFriends(me, id)) this.send(id, { t: 'chatTyping', id: me }); },

    // ---------- screen sharing: the sharer sends pictures (3) and sound (4), see relay() ----------

    shareStart(me, id) {
      this.needFriend(me, id);
      if (!this.shares.has(me)) this.shares.set(me, { to: new Set(), watchers: new Map(), asked: 0, slowed: 0 });
      this.shares.get(me).to.add(id);
      this.refresh(id);
    },
    shareStop(me) { this.endShare(me); },
    shareWatch(me, id) {
      const s = this.shares.get(id);
      if (!s?.to.has(me) || !this.areFriends(me, id)) throw new Error('They stopped sharing.');
      this.leave(me);
      s.watchers.set(me, { wait: true, queue: [], sent: 0 });
      this.tellWatchers(id);
      this.askWhole(id, s, true);
    },
    shareLeave(me) { this.leave(me); },
    /** The watcher has drawn the picture made at this moment. */
    shareSeen(me, id, { at }) { for (const s of this.shares.values()) { const w = s.watchers.get(me); if (w && Number.isFinite(at)) w.queue = w.queue.filter((q) => q.at > at); } },
  };

  tellWatchers(id) { const s = this.shares.get(id); if (s) this.send(id, { t: 'shareWatchers', names: [...s.watchers.keys()].map((w) => this.name(w)) }); }
  leave(me) { for (const [id, s] of this.shares) if (s.watchers.delete(me)) this.tellWatchers(id); }
  unshare(from, to) {
    const s = this.shares.get(from);
    if (!s?.to.delete(to)) return;
    if (s.watchers.delete(to)) { this.send(to, { t: 'shareOver', id: from }); this.tellWatchers(from); }
    if (!s.to.size) { this.shares.delete(from); this.send(from, { t: 'shareEnd' }); }
  }
  endShare(me) {
    const s = this.shares.get(me);
    if (!s) return;
    this.shares.delete(me);
    for (const w of s.watchers.keys()) this.send(w, { t: 'shareOver', id: me });
    this.refresh(...s.to);
  }
  stopAll(id) { this.leave(id); this.endShare(id); }

  /** Pictures build on the one before. After a gap a watcher needs a whole one. */
  askWhole(id, s, now) {
    if (!now && Date.now() - s.asked < 500) return;
    s.asked = Date.now();
    this.send(id, { t: 'shareWhole' });
  }

  /**
   * Passes one packet on: type, flag, the moment it was made (4 bytes), then the picture or sound.
   * Nothing is queued for a slow watcher. They skip ahead instead, so sharing stays live.
   */
  relay(me, data) {
    const s = this.shares.get(me);
    if (!s || !Buffer.isBuffer(data) || data.length < 7 || data.length > 3_000_000) return;
    const type = data[0], whole = data[1] === 1, at = data.readUInt32LE(2);
    if (type !== 3 && type !== 4) return;
    if (type === 3) this.send(me, { t: 'shareGot', at });
    for (const [id, w] of s.watchers) {
      const ws = this.live.get(id);
      if (ws?.readyState !== 1) continue;
      if (type === 4) { if (ws.bufferedAmount < 500_000) ws.send(data); continue; }
      if (w.wait && !whole) { this.askWhole(me, s); continue; }
      const now = Date.now();
      const behind = w.queue.length && now - w.queue[0].time > LATE;     // sent a while ago, still not drawn
      if (ws.bufferedAmount > 1_000_000 || behind) {
        // Still give a whole picture now and then, so that a watcher who lost track gets going again.
        if (!whole || now - w.sent < 2000) {
          if (now - s.slowed > 1000) { s.slowed = now; this.send(me, { t: 'shareSlow' }); }
          w.wait = true;
          if (now - w.sent > 2000) this.askWhole(me, s);
          continue;
        }
        w.queue = [];
      }
      w.wait = false;
      w.sent = now;
      w.queue.push({ at, time: now });
      ws.send(data);
    }
  }
}
