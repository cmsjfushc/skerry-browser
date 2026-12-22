// Remembers how long this person wants their logins kept after they leave Skerry, and when
// they were last here. It is on disk so it still works after the engine was switched off.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CHOICES = [0, 15, 60, 1440];

export class Away {
  /** @param {number} minute  length of a minute in ms, shorter in the tests */
  constructor(dataDir, minute = 60_000) {
    this.file = path.join(dataDir, 'away.json');
    this.minute = minute;
    this.minutes = null;    // null until someone chooses. 0 means never clear.
    this.seen = 0;          // 0 means nothing is waiting to be cleared
    try {
      const { minutes, seen } = JSON.parse(readFileSync(this.file, 'utf8'));
      if (CHOICES.includes(minutes)) this.minutes = minutes;
      if (Number.isFinite(seen)) this.seen = seen;
    } catch { /* nothing chosen yet */ }
  }

  choose(minutes) {
    if (!CHOICES.includes(minutes)) throw new Error('Unknown auto-clear time.');
    this.minutes = minutes;
    this.here();
  }
  here() { this.seen = Date.now(); this.save(); }
  cleared() { this.seen = 0; this.save(); }

  /** Milliseconds until the data should be cleared, or null for never. */
  left() { return this.minutes && this.seen ? Math.max(0, this.seen + this.minutes * this.minute - Date.now()) : null; }

  save() {
    if (this.minutes === null) return;
    writeFileSync(`${this.file}.new`, JSON.stringify({ minutes: this.minutes, seen: this.seen }), { mode: 0o600 });
    renameSync(`${this.file}.new`, this.file);
  }
}
