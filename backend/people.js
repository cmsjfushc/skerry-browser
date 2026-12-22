// Who may use this engine. The owner has the main access token. Everyone the owner invites
// has a token of their own. Only a fingerprint (hash) of each token is stored.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const digest = (s) => createHash('sha256').update(String(s)).digest();
export const OWNER = { id: 'owner', name: 'Owner', owner: true };

export class People {
  constructor(dataDir, ownerToken) {
    this.file = path.join(dataDir, 'people.json');
    this.ownerHash = digest(ownerToken);
    this.guests = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [];
  }

  /** Replaces the owner's token. The old one stops working at once. */
  renewOwner(token) { this.ownerHash = digest(token); }

  find(token) {
    const given = digest(token);
    if (timingSafeEqual(given, this.ownerHash)) return OWNER;
    const guest = this.guests.find((g) => timingSafeEqual(given, Buffer.from(g.hash, 'hex')));
    return guest ? { id: guest.id, name: guest.name, owner: false } : null;
  }

  has(id) { return !!this.get(id); }
  get(id) {
    if (id === OWNER.id) return OWNER;
    const guest = this.guests.find((g) => g.id === id);
    return guest ? { id: guest.id, name: guest.name, owner: false } : null;
  }

  add(name) {
    name = String(name).replace(/[\0-\x1f]/g, '').trim().slice(0, 40);
    if (!name) throw new Error('Enter a name.');
    if (this.guests.length >= 50) throw new Error('Remove someone first. 50 people is the limit.');
    const token = randomBytes(24).toString('base64url');
    const guest = { id: randomBytes(6).toString('hex'), name, hash: digest(token).toString('hex') };
    this.save([...this.guests, guest]);
    return { id: guest.id, name, token };
  }

  remove(id) {
    if (!this.guests.some((g) => g.id === id)) return false;
    this.save(this.guests.filter((g) => g.id !== id));
    return true;
  }

  save(guests) {
    writeFileSync(`${this.file}.new`, JSON.stringify(guests, null, 2), { mode: 0o600 });
    renameSync(`${this.file}.new`, this.file);
    this.guests = guests;
  }
}
