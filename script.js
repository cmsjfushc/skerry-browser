/* Skerry Browser frontend. Plain JavaScript, no libraries, no tracking.

   Pages can be shown in two ways:
   - ENGINE:   real Chromium running on your own server (see backend/). Any website, with sound.
   - EMBEDDED: an <iframe>, used when no engine is connected. Many websites forbid this. */
'use strict';

// ===================================================================== helpers

const $ = (selector) => document.querySelector(selector);
const uid = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** Builds an element. Text is always inserted as text, so page titles can never inject HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== 'list' && key !== 'form') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
const setIcon = (button, name) => button.querySelector('use').setAttribute('href', `#i-${name}`);

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(`skerry.${key}`)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`skerry.${key}`, JSON.stringify(value)); return true; } catch { return false; }
  },
  remove(key) { try { localStorage.removeItem(`skerry.${key}`); } catch { /* storage is off */ } },
};

function toast(message) {
  const el = h('div', { className: 'toast' }, message);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 4200);
}

const fileSize = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1000)} KB`);
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

function badge(url, image, name) {
  if (image && /^data:image\//.test(image)) return h('span', { className: 'badge' }, h('img', { src: image, alt: '' }));
  const host = hostOf(url) || '?';
  let hash = 0;
  for (const c of host) hash = (hash * 31 + c.charCodeAt(0)) % 360;
  const el = h('span', { className: 'badge' }, (name || host.replace(/^[a-z]{2}\.(?=.*\.)/, ''))[0].toUpperCase());
  el.style.background = `hsl(${hash} 42% 38%)`;
  return el;
}

// ===================================================================== saved data

const SEARCH = {
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=' },
  google: { name: 'Google', url: 'https://www.google.com/search?q=' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=' },
};
const DEFAULTS = {
  theme: 'system', search: 'duckduckgo', suggestions: true, saveHistory: true, restoreTabs: true, bookmarksBar: true, adBlock: true,
  scene: 'coast', clock: true, name: '', quality: 'medium', volume: 100, muted: false, engineUrl: '', autoClear: '0', autoClearUnsent: false,
  shortcuts: [
    { title: 'My movies', url: 'skerry://movies' },
    { title: 'YouTube', url: 'https://www.youtube.com/' },
    { title: 'Wikipedia', url: 'https://en.wikipedia.org/' },
    { title: 'GitHub', url: 'https://github.com/' },
    { title: 'Reddit', url: 'https://www.reddit.com/' },
    { title: 'Archive', url: 'https://archive.org/' },
  ],
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const savedSettings = store.get('settings', {});
// Left over from versions that had Onion Mode.
delete savedSettings.onionShortcuts;
if (Array.isArray(savedSettings.shortcuts)) savedSettings.shortcuts = savedSettings.shortcuts.filter((s) => !/^https?:\/\/(www\.)?onionsearchengine\.com/.test(s.url));
const settings = { ...DEFAULTS, ...savedSettings };
if (!(settings.search in SEARCH)) settings.search = DEFAULTS.search;
if (!Array.isArray(settings.shortcuts)) settings.shortcuts = DEFAULTS.shortcuts;
const savedList = (key) => { const list = store.get(key, []); return Array.isArray(list) ? list.filter((entry) => typeof entry?.url === 'string') : []; };
let bookmarks = savedList('bookmarks');
let history = savedList('history');

// What follows a person to their other devices. The rest, such as volume, belongs to one device.
const PREFS = ['theme', 'search', 'scene', 'name', 'suggestions', 'saveHistory', 'restoreTabs', 'bookmarksBar', 'adBlock', 'clock', 'shortcuts'];

function setSetting(key, value) {
  settings[key] = value;
  // Only what was changed is saved, so new built-in choices still arrive.
  const changed = Object.fromEntries(Object.entries(settings).filter(([k, v]) => !same(v, DEFAULTS[k])));
  if (!store.set('settings', changed)) toast('This browser is not letting Skerry save settings.');
  if (PREFS.includes(key)) sync.changed('prefs');
  applySettings();
}

function applySettings() {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  sound.update();
  renderBookmarksBar();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applySettings());

function remember(tab) {
  if (tab.mode !== 'regular' || tab.blocked || !settings.saveHistory || !/^https?:/.test(tab.url)) return;
  const newest = history[0];
  if (newest?.url === tab.url) { if (tab.title) newest.title = tab.title; }
  else history.unshift({ url: tab.url, title: tab.title, time: Date.now() });
  history.length = Math.min(history.length, 3000);
  store.set('history', history);
}

// ===================================================================== the engine connection

const engine = {
  state: 'none',        // none, connecting, ready, denied, lost, elsewhere, full
  files: new Map(),
  owner: false, people: [],
  socket: null, retry: 0, timer: null, asks: new Map(),

  get ready() { return this.state === 'ready'; },

  send(t, data = {}) {
    if (this.socket?.readyState === 1 && this.ready) this.socket.send(JSON.stringify({ t, ...data }));
  },

  /** Sends a question to the engine and waits for its reply. */
  ask(t, data) {
    return new Promise((resolve) => {
      if (!this.ready) return resolve(null);
      const ask = uid();
      this.asks.set(ask, resolve);
      setTimeout(() => { if (this.asks.delete(ask)) resolve(null); }, 5000);
      this.send(t, { ...data, ask });
    });
  },
  reply(ask, value) { this.asks.get(ask)?.(value); this.asks.delete(ask); },

  token() { return sessionStorage.getItem('skerry.token') || store.get('token', ''); },

  /** google: sign in with Google instead of a token. */
  connect(url, token, google = false) {
    clearTimeout(this.timer);
    if (this.socket) { this.socket.onclose = null; this.socket.close(); }
    this.url = url.replace(/\/+$/, '');
    this.secret = token;
    this.googleGuest = false;
    this.setState('connecting');
    let socket;
    try { socket = new WebSocket(`${this.url.replace(/^http/, 'ws')}/engine`); } catch { this.setState('lost'); return; }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    setTimeout(() => { if (socket.readyState === WebSocket.CONNECTING) socket.close(); }, 15_000);   // no answer: try again
    socket.onopen = () => socket.send(JSON.stringify({ t: 'hello', token, google }));
    socket.onmessage = (e) => (typeof e.data === 'string' ? receive(JSON.parse(e.data)) : receiveBinary(e.data));
    socket.onclose = (e) => {
      this.vpn = null;
      this.google = null;
      closeModal('google');
      if (e.code === 4003) return this.setState('denied');
      if (e.code === 4000) return this.setState('elsewhere');
      if (e.code === 4008) return this.setState('full');
      this.setState('lost');
      this.timer = setTimeout(() => this.connect(url, this.secret, google), Math.min(15000, 1000 * 2 ** this.retry++));
    };
  },

  disconnect() {
    clearTimeout(this.timer);
    if (this.socket) { this.socket.onclose = null; this.socket.close(); this.socket = null; }
    sessionStorage.removeItem('skerry.token');
    store.remove('token');
    setSetting('engineUrl', '');
    this.setState('none');
  },

  setState(state) {
    this.state = state;
    if (state !== 'ready') social.offline();
    if (state !== 'ready') for (const tab of tabs) { tab.remote = false; tab.loading = false; }
    if (state === 'denied' || state === 'elsewhere') this.retry = 0;
    render();
  },
};

const engineText = () => ({
  none: 'Not connected', connecting: 'Connecting…', ready: 'Connected', denied: 'The access token was refused',
  lost: 'Connection lost. Trying again…', elsewhere: 'In use in another window', full: 'Too many people are using it right now',
}[engine.state]);

function receive(m) {
  switch (m.t) {
    case 'saved': sync.receive(m); break;
    case 'friends': case 'chat': case 'chatItem': case 'chatTyping': case 'shareWatchers': case 'shareWhole': case 'shareGot': case 'shareSlow': case 'shareEnd': case 'shareOver': social.receive(m); break;
    case 'savedOne': sync.confirmed(m); break;
    case 'welcome': {
      sync.live = false;
      engine.retry = 0;
      engine.files = new Map(m.files.map((f) => [f.id, f]));
      engine.hasSound = m.audio;
      engine.state = 'ready';
      engine.owner = m.owner;
      engine.canRenew = m.canRenew;
      engine.vpn = m.vpn || null;
      engine.adBlock = m.adBlock;
      sendAdBlock();
      if (engine.owner) { engine.send('movies'); engine.send('google'); }
      if (m.cleared) clearLocal();
      syncAutoClear(m.autoClear);
      engine.send('people');
      for (const info of m.tabs) {
        const tab = findTab(info.id) || addTab({ id: info.id, mode: info.mode, background: true });
        Object.assign(tab, info, { remote: true, view: 'web' });
      }
      closeModal('connected');
      viewport.lastSent = '';
      if (!modeTabs().length) newTab(currentMode); else showTab(currentTab());
      break;
    }
    case 'tab': {
      const tab = findTab(m.tab.id);
      if (!tab) break;
      const moved = tab.url !== m.tab.url || tab.title !== m.tab.title;
      Object.assign(tab, m.tab);
      if (moved && !tab.loading) remember(tab);
      if (tab.blocked && history[0]?.url === tab.url) { history.shift(); store.set('history', history); }
      saveTabs();
      renderTabs();
      if (tab === currentTab()) { renderToolbar(); renderNotice(tab); }
      break;
    }
    case 'opened': {
      const opener = findTab(m.tab.opener);
      const tab = addTab({ ...m.tab, remote: true, view: 'web', after: opener });
      if (opener === currentTab()) showTab(tab); else renderTabs();
      break;
    }
    case 'closed': if (findTab(m.id)) closeTab(findTab(m.id), true); break;
    case 'reset':
      for (const tab of tabs) tab.remote = false;
      if (currentTab()?.view === 'web') showHome(currentTab());
      break;
    case 'people': engine.people = m.list; drawPeople(); break;
    case 'cleared': clearLocal(); break;
    case 'vpn': vpnChanged(m); break;
    case 'movies': movies.info = m; drawMovies(); break;
    case 'movieAdded': movies.waiting.get(m.ref)?.(m); movies.waiting.delete(m.ref); break;
    case 'google': engine.google = m; if (currentTab()?.view === 'settings') renderPage(); break;
    case 'googleNeeded': googleWelcome(m.name); break;
    case 'googleCode': googleCode(m); break;
    case 'googleDone':
      closeModal('google');
      if (m.token) connectTo(engine.url, m.token, true); else toast('You are signed in with Google');
      break;
    case 'googleError': closeModal('google'); googleProblem(m.message); break;
    case 'renewed': tokenRenewed(m.token); break;
    case 'invited': showInvite(m.name, m.token); break;
    case 'wiped': engine.files.clear(); if (currentTab()?.view === 'downloads') renderPage(); toast('Cookies, cache and site logins were deleted from the engine.'); break;
    case 'download': {
      const before = engine.files.get(m.file.id);
      engine.files.set(m.file.id, m.file);
      if (!before) toast(`Downloading ${m.file.name}`);
      if (m.file.state === 'completed' && before?.state !== 'completed') toast(`${m.file.name} is ready. Open Downloads to save it.`);
      $('#downloads-button').classList.toggle('busy', [...engine.files.values()].some((f) => f.state === 'inProgress'));
      if (currentTab()?.view === 'downloads') renderPage();
      break;
    }
    case 'ticket': h('a', { href: engine.url + m.path, download: '' }).click(); break;
    case 'question': askUser(m.q); break;
    case 'uploadTicket': uploads.get(m.question)?.(m.path); uploads.delete(m.question); break;
    case 'lock': game.locked(m.id, m.on); break;
    case 'cursor': if (m.id === currentTab()?.id) $('#canvas').style.cursor = m.cursor; break;
    case 'selection': engine.reply(m.ask, m.text); break;
    case 'inspected': engine.reply(m.ask, m.info); break;
    case 'suggestions': engine.reply(m.ask, m.list); break;
    case 'found': $('#find-result').textContent = m.found ? '' : 'Not found'; break;
    case 'error': {
      const tab = findTab(m.id);
      if (!tab || !m.opening) { toast(m.message); break; }
      tab.remote = false;            // it never opened, so "Try again" starts over
      tab.loading = false;
      if (tab !== currentTab()) break;
      render();
      waitFor(m.message, true);
      break;
    }
  }
}

// ===================================================================== picture and sound

let epoch = 0;
let drawing = Promise.resolve();

function receiveBinary(buffer) {
  const [type, tag] = new Uint8Array(buffer, 0, 2);
  if (type === 3 || type === 4) return social.packet(buffer);
  if (type === 2) return sound.play(new Int16Array(buffer.slice(2)), tag);
  const jpeg = new Blob([new Uint8Array(buffer, 2)], { type: 'image/jpeg' });
  drawing = drawing.then(async () => {
    try {
      if (tag !== epoch) return;                    // a late picture of the previous tab
      const image = await createImageBitmap(jpeg);
      if (tag === epoch) {
        const canvas = $('#canvas');
        if (canvas.width !== image.width || canvas.height !== image.height) { canvas.width = image.width; canvas.height = image.height; }
        canvas.getContext('2d', { alpha: false }).drawImage(image, 0, 0);
        $('#waiting').hidden = true;
      }
      image.close();
    } catch { /* skip a damaged picture */ } finally { engine.send('shown'); }
  });
}

const sound = {
  context: null, gain: null, next: [0, 0, 0],     // regular tabs, private tabs, a friend's shared screen
  /** Browsers only allow sound after a click or key press, so this runs on the first one. */
  unlock() {
    if (!sound.context && window.AudioContext) {
      // Without this, the silent switch on an iPhone also silences web pages.
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* older iOS */ }
      sound.context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      sound.gain = sound.context.createGain();
      sound.gain.connect(sound.context.destination);
      sound.update();
    }
    // iPhones also have the state "interrupted", after a call or a locked screen.
    if (sound.context && sound.context.state !== 'running') sound.context.resume().catch(() => {});
  },
  update() {
    if (sound.gain) sound.gain.gain.value = settings.muted ? 0 : settings.volume / 100;
    setIcon($('#mute-button'), settings.muted ? 'mute' : 'sound');
    $('#mute-button').setAttribute('aria-label', settings.muted ? 'Unmute' : 'Mute');
    $('#mute-button').title = settings.muted ? 'Unmute' : 'Mute';
  },
  play(samples, channel) {
    const c = sound.context;
    if (!c || c.state !== 'running' || samples.length < 2) return;
    const frames = samples.length >> 1;
    const clip = c.createBuffer(2, frames, 48000);
    const left = clip.getChannelData(0);
    const right = clip.getChannelData(1);
    for (let i = 0; i < frames; i++) { left[i] = samples[2 * i] / 32768; right[i] = samples[2 * i + 1] / 32768; }
    let start = sound.next[channel];
    if (start < c.currentTime + 0.01) start = c.currentTime + 0.08;   // (re)build a small buffer
    if (start > c.currentTime + 0.6) return;                          // too far behind: skip ahead
    const source = c.createBufferSource();
    source.buffer = clip;
    source.connect(sound.gain);
    source.start(start);
    sound.next[channel] = start + clip.duration;
  },
};
// iPhones allow sound when a finger is lifted, other browsers already when it goes down.
for (const name of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) addEventListener(name, sound.unlock, true);

const viewport = {
  zoom: 1, lastSent: '',
  send() {
    const box = $('#screen').getBoundingClientRect();
    if (box.width < 50 || box.height < 50) return;
    // On the engine's own computer nothing has to travel, so the picture can be better.
    const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(settings.engineUrl || location.origin);
    const data = {
      width: Math.round(box.width), height: Math.round(box.height), zoom: viewport.zoom,
      dpr: 1,
      quality: local && settings.quality === 'medium' ? 'local' : settings.quality,
    };
    const key = JSON.stringify(data);
    if (key === viewport.lastSent || !engine.ready) return;
    viewport.lastSent = key;
    engine.send('view', data);
  },
};
let resizeTimer;
new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(viewport.send, 150); }).observe($('#screen'));

// ===================================================================== tabs

const tabs = [];
let currentMode = 'regular';
const current = { regular: null, private: null };   // selected tab of each mode
const MODE_NAMES = { regular: 'Skerry', private: 'Private' };

const findTab = (id) => tabs.find((t) => t.id === id);
const modeTabs = (mode = currentMode) => tabs.filter((t) => t.mode === mode);
const currentTab = () => findTab(current[currentMode]);

function addTab({ after, background, ...props }) {
  const tab = {
    id: uid(), mode: currentMode, view: 'home', url: '', title: '', icon: '', remote: false, loading: false,
    canBack: false, canForward: false, security: null, trail: [], position: -1, ...props,
  };
  const at = after ? tabs.indexOf(after) + 1 : tabs.length;
  tabs.splice(at, 0, tab);
  if (background && !current[tab.mode]) current[tab.mode] = tab.id;
  return tab;
}

function newTab(mode = currentMode, address) {
  if (mode !== currentMode) switchMode(mode, false);
  const tab = addTab({ mode });
  showTab(tab);
  if (address) go(address, tab);
  else if (!matchMedia('(pointer: coarse)').matches) focusAddress();
  return tab;
}

function switchMode(mode, open = true) {
  currentMode = mode;
  document.body.dataset.mode = mode;
  $('#mode-name').textContent = MODE_NAMES[mode];
  renderBookmarksBar();
  if (!open) return;
  if (!modeTabs().length) newTab(mode); else showTab(currentTab() || modeTabs()[0]);
}

/** The cover over the picture: busy, or stopped with a reason. */
function waitFor(text, failed = false) {
  $('#waiting').hidden = false;
  $('#waiting-text').textContent = text;
  $('#waiting .spinner').hidden = failed;
  $('#waiting-retry').hidden = !failed;
}

function showTab(tab) {
  if (!tab) return;
  if (tab.mode !== currentMode) switchMode(tab.mode, false);
  current[tab.mode] = tab.id;
  epoch = (epoch + 1) & 255;
  $('#canvas').style.cursor = 'default';
  $('#find').hidden = true;
  render();
  if (usesEngine(tab)) {
    waitFor(tab.remote ? 'Loading picture' : 'Opening page');
    viewport.send();
    engine.send('show', { id: tab.id, epoch });
    if (!tab.remote) openRemote(tab);
    focusScreen();
  } else {
    engine.send('show', { id: null, epoch });
  }
}

function closeTab(tab, byEngine = false) {
  const mates = modeTabs(tab.mode);
  const index = mates.indexOf(tab);
  tabs.splice(tabs.indexOf(tab), 1);
  tab.frame?.remove();
  if (tab.remote && !byEngine) engine.send('close', { id: tab.id });
  if (current[tab.mode] === tab.id) current[tab.mode] = (mates[index + 1] || mates[index - 1])?.id || null;
  saveTabs();
  if (tab.mode !== currentMode) return render();
  if (currentTab()) showTab(currentTab());
  else if (tab.mode === 'regular') newTab('regular');
  else switchMode('regular');
}

function removeTabs(match) {
  for (const tab of tabs.filter(match)) { tab.frame?.remove(); tabs.splice(tabs.indexOf(tab), 1); }
  for (const mode of Object.keys(current)) if (!findTab(current[mode])) current[mode] = modeTabs(mode)[0]?.id || null;
  if (currentTab()) showTab(currentTab()); else switchMode('regular');
}

function saveTabs() {
  if (!settings.restoreTabs) return store.remove('tabs');
  // Private tabs are never written to disk.
  store.set('tabs', {
    current: current.regular,
    list: modeTabs('regular').map(({ id, url, title, view }) => ({ id, url, title, view })),
  });
}

// ===================================================================== opening addresses

/** Turns what the user typed into an address or a search. */
function understand(text, mode) {
  text = text.trim();
  if (/^skerry:\/\/(home|settings|history|bookmarks|downloads|movies)$/i.test(text)) return { page: text.slice(9).toLowerCase() };
  if (/^https?:\/\//i.test(text)) { try { return { url: new URL(text).href }; } catch { /* search for it */ } }
  const looksLikeAddress = !/\s/.test(text)
    && /^(localhost|\[[\da-f:]+\]|(\d{1,3}\.){3}\d{1,3}|([\p{L}\d_-]+\.)+[\p{L}][\p{L}\d-]+)\.?(:\d+)?([/?#].*)?$/iu.test(text);
  if (looksLikeAddress) {
    const plain = /^(localhost|[\d.]+)([:/]|$)/.test(text);
    try { return { url: new URL(`${plain ? 'http' : 'https'}://${text}`).href }; } catch { /* search for it */ }
  }
  const search = SEARCH[settings.search];
  return { url: search.url + encodeURIComponent(text), search: true };
}

const usesEngine = (tab) => tab.view === 'web' && engine.ready;

async function go(text, tab = currentTab()) {
  if (!text.trim()) return;
  const target = understand(text, tab.mode);
  if (target.page) return openPage(target.page, tab);
  if (hostOf(target.url).endsWith('.onion')) return toast('Skerry does not open .onion addresses.');
  tab.url = target.url;
  tab.title = '';
  tab.icon = '';
  tab.view = 'web';
  tab.security = null;
  if (engine.ready) {
    if (tab.remote || tab !== currentTab()) openRemote(tab);
    if (tab === currentTab()) showTab(tab);            // opens it first if it is new
  } else {
    tab.trail = [...tab.trail.slice(0, tab.position + 1), target.url];
    tab.position = tab.trail.length - 1;
    embed(tab);
    if (tab === currentTab()) showTab(tab);
  }
  remember(tab);
  saveTabs();
}

function openRemote(tab) {
  tab.remote = true;
  tab.loading = true;
  tab.frame?.remove();
  tab.frame = null;
  engine.send('open', { id: tab.id, mode: tab.mode, url: tab.url });
}

function openPage(page, tab = currentTab()) {
  if (page === 'home') return showHome(tab);
  // Do not replace a website: open the page beside it.
  if (tab.view === 'web') tab = addTab({ mode: tab.mode, after: tab });
  tab.view = page;
  tab.title = page[0].toUpperCase() + page.slice(1);
  showTab(tab);
  saveTabs();
}

function showHome(tab) {
  tab.view = 'home';
  if (tab === currentTab()) showTab(tab); else renderTabs();
  saveTabs();
}

const navigation = {
  back(tab) {
    if (usesEngine(tab)) return tab.canBack ? engine.send('back', { id: tab.id }) : showHome(tab);
    if (tab.view !== 'web') return;
    if (tab.position <= 0) return showHome(tab);
    tab.url = tab.trail[--tab.position];
    embed(tab); render();
  },
  forward(tab) {
    if (tab.view === 'home' && tab.url) { tab.view = 'web'; return showTab(tab); }
    if (usesEngine(tab)) return engine.send('forward', { id: tab.id });
    if (tab.position < tab.trail.length - 1) { tab.url = tab.trail[++tab.position]; embed(tab); render(); }
  },
  reload(tab) {
    if (tab.view !== 'web') return renderPage();
    if (!usesEngine(tab)) return embed(tab);
    engine.send(tab.loading ? 'stop' : 'reload', { id: tab.id });
  },
};

// ---------- embedded pages, for when no engine is connected ----------

// These sites tell browsers never to show them inside another page. That is a security
// feature of theirs, and Skerry respects it. This list only saves you a blank screen.
const NO_EMBED = ['google.com', 'bing.com', 'duckduckgo.com', 'youtube.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com',
  'reddit.com', 'github.com', 'netflix.com', 'amazon.com', 'linkedin.com', 'tiktok.com', 'twitch.tv', 'discord.com', 'spotify.com',
  'microsoft.com', 'apple.com', 'paypal.com', 'whatsapp.com', 'pinterest.com', 'chatgpt.com', 'claude.ai', 'stackoverflow.com', 'yahoo.com'];

/** YouTube forbids embedding its site but offers an official player for single videos. */
function embedUrl(url) {
  const u = new URL(url);
  const host = u.hostname.replace(/^(www|m)\./, '');
  const video = host === 'youtu.be' ? u.pathname.slice(1)
    : host === 'youtube.com' ? u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1] : '';
  return video && /^[\w-]{6,20}$/.test(video) ? `https://www.youtube-nocookie.com/embed/${video}` : url;
}

function cannotEmbed(url) {
  const u = new URL(embedUrl(url));
  if (u.protocol === 'http:' && location.protocol === 'https:') return true;
  return NO_EMBED.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`));
}

function embed(tab) {
  tab.frame?.remove();
  tab.frame = null;
  tab.title = hostOf(tab.url);
  if (cannotEmbed(tab.url)) { tab.loading = false; return; }
  tab.loading = true;
  const frame = h('iframe', {
    title: tab.title, hidden: tab !== currentTab(), allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture',
    sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals',
    onload: () => { tab.loading = false; renderTabs(); renderToolbar(); },
  });
  if (tab.mode === 'private') frame.setAttribute('credentialless', '');   // Chromium-based browsers: separate, temporary cookies
  frame.src = embedUrl(tab.url);
  tab.frame = frame;
  $('#frames').append(frame);
}

function openOutside(url) {
  h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }).click();
}

// ===================================================================== drawing the interface

function render() {
  const tab = currentTab();
  if (!tab) return;
  renderTabs();
  renderToolbar();
  renderPage();
  const remote = usesEngine(tab);
  $('#screen').hidden = !remote;
  for (const t of tabs) if (t.frame) t.frame.hidden = t !== tab || t.view !== 'web' || remote;
  renderNotice(tab);
  document.title = 'Skerry';                // the browser you are using saves this in its history
}

const tabTitle = (tab) => (tab.view === 'home' ? 'New tab' : tab.view === 'web' ? tab.title || hostOf(tab.url) || 'Loading' : tab.title);
const PAGE_ICONS = { home: 'home', settings: 'settings', history: 'history', bookmarks: 'star', downloads: 'download', movies: 'film' };

function tabBadge(tab) {
  if (tab.view !== 'web') return h('span', { className: 'badge' }, icon(PAGE_ICONS[tab.view]));
  return tab.loading ? h('span', { className: 'spinner' }) : badge(tab.url, tab.icon);
}

let dragged = null;
function renderTabs() {
  const strip = $('#tabs');
  const known = new Map([...strip.children].map((el) => [el.dataset.id, el]));
  const list = modeTabs();
  const elements = list.map((tab) => {
    const el = known.get(tab.id) || makeTab(tab);
    const label = tabTitle(tab);
    const selected = tab.id === current[currentMode];
    const look = [label, tab.loading, tab.icon, tab.view, hostOf(tab.url)].join('|');
    if (el.look !== look) {
      el.look = look;
      el.firstChild.replaceWith(tabBadge(tab));
      el.querySelector('.tab-title').textContent = label;
      el.title = label;
    }
    if (el.getAttribute('aria-selected') !== String(selected)) {
      el.setAttribute('aria-selected', selected);
      el.tabIndex = selected ? 0 : -1;
      if (selected) requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    }
    return el;
  });
  if (elements.length !== strip.children.length || elements.some((el, i) => strip.children[i] !== el)) strip.replaceChildren(...elements);
  $('#tab-count').textContent = list.length;
}

function makeTab({ id }) {
  const el = h('div', {
    className: 'tab', role: 'tab', draggable: true,
    onpointerdown: (e) => { if (e.button === 0 && !e.target.closest('button')) showTab(findTab(id)); },
    onauxclick: (e) => { if (e.button === 1) closeTab(findTab(id)); },
    onkeydown: (e) => {
      const list = modeTabs();
      const next = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (next) { const t = list[(list.indexOf(findTab(id)) + next + list.length) % list.length]; showTab(t); $(`.tab[data-id="${t.id}"]`).focus(); }
      if (e.key === 'Delete') closeTab(findTab(id));
    },
    oncontextmenu: (e) => { e.preventDefault(); tabMenu(findTab(id), e.clientX, e.clientY); },
    ondragstart: () => { dragged = id; el.classList.add('dragging'); },
    ondragend: () => { dragged = null; el.classList.remove('dragging'); saveTabs(); },
    ondragover: (e) => {
      if (!dragged || dragged === id) return;
      e.preventDefault();
      const [moving] = tabs.splice(tabs.indexOf(findTab(dragged)), 1);
      const box = el.getBoundingClientRect();
      tabs.splice(tabs.indexOf(findTab(id)) + (e.clientX > box.left + box.width / 2 ? 1 : 0), 0, moving);
      renderTabs();
    },
  }, h('span'), h('span', { className: 'tab-title' }),
  h('button', { className: 'tab-close', 'aria-label': 'Close tab', onclick: () => closeTab(findTab(id)) }, icon('stop')));
  el.dataset.id = id;
  return el;
}

function renderToolbar() {
  const tab = currentTab();
  game.check();
  if (!tab) return;
  const web = tab.view === 'web';
  const address = $('#address');
  if (document.activeElement !== address) address.value = web ? tab.url : tab.view === 'home' ? '' : `skerry://${tab.view}`;

  const canBack = web;
  const canForward = tab.view === 'home' ? !!tab.url : usesEngine(tab) ? tab.canForward : tab.position < tab.trail.length - 1;
  document.querySelectorAll('[data-nav="back"]').forEach((b) => { b.disabled = !canBack; });
  document.querySelectorAll('[data-nav="forward"]').forEach((b) => { b.disabled = !canForward; });
  const reload = $('[data-nav="reload"]');
  setIcon(reload, web && tab.loading && usesEngine(tab) ? 'stop' : 'reload');
  $('#progress').classList.toggle('on', web && tab.loading);

  const site = $('#site-button');
  const s = siteSecurity(tab);
  setIcon(site, s.icon);
  site.classList.toggle('good', s.level === 'good');
  site.classList.toggle('bad', s.level === 'bad');
  site.title = s.title;
  site.setAttribute('aria-label', s.title);

  const star = $('#bookmark-button');
  const saved = web && bookmarks.some((b) => b.url === tab.url);
  star.hidden = !web;
  star.classList.toggle('on', saved);
  star.title = saved ? 'Edit bookmark (Ctrl+D)' : 'Bookmark this page (Ctrl+D)';
  $('#keyboard-button').disabled = !usesEngine(tab);

}

/** Only claims what is actually known about the connection. */
function siteSecurity(tab) {
  if (tab.view !== 'web') return { icon: 'search', title: 'Search or enter address' };
  const https = tab.url.startsWith('https:');
  if (usesEngine(tab)) {
    if (tab.security?.secure && https) {
      const c = tab.security;
      return { icon: 'lock', level: 'good', title: 'Connection is secure', text: `Chromium checked the certificate for ${c.subject}. It was issued by ${c.issuer}, is valid until ${new Date(c.validTo * 1000).toLocaleDateString()} and uses ${c.protocol}.` };
    }
    if (!https) return { icon: 'unlock', level: 'bad', title: 'Connection is not secure', text: 'This site uses plain HTTP. Others on the network path can read or change what you send. Do not enter passwords.' };
    return { icon: 'info', title: 'Connection details', text: tab.loading ? 'The page is still loading.' : 'Chromium has not confirmed a certificate for this page.' };
  }
  return https
    ? { icon: 'info', title: 'HTTPS address', text: 'The address uses HTTPS. In embedded pages your own browser checks the certificate, and Skerry cannot see the result.' }
    : { icon: 'unlock', level: 'bad', title: 'Connection is not secure', text: 'This address uses plain HTTP.' };
}

function renderNotice(tab) {
  const box = $('#notice');
  let content = null;
  if (engine.state === 'elsewhere') {
    content = ['engine', 'Your engine is being used in another window or device.', h('button', { className: 'small', onclick: () => engine.connect(engine.url, engine.token()) }, 'Use it here')];
  } else if (engine.state === 'full') {
    content = ['engine', 'Too many people are using this engine. Try again in a few minutes.', h('button', { className: 'small', onclick: () => engine.connect(engine.url, engine.token()) }, 'Try again')];
  } else if (engine.state === 'denied') {
    content = ['warn', 'The engine refused the access token.', h('button', { className: 'small', onclick: connectDialog }, 'Enter token')];
  } else if (engine.state === 'lost') {
    content = ['engine', 'Lost the connection to your engine. Trying again…', h('button', { className: 'small', onclick: () => engine.disconnect() }, 'Work without it')];
  } else if (engine.ready && tab.view === 'web' && ['starting', 'error'].includes(engine.vpn?.state)) {
    content = ['warn', engine.vpn.state === 'starting' ? 'The VPN is connecting. Pages load once it is ready.' : 'The VPN is not connected, so pages are blocked to hide your address.', h('button', { className: 'small', onclick: () => openPage('settings') }, 'VPN settings')];
  } else if (usesEngine(tab) && tab.blocked) {
    content = ['lock', 'This website is blocked.', h('button', { className: 'small', onclick: () => (tab.canBack ? navigation.back(tab) : showHome(tab)) }, 'Go back')];
  } else if (tab.view === 'web' && tab.frame) {
    content = ['info', 'Embedded page. If it stays blank, the site does not allow embedding.', h('button', { className: 'small', onclick: () => openOutside(tab.url) }, 'Open outside')];
  }
  box.hidden = !content;
  if (content) box.replaceChildren(icon(content[0]), h('p', {}, content[1]), content[2]);
}

function renderPage() {
  const tab = currentTab();
  const page = $('#page');
  if (tab.view !== 'web') return page.replaceChildren(PAGES[tab.view](tab));
  if (usesEngine(tab) || tab.frame) return page.replaceChildren();
  if (['connecting', 'lost'].includes(engine.state)) {
    return page.replaceChildren(h('div', { className: 'card-page' }, h('span', { className: 'spinner' }), h('p', { className: 'soft' }, engineText())));
  }
  if (!cannotEmbed(tab.url)) { embed(tab); return page.replaceChildren(); }
  page.replaceChildren(h('div', { className: 'card-page' }, icon('engine'),
    h('h1', {}, `${hostOf(tab.url)} needs the engine`),
    h('p', { className: 'soft' }, 'This site does not allow itself to be shown inside another web page. Connect a Skerry engine to browse it here in real Chromium with sound, or open it in a normal tab.'),
    h('div', { className: 'btns' },
      h('button', { className: 'btn main', onclick: connectDialog }, 'Connect an engine'),
      h('button', { className: 'btn', onclick: () => openOutside(tab.url) }, 'Open in a normal tab'))));
}

function renderBookmarksBar() {
  const bar = $('#bookmarks-bar');
  const list = bookmarks.slice(0, 40);
  bar.hidden = !settings.bookmarksBar || !list.length;
  bar.replaceChildren(...list.map((b) => h('button', {
    title: b.url, onclick: () => go(b.url), onauxclick: (e) => { if (e.button === 1) newTab(currentMode, b.url); },
  }, badge(b.url, b.icon), h('span', {}, b.title))));
}

// ===================================================================== built-in pages

const PAGES = {
  home(tab) {
    const scene = tab.mode === 'regular' ? settings.scene : tab.mode;
    const input = h('input', { type: 'text', placeholder: `Search with ${SEARCH[settings.search].name} or enter address`, 'aria-label': 'Search or enter address', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, enterKeyHint: 'go' });
    const list = h('div', { className: 'suggest-list', role: 'listbox', hidden: true });
    const form = h('form', { onsubmit: (e) => { e.preventDefault(); if (!list.choose?.()) go(input.value); } },
      icon('search'), input, h('button', { className: 'icon go', 'aria-label': 'Go' }, icon('forward')));
    attachSuggestions(input, list);
    const shortcuts = settings.shortcuts;
    const page = h('section', { className: 'home' },
      settings.clock && tab.mode === 'regular'
        ? h('div', { className: 'clock' }, clockText())
        : h('div', { className: 'wordmark' }, { regular: 'Skerry', private: 'Private' }[tab.mode]),
      h('p', { className: 'greeting' }, greeting(tab.mode)),
      h('div', { className: 'home-search' }, form, list),
      h('div', { className: 'shortcuts' },
        shortcuts.map((s, i) => h('button', {
          className: 'shortcut', title: s.url, onclick: () => go(s.url),
          oncontextmenu: (e) => { e.preventDefault(); shortcutMenu(i, e.clientX, e.clientY); },
        }, badge(s.url, '', s.title), h('span', {}, s.title))),
        tab.mode !== 'private' && h('button', { className: 'shortcut', onclick: () => editShortcut() }, h('span', { className: 'badge add' }, icon('plus')), h('span', {}, 'Add'))),
      tab.mode === 'private' && privateNote(),
      tab.mode === 'regular' && h('button', { className: 'customize', onclick: customize }, icon('edit'), 'Customize'));
    page.dataset.scene = scene;
    if (tab.mode === 'regular' && scene === 'photo') {
      const photo = store.get('photo', '');
      if (photo) page.style.backgroundImage = `url("${photo}")`;
    } else if (scene === 'coast' || scene === 'dusk') page.append($('#scene').content.cloneNode(true));
    return page;
  },

  settings() {
    const toggle = (key, title, text, after) => h('label', { className: 'row' }, h('div', {}, title, text && h('small', {}, text)),
      h('input', { type: 'checkbox', className: 'switch', checked: settings[key], onchange: (e) => { setSetting(key, e.target.checked); after?.(); } }));
    const choice = (key, title, text, options, after) => h('label', { className: 'row' }, h('div', {}, title, text && h('small', {}, text)),
      h('select', { className: 'field', onchange: (e) => { setSetting(key, e.target.value); after?.(); } },
        Object.entries(options).map(([value, name]) => h('option', { value, selected: settings[key] === value }, name))));
    const group = (title, text, ...rows) => h('section', { className: 'group' }, h('h2', {}, title), text && h('p', {}, text), ...rows);
    return h('div', { className: 'sheet' }, h('div', { className: 'sheet-head' }, h('h1', {}, 'Settings')),
      group('Engine', 'The engine is real Chromium running on a computer you control. With it, every website opens inside Skerry with sound.',
        h('div', { className: 'row' }, h('div', {}, engineText(), h('small', { className: 'url' }, engine.state === 'none' ? 'Pages are embedded, so many sites will not open.' : engine.url || '')),
          engine.state === 'none' ? h('button', { className: 'btn main', onclick: connectDialog }, 'Connect') : h('button', { className: 'btn', onclick: () => engine.disconnect() }, 'Disconnect')),
        choice('quality', 'Picture quality', 'Lower it if video stutters.', { low: 'Low (fastest)', medium: 'Medium', high: 'High' }, viewport.send)),
      engine.ready && engine.owner && group('Access token', 'Your token is the password for your engine. Get a new one if somebody may have seen it.',
        h('div', { className: 'row' }, h('div', {}, 'New token', h('small', {}, engine.canRenew ? 'The old one stops working straight away.' : 'This engine gets its token from Skerry Manager. Use New token there.')),
          h('button', { className: 'btn main', disabled: !engine.canRenew, onclick: renewToken }, 'Get new token'))),
      engine.ready && engine.vpn && group('VPN', 'Hides the address of the computer running your engine from websites, for you and your friends. If the VPN stops, pages stop loading instead of going around it.', h('div', { id: 'vpn' }, vpnRows())),
      engine.ready && engine.owner && group('Friends', 'Everyone you invite gets a separate browser with their own tabs, logins and downloads. They cannot see yours.',
        h('div', { id: 'people' }, peopleRows()),
        h('div', { className: 'row' }, h('div', {}, 'Invite someone', h('small', {}, 'Makes a private link for one person.')), h('button', { className: 'btn main', onclick: invite }, 'Invite'))),
      engine.ready && engine.owner && engine.google && group('Google sign-in', 'You and your friends sign in with a Google account instead of keys. Your key from Skerry Manager always keeps working, so you cannot be locked out.', ...googleRows()),
      group('Search', '',
        choice('search', 'Search engine', '', Object.fromEntries(Object.entries(SEARCH).map(([k, v]) => [k, v.name]))),
        toggle('suggestions', 'Suggestions from the search engine', 'Sends what you type to your search engine through your engine. Never used in private tabs. Suggestions from your own history and bookmarks always work.')),
      group('Appearance', '',
        choice('theme', 'Theme', '', { system: 'Match device', light: 'Light', dark: 'Dark' }),
        toggle('bookmarksBar', 'Show bookmarks bar'),
        h('div', { className: 'row' }, h('div', {}, 'New tab page', h('small', {}, 'Background, clock, your name and shortcuts')), h('button', { className: 'btn', onclick: customize }, 'Customize'))),
      group('Privacy', engine.ready ? 'Skerry has no analytics or trackers. Your bookmarks and settings are saved on your engine’s computer, so they are there on every device where you connect. Whoever runs the engine could read them. Your history stays in this browser.' : 'Skerry has no analytics or trackers. Your settings, bookmarks and history stay in this browser’s own storage.',
        engine.ready && (engine.adBlock
          ? toggle('adBlock', 'Block ads and trackers', 'Uses uBlock Origin Lite, in private tabs too. If a site does not work, turn this off and reload the page.', sendAdBlock)
          : h('div', { className: 'row' }, h('div', {}, 'Block ads and trackers', h('small', {}, 'The ad blocker is not installed on this engine. Update the engine to get it.')))),
        toggle('saveHistory', 'Save browsing history', 'Private tabs are never saved.'),
        toggle('restoreTabs', 'Reopen my tabs next time', '', saveTabs),
        choice('autoClear', 'Clear everything when I am away', 'Deletes your history, open tabs, site logins and downloads after Skerry has been closed or in the background this long. Bookmarks stay.',
          { 0: 'Never', 15: 'After 15 minutes', 60: 'After 1 hour', 1440: 'After 1 day' }, sendAutoClear),
        h('div', { className: 'row' }, h('div', {}, 'Browsing history', h('small', {}, `${history.length} pages saved`)), h('button', { className: 'btn danger', onclick: clearHistory }, 'Clear history')),
        h('div', { className: 'row' }, h('div', {}, 'Cookies and site data', h('small', {}, engine.ready ? 'Deletes logins, cookies and cache in the engine.' : 'Needs the engine. Without one, cookies belong to the browser you are using now, and web pages are not allowed to delete them. Use its own settings.')),
          h('button', { className: 'btn danger', disabled: !engine.ready, onclick: clearCookies }, 'Clear cookies')),
        h('div', { className: 'row' }, h('div', {}, 'Reset Skerry', h('small', {}, 'Deletes all settings, bookmarks and history saved here.')), h('button', { className: 'btn danger', onclick: resetAll }, 'Reset'))),
      group('What Skerry cannot protect you from', '', h('ul', { className: 'soft' },
        h('li', {}, 'Private tabs hide activity on this device. They do not hide it from websites you visit, or from whoever runs your engine.'),
        h('li', {}, 'Someone who manages your device, such as a school or employer, can see its screen. Nothing inside Skerry can change that.'),
        h('li', {}, 'With an engine, websites see the engine’s IP address instead of yours. If the engine runs on your own computer, that is your own address, unless the VPN above is connected. Then the VPN company can see which sites are visited, instead of your internet provider.'),
        h('li', {}, 'Cookies that follow you between websites are blocked. A site you sign in to still knows it is you, and sites can still try to recognise a browser in other ways.'),
        h('li', {}, 'Neither private tabs nor the VPN make you anonymous.'))));
  },

  history() {
    const results = h('div', { className: 'list' });
    const draw = (query = '') => {
      const q = query.toLowerCase();
      const found = history.filter((e) => !q || `${e.title} ${e.url}`.toLowerCase().includes(q)).slice(0, 500);
      let day = '';
      results.replaceChildren(...found.flatMap((entry) => {
        const date = new Date(entry.time);
        const label = date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
        const row = siteRow(entry, date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          iconButton('trash', 'Remove from history', () => { history = history.filter((e) => e !== entry); store.set('history', history); draw(query); }));
        if (label === day) return [row];
        day = label;
        return [h('h2', { className: 'day' }, label), row];
      }));
      if (!found.length) results.append(h('p', { className: 'empty' }, q ? 'Nothing matches your search.' : 'Pages you visit will be listed here.'));
    };
    draw();
    return h('div', { className: 'sheet' },
      h('div', { className: 'sheet-head' }, h('h1', {}, 'History'), h('button', { className: 'btn danger', onclick: clearHistory }, 'Clear history')),
      h('input', { className: 'field', type: 'search', placeholder: 'Search history', 'aria-label': 'Search history', oninput: (e) => draw(e.target.value) }), results);
  },

  bookmarks() {
    return h('div', { className: 'sheet' },
      h('div', { className: 'sheet-head' }, h('h1', {}, 'Bookmarks'), h('div', { className: 'btns' },
        h('button', { className: 'btn', onclick: importBookmarks }, 'Import'), h('button', { className: 'btn', disabled: !bookmarks.length, onclick: exportBookmarks }, 'Export'))),
      h('div', { className: 'list' }, bookmarks.map((b) => siteRow(b, '', iconButton('edit', 'Edit bookmark', () => editBookmark(b)),
        iconButton('trash', 'Delete bookmark', () => { bookmarks = bookmarks.filter((x) => x !== b); saveBookmarks(); })))),
      !bookmarks.length && h('p', { className: 'empty' }, 'Press the star in the address bar to save a page here.'));
  },

  movies() {
    const page = (...rest) => h('div', { className: 'sheet wide' }, h('div', { className: 'sheet-head' }, h('h1', {}, 'My movies'),
      engine.ready && engine.owner && h('button', { className: 'btn main', onclick: chooseMovies }, icon('plus'), 'Add movies')), ...rest);
    if (!engine.ready) {
      return page(h('p', { className: 'soft' }, 'Movies are kept on your engine, so you can watch them from any of your devices. Connect it to see them.'),
        h('button', { className: 'btn main', onclick: connectDialog }, 'Connect an engine'));
    }
    if (!engine.owner) return page(h('p', { className: 'soft' }, 'Only the owner of this engine can keep movies on it.'));
    const { list = [], free = 0 } = movies.info || {};
    const watched = store.get('watched', {});
    const sheet = page(
      h('p', { className: 'soft' }, `Add movie files you own and watch them on any of your devices. Your friends cannot see them. ${fileSize(free)} free on your engine.`),
      !list.length && h('button', { className: 'drop', onclick: chooseMovies }, icon('film'), h('strong', {}, 'Add your first movie'), h('span', {}, 'MP4 works best. MOV, M4V, WebM and some MKV files work too.')),
      h('div', { className: 'movies' }, list.map((m) => {
        const upload = movies.uploads.get(m.id);
        const ready = m.have >= m.size;
        const at = watched[m.id];
        const more = (e) => { e.preventDefault(); e.stopPropagation(); movieMenu(m, e.clientX, e.clientY); };
        return h('div', { className: 'movie', oncontextmenu: more },
          h('button', { className: 'poster', 'aria-label': ready ? `Play ${m.name}` : `${m.name}, not finished`, onclick: () => (ready ? playMovie(m) : upload ? null : toast('This movie is not finished. Choose Add movies and pick the same file to carry on.')) },
            m.cover ? h('img', { src: `${movieUrl(m)}.jpg?${m.cover}`, alt: '', loading: 'lazy' }) : icon('film'),
            ready && h('span', { className: 'play' }, icon('play')),
            (!ready || at) && h('span', { className: 'bar' }, h('i', { id: ready ? '' : `bar-${m.id}`, style: `width:${ready ? at.at / at.of * 100 : m.have / m.size * 100}%` }))),
          h('div', { className: 'movie-line' }, h('div', {}, h('strong', { title: m.name }, m.name),
            h('small', { id: `note-${m.id}` }, ready ? fileSize(m.size) : upload ? 'Adding…' : 'Not finished')),
          h('button', { className: 'icon', 'aria-label': `Options for ${m.name}`, onclick: more }, icon('menu'))));
      })));
    sheet.addEventListener('dragover', (e) => e.preventDefault());
    sheet.addEventListener('drop', (e) => { e.preventDefault(); addMovies([...e.dataTransfer.files]); });
    return sheet;
  },

  downloads() {
    const files = [...engine.files.values()].reverse();
    const size = fileSize;
    return h('div', { className: 'sheet' }, h('div', { className: 'sheet-head' }, h('h1', {}, 'Downloads')),
      h('p', { className: 'soft' }, engine.ready
        ? 'Files are downloaded to your engine first. Save the ones you want on this device.'
        : 'Without an engine, downloads are handled by the browser you are using now. Look in its own downloads list.'),
      h('div', { className: 'list' }, files.map((f) => {
        const done = f.state === 'completed';
        const bar = h('i');
        bar.style.width = `${f.total ? (100 * f.received) / f.total : 30}%`;
        return h('div', { className: 'row' }, icon('download'), h('div', { className: 'row-main' }, h('b', {}, f.name),
          h('small', {}, done ? size(f.received) : f.state === 'canceled' ? 'Failed or cancelled' : `${size(f.received)}${f.total ? ` of ${size(f.total)}` : ''}`),
          f.state === 'inProgress' && h('div', { className: 'meter' }, bar)),
        done && h('button', { className: 'btn main', onclick: () => engine.send('ticket', { file: f.id }) }, 'Save'));
      })),
      engine.ready && !files.length && h('p', { className: 'empty' }, 'Nothing downloaded yet.'));
  },
};

function siteRow(entry, note, ...buttons) {
  return h('div', { className: 'row' }, badge(entry.url, entry.icon),
    h('button', { className: 'row-main', onclick: () => newTab(currentMode, entry.url) }, h('b', {}, entry.title || hostOf(entry.url)), h('small', { className: 'url' }, entry.url)),
    note && h('span', { className: 'soft' }, note), ...buttons);
}
const iconButton = (name, label, onclick) => h('button', { className: 'icon', 'aria-label': label, title: label, onclick }, icon(name));

const clockText = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
setInterval(() => { const c = $('.clock'); if (c && c.textContent !== clockText()) c.textContent = clockText(); }, 1000);

function greeting(mode) {
  if (mode === 'private') return 'Nothing here is saved to your history';
  const hour = new Date().getHours();
  const part = hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  return settings.name ? `${part}, ${settings.name}` : part;
}

function privateNote() {
  return h('div', { className: 'mode-note' }, h('h2', {}, 'About private tabs'), h('ul', {},
    engine.ready ? h('li', {}, 'Cookies and logins are kept apart, and deleted when you close the last private tab.')
      : h('li', {}, 'No engine is connected, so your real browser controls the cookies. For full separation, use its own private window.'),
    h('li', {}, 'Websites, your network and whoever runs your engine can still see your activity.')));
}

// ===================================================================== the same bookmarks and settings on every device
// The engine keeps one copy per person (backend/saved.js). History is never sent.

const sync = {
  // person and id say whose copy this device has, revs how new it is, dirty what was changed here since.
  meta: { person: '', id: '', revs: {}, dirty: {}, ...store.get('sync', {}) },
  turn: 0, timer: null,

  parts: {
    photo: { get: () => store.get('photo', ''), empty: '', set: (v) => (v ? store.set('photo', v) : store.remove('photo')) },
    bookmarks: { get: () => bookmarks, empty: [], set: (v) => { bookmarks = v.filter((b) => typeof b?.url === 'string'); store.set('bookmarks', bookmarks); } },
    prefs: {
      get: () => Object.fromEntries(PREFS.filter((k) => !same(settings[k], DEFAULTS[k])).map((k) => [k, settings[k]])),
      empty: {},
      set(v) {
        for (const k of PREFS) settings[k] = v[k] ?? DEFAULTS[k];
        if (!(settings.search in SEARCH)) settings.search = DEFAULTS.search;
        store.set('settings', Object.fromEntries(Object.entries(settings).filter(([k, x]) => !same(x, DEFAULTS[k]))));
      },
    },
  },

  keep() { store.set('sync', this.meta); },
  changed(key) {
    this.meta.dirty[key] = ++this.turn;
    this.keep();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.push(), 600);
  },
  push() {
    if (!engine.ready || !this.live) return;      // it is sent after the next connection
    for (const [key, turn] of Object.entries(this.meta.dirty)) {
      let value = this.parts[key]?.get();
      const tooBig = () => JSON.stringify(value ?? null).length > 3_000_000;
      if (key === 'bookmarks' && tooBig()) value = value.map((b) => ({ ...b, icon: '' }));
      if (value === undefined || tooBig()) continue;
      engine.send('save', { key, turn: Number(turn) || 0, value });
    }
  },
  confirmed({ key, turn, rev }) {
    this.meta.revs[key] = rev;
    if (this.meta.dirty[key] === turn) delete this.meta.dirty[key];
    this.keep();
  },

  /** Brings this device and the engine's copy together after connecting. */
  receive({ person, id, items }) {
    const samePerson = !this.meta.person || this.meta.person === person;
    const known = this.meta.person === person && this.meta.id === id;
    const revs = {};
    let news = false;
    for (const [key, part] of Object.entries(this.parts)) {
      const theirs = items[key], mine = part.get(), dirty = !!this.meta.dirty[key];
      let result = mine;
      if (known && theirs?.rev === this.meta.revs[key]) result = mine;                       // nothing new on the engine
      else if (theirs && key === 'bookmarks' && (dirty || (samePerson && !known))) {          // changed in both places: keep all
        const have = new Set(theirs.value.map((b) => b.url));
        result = [...theirs.value, ...mine.filter((b) => !have.has(b.url))];
        if (result.length > theirs.value.length) this.meta.dirty[key] = ++this.turn;
      } else if (theirs && !(known && dirty)) { result = theirs.value; delete this.meta.dirty[key]; }
      else if (!theirs && samePerson && !same(mine, part.empty)) this.meta.dirty[key] = ++this.turn;
      else if (!theirs && !samePerson) { result = part.empty; delete this.meta.dirty[key]; }    // someone else uses this browser now
      if (theirs) revs[key] = theirs.rev;
      if (!same(result, mine)) { part.set(result); news = true; }
    }
    Object.assign(this.meta, { person, id, revs });
    this.keep();
    this.live = true;
    this.push();
    if (!news) return;
    applySettings();
    sendAdBlock();
    renderToolbar();
    if (['home', 'bookmarks', 'settings'].includes(currentTab()?.view) && !document.activeElement?.value) renderPage();
  },
};

// ===================================================================== bookmarks and shortcuts

function saveBookmarks() {
  store.set('bookmarks', bookmarks);
  sync.changed('bookmarks');
  renderBookmarksBar();
  renderToolbar();
  if (currentTab()?.view === 'bookmarks') renderPage();
}

function bookmarkCurrent() {
  const tab = currentTab();
  if (tab.view !== 'web') return;
  const existing = bookmarks.find((b) => b.url === tab.url);
  if (existing) return editBookmark(existing);
  bookmarks.push({ url: tab.url, title: tab.title || hostOf(tab.url), icon: tab.icon.length < 8000 ? tab.icon : '' });
  saveBookmarks();
  toast('Bookmark added');
}

async function editBookmark(b) {
  const r = await formBox('Edit bookmark', { title: ['Name', b.title], url: ['Address', b.url] }, 'Save', 'Delete');
  if (!r) return;
  if (r.extra) bookmarks = bookmarks.filter((x) => x !== b);
  else { const { url } = understand(r.url, currentMode); if (url) Object.assign(b, { title: r.title || hostOf(url), url }); }
  saveBookmarks();
}

function exportBookmarks() {
  const blob = new Blob([JSON.stringify(bookmarks.map(({ title, url }) => ({ title, url })), null, 2)], { type: 'application/json' });
  const link = h('a', { href: URL.createObjectURL(blob), download: 'skerry-bookmarks.json' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

function importBookmarks() {
  h('input', {
    type: 'file', accept: '.json,application/json',
    onchange: async (e) => {
      try {
        const known = new Set(bookmarks.map((b) => b.url));
        const fresh = JSON.parse(await e.target.files[0].text())
          .filter((b) => /^https?:\/\//.test(b?.url) && !known.has(b.url))
          .map((b) => ({ url: String(b.url), title: String(b.title || hostOf(b.url)).slice(0, 300), icon: '' }));
        bookmarks.push(...fresh);
        saveBookmarks();
        toast(`Imported ${fresh.length} bookmark${fresh.length === 1 ? '' : 's'}`);
      } catch { toast('That is not a Skerry bookmarks file.'); }
    },
  }).click();
}

async function editShortcut(index) {
  const s = settings.shortcuts[index] || { title: '', url: '' };
  const r = await formBox(index === undefined ? 'Add shortcut' : 'Edit shortcut', { title: ['Name', s.title], url: ['Address', s.url] }, 'Save');
  if (!r?.url.trim()) return;
  const target = understand(r.url, currentMode);
  if (target.page) target.url = `skerry://${target.page}`;
  if (!target.url || target.search) return toast('That does not look like a web address.');
  const list = [...settings.shortcuts];
  list[index ?? list.length] = { title: r.title.trim() || hostOf(target.url), url: target.url };
  setSetting('shortcuts', list);
  renderPage();
}

function shortcutMenu(index, x, y) {
  menu([
    ['open', 'Open in new tab', () => newTab(currentMode, settings.shortcuts[index].url)],
    ['edit', 'Edit', () => editShortcut(index)],
    ['trash', 'Remove', () => { setSetting('shortcuts', settings.shortcuts.filter((_, i) => i !== index)); renderPage(); }],
  ], x, y);
}

async function customize() {
  const photo = h('input', { type: 'file', accept: 'image/*', className: 'field' });
  const scene = h('select', { className: 'field' }, Object.entries({ coast: 'Coast', dusk: 'Dusk', plain: 'Plain', photo: 'My photo' })
    .map(([value, name]) => h('option', { value, selected: settings.scene === value }, name)));
  const photoRow = h('label', { hidden: settings.scene !== 'photo' }, 'Photo', photo);
  scene.addEventListener('change', () => { photoRow.hidden = scene.value !== 'photo'; });
  const name = h('input', { className: 'field', value: settings.name, maxLength: 40, placeholder: 'Optional' });
  const clock = h('input', { type: 'checkbox', className: 'switch', checked: settings.clock });
  const ok = await modal('Customize new tab', [h('label', {}, 'Background', scene), photoRow, h('label', {}, 'Your name', name), h('label', { className: 'check' }, clock, 'Show clock'),
    h('p', { className: 'soft' }, 'Right-click or long-press a shortcut to edit it.')], [['Cancel', null], ['Save', true, 'main']]);
  if (!ok) return;
  if (scene.value === 'photo' && photo.files[0]) {
    try { if (store.set('photo', await shrinkPhoto(photo.files[0]))) sync.changed('photo'); else toast('That photo is too big to save.'); } catch { toast('That file is not a photo Skerry can read.'); }
  }
  settings.name = name.value.trim();
  settings.clock = clock.checked;
  setSetting('scene', scene.value === 'photo' && !store.get('photo', '') ? 'coast' : scene.value);
  renderPage();
}

async function shrinkPhoto(file) {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, 1920 / Math.max(image.width, image.height));
  const canvas = h('canvas', { width: Math.round(image.width * scale), height: Math.round(image.height * scale) });
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.8);
}

// ===================================================================== clearing data

async function clearHistory() {
  if (!history.length || !await confirmBox('Clear history?', 'This deletes the list of pages you visited in Skerry.', 'Clear history')) return;
  history = [];
  store.remove('history');
  store.remove('watched');
  renderPage();
  toast('History cleared');
}
async function clearCookies() {
  if (await confirmBox('Clear cookies and site data?', 'You will be signed out of every site in the engine, unsaved downloads are deleted, and open regular and private pages will close.', 'Clear cookies')) engine.send('wipe');
}

function sendAdBlock() { engine.send('adBlock', { on: settings.adBlock }); }

// ---------- auto-clear: away means Skerry is closed or in the background ----------

/** Deletes what this device remembers. Bookmarks and settings stay. */
function clearLocal() {
  history = [];
  store.remove('history');
  store.remove('watched');
  engine.files.clear();
  removeTabs(() => true);
  saveTabs();
  toast('You were away, so Skerry cleared your history and site logins.');
}

function checkAway() {
  const seen = store.get('seen', 0);
  const minutes = Number(settings.autoClear);
  if (minutes && seen && Date.now() - seen > minutes * 60_000) {
    clearLocal();
    store.remove('seen');
  }
  if (minutes && document.visibilityState === 'visible') { store.set('seen', Date.now()); engine.send('here'); }
}
setInterval(checkAway, 20_000);
document.addEventListener('visibilitychange', checkAway);

/** The engine keeps its own copy of the choice and decides by itself when to clear logins.
    It may be used from several devices, and it has to clear while Skerry is closed. */
function sendAutoClear() {
  setSetting('autoClearUnsent', !engine.ready);
  store.remove('seen');
  checkAway();
  engine.send('autoClear', { minutes: Number(settings.autoClear) });
}
function syncAutoClear(onEngine) {
  if (settings.autoClearUnsent || (onEngine === null && settings.autoClear !== '0')) return sendAutoClear();
  if (Number.isFinite(onEngine) && String(onEngine) !== settings.autoClear) setSetting('autoClear', String(onEngine));
}

async function resetAll() {
  if (!await confirmBox('Reset Skerry?', engine.ready ? 'This deletes your settings, bookmarks and history here, and the copy of your bookmarks and settings that your other devices use.' : 'This deletes your settings, bookmarks, history and saved engine connection from this browser. If an engine keeps a copy of your bookmarks and settings, it comes back when you connect.', 'Reset')) return;
  engine.send('forgetSaved');
  engine.disconnect();
  for (const key of ['settings', 'bookmarks', 'history', 'tabs', 'token', 'photo', 'seen', 'sync']) store.remove(key);
  location.reload();
}

// ===================================================================== address bar and suggestions

function focusAddress() { const a = $('#address'); a.focus(); a.select(); }

function attachSuggestions(input, list) {
  let items = [];
  let active = -1;
  let turn = 0;
  const close = () => { turn++; items = []; active = -1; list.hidden = true; input.setAttribute('aria-expanded', 'false'); };
  const mark = () => { [...list.children].forEach((el, i) => el.classList.toggle('active', i === active)); };
  const choose = (item) => { close(); input.blur(); go(item.url || item.text); };
  const draw = (next) => {
    items = next;
    active = -1;
    list.hidden = !items.length;
    input.setAttribute('aria-expanded', String(!!items.length));
    list.replaceChildren(...items.map((item) => h('button', { type: 'button', className: 'suggestion', role: 'option', tabIndex: -1, onpointerdown: (e) => e.preventDefault(), onclick: () => choose(item) },
      icon(item.icon), h('span', {}, item.text), item.url && h('span', {}, item.url.replace(/^https?:\/\/(www\.)?/, '')))));
  };
  const update = async () => {
    const mine = ++turn;
    const text = input.value.trim();
    if (!text) return draw([]);
    const q = text.toLowerCase();
    const seen = new Set();
    const match = (from, name) => from.filter((e) => `${e.title} ${e.url}`.toLowerCase().includes(q) && !seen.has(e.url) && seen.add(e.url))
      .slice(0, 3).map((e) => ({ icon: name, text: e.title || hostOf(e.url), url: e.url }));
    const own = currentMode === 'regular' ? [...match(bookmarks, 'star'), ...match(history, 'history')] : [];
    draw(own);
    const mayAsk = currentMode === 'regular' && settings.suggestions && engine.ready && !/[/:@]|\.\w/.test(text);
    if (!mayAsk) return;
    await new Promise((r) => setTimeout(r, 160));
    if (mine !== turn) return;
    const words = await engine.ask('suggest', { engine: settings.search, text });
    if (mine === turn && words?.length) { const keep = active; draw([...own, ...words.map((w) => ({ icon: 'search', text: w }))]); active = keep; mark(); }
  };
  input.addEventListener('input', update);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if (list.hidden) { input.blur(); renderToolbar(); } close(); }
    if (!items.length || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    mark();
  });
  list.choose = () => { if (active < 0 || !items[active]) return false; choose(items[active]); return true; };
}

attachSuggestions($('#address'), $('#suggestions'));
$('#address').addEventListener('focus', () => setTimeout(() => $('#address').select()));
$('#address').addEventListener('blur', () => setTimeout(renderToolbar));
$('#address-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if ($('#suggestions').choose()) return;
  const text = $('#address').value;
  $('#address').blur();
  go(text);
});

// ===================================================================== mouse, touch and keyboard for engine pages

const canvas = $('#canvas');
const keys = $('#keys');
const lastPoint = { x: 0, y: 0 };          // position on this screen, for menus
const focusScreen = () => { if (!matchMedia('(pointer: coarse)').matches && !$('#dialog').open) keys.focus({ preventScroll: true }); };

function modifiers(e) {
  if (isMac && e.metaKey) return 2 | (e.shiftKey ? 8 : 0);       // Command works like Ctrl
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}
function pointOf(e) {
  const box = canvas.getBoundingClientRect();
  Object.assign(lastPoint, { x: e.clientX, y: e.clientY });
  return { x: (e.clientX - box.left) / viewport.zoom, y: (e.clientY - box.top) / viewport.zoom };
}
const sendMouse = (kind, e, extra = {}) => engine.send('mouse', { id: currentTab().id, kind, ...pointOf(e), button: e.button, buttons: e.buttons, mods: modifiers(e), ...extra });

// Games take control of the mouse: they want movements, not positions. On a computer this
// screen's own mouse is captured too. A phone gets buttons, and dragging looks around.
const game = {
  id: null, held: new Set(), dx: 0, dy: 0, mouse: 0, touch: null,
  get on() { return this.id !== null; },

  locked(id, on) {
    if (on === (this.id === id)) return;
    if (!on) return this.end();
    if (id !== currentTab()?.id) return engine.send('unlock', { id });
    this.id = id;
    if (matchMedia('(pointer: coarse)').matches) $('#pad').hidden = false;
    else { this.capture(); toast('The game controls your mouse. Press Esc to get it back.'); }
  },
  capture() { Promise.resolve(canvas.requestPointerLock?.()).catch(() => toast('Click the game to control it.')); },
  /** Gives the mouse back and lets go of every key. */
  leave() { if (this.on) { engine.send('unlock', { id: this.id }); this.end(); } },
  end() {
    for (const key of [...this.held]) this.key(key, false);
    if (this.mouse) this.button(0, false, 0);
    this.id = this.touch = null;
    this.dx = this.dy = 0;
    $('#pad').hidden = true;
    if (document.pointerLockElement) document.exitPointerLock();
  },
  /** Called whenever the tab on screen may have changed. */
  check() { if (this.on && (currentTab()?.id !== this.id || currentTab().view !== 'web' || !engine.ready)) this.leave(); },

  look(dx, dy) {
    if (!this.dx && !this.dy) requestAnimationFrame(() => {
      if (this.on && (this.dx || this.dy)) engine.send('mouse', { id: this.id, kind: 'move', dx: this.dx, dy: this.dy, buttons: this.mouse, mods: 0 });
      this.dx = this.dy = 0;
    });
    this.dx += dx; this.dy += dy;
  },
  button(button, down, buttons) {
    this.mouse = buttons;
    engine.send('mouse', { id: this.id, kind: down ? 'down' : 'up', button, buttons, clicks: 1, mods: 0 });
  },
  tap(button) { this.button(button, true, button === 2 ? 2 : 1); setTimeout(() => this.on && this.button(button, false, 0), 60); },
  key(code, down) {
    if (down) this.held.add(code); else this.held.delete(code);
    const [key, vk] = code === 'Space' ? [' ', 32] : code === 'ShiftLeft' ? ['Shift', 16] : code === 'Escape' ? ['Escape', 27] : [code.slice(3).toLowerCase(), code.charCodeAt(3)];
    engine.send('key', { id: this.id, down, key, code, vk, mods: this.held.has('ShiftLeft') ? 8 : 0 });
  },
};

function buildPad() {
  const hold = (label, code, name) => h('button', {
    type: 'button', className: `pad-${code}`, 'aria-label': name,
    onpointerdown: (e) => { e.preventDefault(); e.target.setPointerCapture(e.pointerId); if (game.on) game.key(code, true); },
    onpointerup: () => game.on && game.key(code, false), onpointercancel: () => game.on && game.key(code, false),
  }, label);
  const press = (label, action) => h('button', { type: 'button', onpointerdown: (e) => { e.preventDefault(); if (game.on) action(); } }, label);
  $('#pad').append(
    h('div', { className: 'pad-top' }, press('Leave', () => game.leave()), press('Items', () => { game.key('KeyE', true); game.key('KeyE', false); }),
      press('Next item', () => engine.send('wheel', { id: game.id, dx: 0, dy: 100, mods: 0 }))),
    h('div', { className: 'pad-move' }, hold('▲', 'KeyW', 'Forward'), hold('◀', 'KeyA', 'Left'), hold('▼', 'KeyS', 'Back'), hold('▶', 'KeyD', 'Right')),
    h('div', { className: 'pad-act' }, press('Place', () => game.tap(2)), hold('Sneak', 'ShiftLeft', 'Sneak'), hold('Jump', 'Space', 'Jump')));
  $('#pad').addEventListener('contextmenu', (e) => e.preventDefault());
}
buildPad();

document.addEventListener('pointerlockchange', () => { if (!document.pointerLockElement && $('#pad').hidden) game.leave(); });
document.addEventListener('mousemove', (e) => { if (game.on && document.pointerLockElement) game.look(e.movementX, e.movementY); });

/** Handles touches and clicks while a game has the mouse. Returns true if it did. */
function gamePointer(e) {
  if (!game.on) return false;
  if (e.pointerType !== 'touch') {
    if (e.type === 'pointerdown' && !document.pointerLockElement && $('#pad').hidden) { focusScreen(); game.capture(); }
    else if (e.type === 'pointerdown' && e.button <= 2) { focusScreen(); game.button(e.button, true, e.buttons); }
    else if (e.type === 'pointerup' && e.button <= 2) game.button(e.button, false, e.buttons);
    // A second button pressed while one is held arrives as a movement.
    else if (e.type === 'pointermove' && e.button >= 0 && e.button <= 2) game.button(e.button, !!(e.buttons & [1, 4, 2][e.button]), e.buttons);
    return true;
  }
  const t = game.touch;
  if (e.type === 'pointerdown' && !t) {
    canvas.setPointerCapture(e.pointerId);
    // Tap to click, hold still to keep the button down, drag to look around.
    game.touch = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, hold: setTimeout(() => { if (game.touch && !game.touch.moved) { game.touch.digging = true; game.button(0, true, 1); } }, 300) };
  } else if (t?.id !== e.pointerId) return true;
  else if (e.type === 'pointermove') {
    if (!t.moved && !t.digging && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 8) return true;
    if (!t.digging) { t.moved = true; clearTimeout(t.hold); }
    game.look((e.clientX - t.x) * 2, (e.clientY - t.y) * 2);
    t.x = e.clientX; t.y = e.clientY;
  } else {
    clearTimeout(t.hold);
    if (t.digging) game.button(0, false, 0);
    else if (!t.moved && e.type === 'pointerup') game.tap(0);
    game.touch = null;
  }
  return true;
}

let clicks = 1, lastClick = 0, pendingMove = null, touch = null;

canvas.addEventListener('pointerdown', (e) => {
  hidePopover();
  if (gamePointer(e)) return;
  if (e.pointerType === 'touch') {
    if (!e.isPrimary) return;
    canvas.setPointerCapture(e.pointerId);
    touch = { x: e.clientX, y: e.clientY, moved: false, hold: setTimeout(() => { if (touch && !touch.moved) { touch.moved = true; pageMenu(e); } }, 550) };
    return;
  }
  focusScreen();
  if (e.button === 2 && !e.shiftKey) return;               // our own menu opens instead
  if (e.button === 3) return navigation.back(currentTab());
  if (e.button === 4) return navigation.forward(currentTab());
  canvas.setPointerCapture(e.pointerId);
  const near = Math.hypot(e.clientX - lastPoint.x, e.clientY - lastPoint.y) < 6;
  clicks = near && e.timeStamp - lastClick < 450 ? (clicks % 3) + 1 : 1;
  lastClick = e.timeStamp;
  sendMouse('down', e, { clicks });
});
canvas.addEventListener('mousedown', (e) => e.preventDefault());   // keep keyboard focus on the page
canvas.addEventListener('pointermove', (e) => {
  if (gamePointer(e)) return;
  if (touch) {
    const dx = touch.x - e.clientX, dy = touch.y - e.clientY;
    if (!touch.moved && Math.hypot(dx, dy) < 9) return;
    touch.moved = true;
    clearTimeout(touch.hold);
    Object.assign(touch, { x: e.clientX, y: e.clientY });
    return addWheel(e, dx, dy);
  }
  if (!pendingMove) requestAnimationFrame(() => { const last = pendingMove; pendingMove = null; if (last && currentTab()) sendMouse('move', last); });
  pendingMove = e;
});
canvas.addEventListener('pointerup', (e) => {
  if (gamePointer(e)) return;
  if (touch) {
    clearTimeout(touch.hold);
    if (!touch.moved) for (const kind of ['move', 'down', 'up']) sendMouse(kind, e, { button: 0, buttons: kind === 'down' ? 1 : 0, clicks: 1 });
    touch = null;
    return;
  }
  if (e.button > 2 || (e.button === 2 && !e.shiftKey)) return;
  sendMouse('up', e, { clicks });
});
canvas.addEventListener('pointercancel', (e) => {
  if (gamePointer(e)) return;
  clearTimeout(touch?.hold); touch = null; });
canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!game.on && !e.shiftKey && e.pointerType !== 'touch') pageMenu(e); });

let wheel = null;
function addWheel(e, dx, dy) {
  if (wheel) { wheel.dx += dx; wheel.dy += dy; return; }
  wheel = { ...pointOf(e), dx, dy, mods: modifiers(e) };
  requestAnimationFrame(() => { engine.send('wheel', { id: currentTab().id, ...wheel }); wheel = null; });
}
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey) return setZoom(viewport.zoom * (e.deltaY > 0 ? 1 / 1.1 : 1.1));
  const unit = [1, 40, 600][e.deltaMode];
  addWheel(e, e.deltaX * unit, e.deltaY * unit);
}, { passive: false });

const FILLER = '\u200b\u200b';               // lets phone keyboards send Backspace
const resetKeys = () => { keys.value = FILLER; keys.setSelectionRange(2, 2); };
const sendKey = (e, down) => engine.send('key', { id: currentTab().id, down, key: e.key, code: e.code, vk: e.keyCode, mods: modifiers(e), repeat: e.repeat });
const pressKey = (key, vk) => { for (const down of [true, false]) engine.send('key', { id: currentTab().id, down, key, code: key, vk, mods: 0 }); };

keys.addEventListener('focus', resetKeys);
keys.addEventListener('keydown', async (e) => {
  if (e.isComposing || e.key === 'Unidentified' || e.keyCode === 229) return;   // phone keyboards: see "input"
  const command = isMac ? e.metaKey : e.ctrlKey;
  if (command && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'v') return;                                                      // handled by "paste"
    if (k === 'c' || k === 'x') {
      e.preventDefault();
      const copy = { key: e.key, code: e.code, keyCode: e.keyCode, ctrlKey: true };
      const text = await engine.ask('selection', { id: currentTab().id });
      if (text) await copyText(text);
      sendKey(copy, true); sendKey(copy, false);
      return;
    }
  }
  e.preventDefault();
  sendKey(e, true);
});
keys.addEventListener('keyup', (e) => { if (e.key !== 'Unidentified' && e.keyCode !== 229) sendKey(e, false); });
keys.addEventListener('input', (e) => {
  if (e.isComposing) return;
  if (e.inputType === 'deleteContentBackward') pressKey('Backspace', 8);
  else if (e.inputType === 'insertLineBreak') pressKey('Enter', 13);
  else sendTyped();
  resetKeys();
});
keys.addEventListener('compositionend', () => { sendTyped(); resetKeys(); });
keys.addEventListener('paste', (e) => {
  e.preventDefault();
  const text = e.clipboardData.getData('text/plain');
  if (text) engine.send('text', { id: currentTab().id, text });
});
function sendTyped() {
  const text = keys.value.replaceAll('\u200b', '');
  if (text) engine.send('text', { id: currentTab().id, text });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { toast('Your browser did not allow copying.'); return false; }
}

function setZoom(value) {
  viewport.zoom = clamp(Math.round(value * 100) / 100, 0.5, 3);
  viewport.send();
  document.querySelectorAll('.zoom-value').forEach((el) => { el.textContent = `${Math.round(viewport.zoom * 100)}%`; });
}

async function pageMenu(e) {
  const tab = currentTab();
  const { clientX: x, clientY: y } = e;
  const info = await engine.ask('inspect', { id: tab.id, ...pointOf(e) }) || {};
  const web = (url) => /^https?:/.test(url || '');
  menu([
    ...(web(info.link) ? [['open', 'Open link in new tab', () => newTab(tab.mode, info.link)], ['link', 'Copy link', () => copyText(info.link)], null] : []),
    ...(web(info.image) ? [['open', 'Open image in new tab', () => newTab(tab.mode, info.image)], null] : []),
    ...(info.text ? [['edit', 'Copy', () => copyText(info.text)], ['search', `Search ${SEARCH[settings.search].name} for selection`, () => newTab(tab.mode, `${SEARCH[settings.search].url}${encodeURIComponent(info.text.slice(0, 300))}`)], null] : []),
    ['back', 'Back', () => navigation.back(tab)],
    ['forward', 'Forward', () => navigation.forward(tab), !tab.canForward],
    ['reload', 'Reload', () => navigation.reload(tab)],
    null,
    ['star', 'Bookmark page', bookmarkCurrent],
    ['link', 'Copy page address', () => copyText(tab.url)],
  ], x, y);
}

// ===================================================================== questions from web pages

const uploads = new Map();

async function askUser(q) {
  const reply = (value) => engine.send('answer', { question: q.question, value });
  const from = hostOf(findTab(q.tab)?.url || '');
  if (q.type === 'select') {
    let group = '';
    const items = q.options.flatMap((o, i) => {
      const row = h('button', { className: `item${i === q.selected ? ' current' : ''}`, disabled: o.disabled, onclick: () => { answered = true; hidePopover(); reply(i); focusScreen(); } }, h('span', {}, o.label || ' '));
      if (o.group === group || !o.group) { group = o.group; return [row]; }
      group = o.group;
      return [h('div', { className: 'group-label' }, group), row];
    });
    let answered = false;
    popover(h('div', { className: 'options' }, items), lastPoint.x, lastPoint.y, () => { if (!answered) reply(null); });
    $('#popover .current')?.scrollIntoView({ block: 'center' });
    return;
  }
  if (q.type === 'dialog') {
    const input = q.kind === 'prompt' ? h('input', { className: 'field', value: q.value || '', 'aria-label': 'Answer' }) : null;
    const ok = await modal(`${from} says`, [h('p', {}, q.message), input], q.kind === 'alert' ? [['OK', true, 'main']] : [['Cancel', false], ['OK', true, 'main']]);
    reply({ accept: !!ok, text: input?.value });
    return focusScreen();
  }
  if (q.type === 'files') {
    const input = h('input', { type: 'file', multiple: q.multiple, className: 'field', 'aria-label': 'Files' });
    const ok = await modal('Choose a file', [h('p', {}, `${from} wants a file. It is sent to your engine, then to the site.`), input], [['Cancel', false], ['Send', true, 'main']]);
    if (!ok || !input.files.length) return reply(null);
    const path = await new Promise((resolve) => { uploads.set(q.question, resolve); engine.send('uploadTicket', { question: q.question }); });
    toast('Sending…');
    try {
      for (const file of input.files) {
        const r = await fetch(`${engine.url}${path}?of=${input.files.length}`, { method: 'PUT', body: file, headers: { 'X-File-Name': encodeURIComponent(file.name) } });
        if (!r.ok) throw new Error();
      }
    } catch { toast('The file could not be sent.'); reply(null); }
  }
}

// ===================================================================== menus and dialogs

let onPopoverClose = null;

function popover(content, x, y, onclose = null, kind = '') {
  hidePopover();
  const el = $('#popover');
  el.replaceChildren(content);
  el.dataset.kind = kind;
  el.hidden = false;
  onPopoverClose = onclose;
  el.style.left = `${clamp(x, 8, Math.max(8, innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${clamp(y === 'above' ? innerHeight : y, 8, Math.max(8, innerHeight - el.offsetHeight - (y === 'above' ? 64 : 8)))}px`;
}
function hidePopover() {
  if ($('#popover').hidden) return;
  $('#popover').hidden = true;
  const callback = onPopoverClose;
  onPopoverClose = null;
  callback?.();
}
addEventListener('pointerdown', (e) => { if (!e.target.closest('#popover, [data-act="menu"], [data-act="modes"]')) hidePopover(); }, true);
addEventListener('blur', hidePopover);
addEventListener('resize', hidePopover);

/** items: [icon, label, action, disabled, shortcut] or null for a line, or an element. */
function menu(items, x, y, kind = '') {
  popover(h('div', { role: 'menu' }, items.map((item) => {
    if (!item) return h('div', { className: 'rule' });
    if (item instanceof Node) return item;
    const [name, label, action, disabled, shortcut] = item;
    return h('button', { className: 'item', role: 'menuitem', disabled: !!disabled, onclick: () => { hidePopover(); action(); } }, icon(name), h('span', {}, label), shortcut && h('kbd', {}, shortcut));
  })), x, y, null, kind);
}

let finishModal = null;
function closeModal(kind) { if ($('#dialog').open && $('#dialog').dataset.kind === kind) finishModal?.(undefined); }   // null means the person closed it

/** Shows a dialog and resolves with the value of the pressed button. */
async function modal(title, body, buttons, kind = '') {
  while (finishModal) await new Promise((r) => setTimeout(r, 100));      // one at a time
  hidePopover();
  const dialog = $('#dialog');
  dialog.dataset.kind = kind;
  return new Promise((resolve) => {
    const finish = (value) => { finishModal = null; dialog.oncancel = null; dialog.close(); dialog.replaceChildren(); resolve(value); };
    finishModal = finish;
    const main = buttons.find((b) => b[2] === 'main');
    dialog.replaceChildren(h('form', { onsubmit: (e) => { e.preventDefault(); finish(main ? main[1] : null); } }, h('h2', {}, title), body,
      h('div', { className: 'btns' }, buttons.map(([label, value, look]) => h('button', { type: look === 'main' ? 'submit' : 'button', className: `btn ${look || ''}`, onclick: look === 'main' ? null : () => finish(value) }, label)))));
    dialog.oncancel = (e) => { e.preventDefault(); finish(null); };
    dialog.showModal();
    (dialog.querySelector('input:not([type=checkbox])') || dialog.querySelector('.main'))?.focus();
  });
}
const confirmBox = (title, text, action) => modal(title, [h('p', {}, text)], [['Cancel', false], [action, true, 'main']]);

async function formBox(title, fields, action, extra) {
  const inputs = Object.fromEntries(Object.entries(fields).map(([key, [, value]]) => [key, h('input', { className: 'field', value })]));
  const result = await modal(title, Object.entries(fields).map(([key, [label]]) => h('label', {}, label, inputs[key])), [...(extra ? [[extra, 'extra', 'danger']] : []), ['Cancel', null], [action, true, 'main']]);
  if (!result) return null;
  return { ...Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value])), extra: result === 'extra' };
}

// ---------- sign in with Google (backend/google.js) ----------

const googleSay = (t) => { if (engine.socket?.readyState === 1) engine.socket.send(JSON.stringify({ t })); };   // also before signing in is finished
const googleStart = () => (engine.ready ? engine.send('googleLink') : engine.googleGuest ? googleSay('googleStart') : engine.connect(engine.url, '', true));

async function googleWelcome(name) {
  engine.googleGuest = true;
  const answer = await modal(`Hi ${name}`, [h('p', {}, 'Sign in with your Google account to use Skerry. Next time, and on your other devices, you only need your Google account.'),
    h('p', { className: 'soft' }, 'Skerry gets your email address, nothing else. The person who invited you can see it.')], [['Not now', null], ['Continue with Google', true, 'main']], 'google');
  if (answer) googleStart(); else if (answer === null) engine.disconnect();
}

async function googleCode({ code, url }) {
  if (!/^https:\/\/(www\.)?google\.com\//.test(url)) return;
  const turn = googleCode.turn = (googleCode.turn || 0) + 1;
  closeModal('google');
  const box = h('input', { className: 'field code', readOnly: true, value: code, 'aria-label': 'Your code', onfocus: (e) => e.target.select() });
  const answer = await modal('Sign in with Google', [h('p', {}, '1. Copy this code.\n2. Open Google, paste the code and choose your account.\n3. Come back here. Skerry carries on by itself.'), box,
    h('div', { className: 'btns' }, h('button', { type: 'button', className: 'btn', onclick: () => copyText(code) }, 'Copy code'),
      h('a', { className: 'btn main', href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Open Google')),
    h('p', { className: 'soft' }, 'Only enter a code that you see in your own Skerry. Never enter one that somebody sends you.')], [['Cancel', null]], 'google');
  if (turn !== googleCode.turn || answer === undefined) return;
  googleSay('googleCancel');
  if (!engine.ready) engine.disconnect();
}

async function googleProblem(message) {
  const answer = await modal('That did not work', [h('p', {}, message)], [['Close', null], ['Try again', true, 'main']], 'google');
  if (answer) googleStart(); else if (answer === null && !engine.ready) engine.disconnect();
}

async function googleSetup() {
  const r = await formBox('Set up Google sign-in', { id: ['Client ID', ''], secret: ['Client secret', ''] }, 'Save');
  if (r) engine.send('googleSetUp', { id: r.id, secret: r.secret });
}
async function googleForget() {
  if (await confirmBox('Remove Google sign-in?', 'Everyone who signed in with Google is signed out. Your friends then use their invite links again, and you use your key from Skerry Manager. Bookmarks and logins stay.', 'Remove')) engine.send('googleForget');
}

function googleRows() {
  const g = engine.google;
  if (!g?.setUp) return [h('div', { className: 'row' }, h('div', {}, 'Not set up', h('small', {}, 'Needs a free client ID and secret from Google. The README explains how to get them.')), h('button', { className: 'btn main', onclick: googleSetup }, 'Set up'))];
  return [
    h('div', { className: 'row' }, h('div', {}, g.ready ? 'You are signed in' : 'Sign in with your own account', h('small', {}, g.ready ? g.email : 'This also checks that the setup works.')),
      !g.ready && h('button', { className: 'btn main', onclick: googleStart }, 'Sign in with Google')),
    g.ready && h('label', { className: 'row' }, h('div', {}, 'Friends must sign in with Google', h('small', {}, 'Off: an invite link is enough.')),
      h('input', { type: 'checkbox', className: 'switch', checked: g.required, onchange: (e) => engine.send('googleRequire', { on: e.target.checked }) })),
    h('div', { className: 'row' }, h('div', {}, 'Client ID and secret', h('small', {}, 'Saved on your engine')),
      h('div', { className: 'btns' }, h('button', { className: 'btn', onclick: googleSetup }, 'Replace'), h('button', { className: 'btn danger', onclick: googleForget }, 'Remove'))),
  ].filter(Boolean);
}

async function connectDialog() {
  const address = h('input', { className: 'field', value: settings.engineUrl || (sameOriginEngine ? location.origin : ''), placeholder: 'https://my-engine.example.com', inputMode: 'url', autocapitalize: 'off', spellcheck: false });
  const token = h('input', { className: 'field', type: 'password', autocomplete: 'off', placeholder: 'Printed when the engine starts' });
  const keep = h('input', { type: 'checkbox', className: 'switch', checked: false });
  const ok = await modal('Connect an engine', [
    h('p', { className: 'soft' }, 'The engine is real Chromium on a server you run, for example a free GitHub Codespace. The README explains how to start one.'),
    h('label', {}, 'Engine address', address), h('label', {}, 'Access token', token),
    h('label', { className: 'check' }, keep, 'Remember the token on this device'),
  ], [['Cancel', null], ...(sameOriginEngine === 'google' ? [['Sign in with Google', 'google']] : []), ['Connect', true, 'main']], 'connected');
  if (!ok) return;
  if (ok === 'google') { return engine.connect(location.origin, '', true); }
  let url;
  try { url = new URL(/^https?:\/\//.test(address.value.trim()) ? address.value.trim() : `https://${address.value.trim()}`); } catch { return toast('That engine address is not valid.'); }
  if (url.protocol === 'http:' && location.protocol === 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) {
    return toast('Browsers block http engines from an https page. The engine needs an https address.');
  }
  connectTo(url.origin, token.value.trim(), keep.checked);
}

function connectTo(url, token, keep) {
  try { sessionStorage.setItem('skerry.token', token); } catch { /* storage is off */ }
  if (keep) store.set('token', token); else store.remove('token');
  setSetting('engineUrl', url);
  engine.retry = 0;
  engine.connect(url, token);
}

// ---------- a new access token ----------

async function renewToken() {
  if (await confirmBox('Get a new token?', 'The old token stops working straight away. This device switches to the new one by itself. Your other devices need a new link. Your friends’ links keep working.', 'Get new token')) engine.send('renewToken');
}

async function tokenRenewed(token) {
  const kept = !!store.get('token', '');
  engine.secret = token;
  try { sessionStorage.setItem('skerry.token', token); } catch { /* storage is off */ }
  if (kept) store.set('token', token);
  const link = `${engine.url}/#token=${encodeURIComponent(token)}`;
  const copy = (text, done) => copyText(text).then((ok) => ok && toast(done));
  await modal('Your token was changed', [
    h('p', {}, 'The old one no longer works, and this device is already using the new one.'),
    h('div', { className: 'token', 'aria-label': 'Your new token' }, token),
    h('div', { className: 'btns' },
      h('button', { type: 'button', className: 'btn', onclick: () => copy(token, 'Token copied') }, 'Copy token'),
      h('button', { type: 'button', className: 'btn', onclick: () => copy(link, 'Link copied. Open it only on your own devices.') }, 'Copy link for my other device')),
    h('p', { className: 'soft' }, 'It works like a password. Save it somewhere private, and do not send it or a screenshot of it to anyone.'),
  ], [['Done', true, 'main']]);
}

// ---------- VPN ----------

const vpnText = (v) => ({
  off: ['Off', 'Websites see the address of the computer running your engine.'],
  starting: ['Connecting…', 'Pages are blocked until it is ready.'],
  on: ['Connected', `Websites see ${v.ip}.${v.compared ? ' Checked: this is not your engine’s own address.' : ' Skerry could not compare it with your engine’s own address.'}`],
  error: ['Not connected', v.message],
}[v.state]);

function vpnRows() {
  const v = engine.vpn;
  if (!v) return [];
  const [title, detail] = vpnText(v);
  const on = v.state !== 'off';
  return [
    h('div', { className: 'row' }, h('div', {}, title, h('small', {}, detail)),
      engine.owner && (v.saved ? h('button', { className: `btn ${on ? 'danger' : 'main'}`, onclick: on ? vpnOff : () => engine.send('vpn', { on: true }) }, on ? 'Turn off' : 'Turn on')
        : h('button', { className: 'btn main', onclick: vpnSetup }, 'Set up'))),
    engine.owner && v.saved && h('div', { className: 'row' }, h('div', {}, 'VPN file', h('small', {}, 'Saved on your engine')),
      h('div', { className: 'btns' }, h('button', { className: 'btn', onclick: vpnSetup }, 'Replace'), h('button', { className: 'btn danger', onclick: vpnForget }, 'Remove'))),
  ].filter(Boolean);
}

function vpnChanged(next) {
  const before = engine.vpn?.state;
  engine.vpn = next;
  $('#vpn')?.replaceChildren(...vpnRows());
  renderNotice(currentTab());
  if (next.state === 'on' && before !== 'on') toast('VPN connected');
  if (next.state === 'error' && before === 'on') toast('The VPN stopped. Pages are blocked.');
}

async function vpnOff() {
  if (await confirmBox('Turn off the VPN?', 'Websites will see the address of the computer running your engine again. Open pages lose their connection for a moment.', 'Turn off')) engine.send('vpn', { on: false });
}
async function vpnForget() {
  if (await confirmBox('Remove the VPN?', 'This turns the VPN off and deletes its file from your engine. Websites will see your engine’s address again.', 'Remove')) engine.send('vpn', { forget: true });
}
async function vpnSetup() {
  const file = h('input', { type: 'file', className: 'field', 'aria-label': 'VPN file' });
  const text = h('textarea', { className: 'field', rows: 4, placeholder: '[Interface]…', spellcheck: false, autocapitalize: 'off', autocomplete: 'off', 'aria-label': 'Or paste its text' });
  const site = h('button', { type: 'button', className: 'btn', onclick: () => openOutside('https://account.protonvpn.com/downloads') }, 'Open Proton VPN');
  const ok = await modal('Set up the VPN', [
    h('p', {}, 'You need a WireGuard file from a VPN company. Proton VPN has a free plan: sign in there, open Downloads, then WireGuard configuration. Choose Linux, make the file and download it.'), site,
    h('label', {}, 'Choose the file', file), h('label', {}, 'Or paste its text', text),
    h('p', { className: 'soft' }, 'The file works like a password, so do not share it. The VPN company can see which sites are visited.'),
  ], [['Cancel', null], ['Connect', true, 'main']]);
  if (!ok) return;
  const chosen = file.files[0];
  if (chosen && chosen.size > 20_000) return toast('That is not a WireGuard file.');
  const config = chosen ? await chosen.text() : text.value;
  if (config.trim()) engine.send('vpn', { file: config, on: true });
}

// ---------- friends (only the owner of the engine sees this) ----------

const peopleRows = () => engine.people.map((p) => h('div', { className: 'row' },
  h('div', {}, p.name, h('small', {}, `${p.email ? `${p.email} · ` : ''}${p.online ? 'Using Skerry now' : 'Not connected'}`)),
  h('button', { className: 'btn danger', onclick: () => uninvite(p) }, 'Remove')));
function drawPeople() { $('#people')?.replaceChildren(...peopleRows()); }

async function invite() {
  const r = await formBox('Invite a friend', { name: ['Their name', ''] }, 'Make link');
  if (r?.name.trim()) engine.send('invite', { name: r.name });
}

async function uninvite(p) {
  if (await confirmBox(`Remove ${p.name}?`, 'Their link stops working straight away, and their logins and downloads on your engine are deleted.', 'Remove')) engine.send('uninvite', { person: p.id });
}

async function showInvite(name, token) {
  const link = `${engine.url}/#token=${encodeURIComponent(token)}`;
  const box = h('input', { className: 'field', readOnly: true, value: link, 'aria-label': 'Invite link', onclick: (e) => e.target.select() });
  const codespace = /\.app\.github\.dev$/.test(new URL(engine.url).hostname);
  const send = () => (navigator.share ? navigator.share({ url: link }).catch(() => {}) : copyText(link).then((ok) => ok && toast('Link copied')));
  await modal(`Link for ${name}`, [
    h('p', {}, 'Send this only to them. It is shown once, and it works like a password.'), box,
    h('button', { type: 'button', className: 'btn', onclick: send }, navigator.share ? 'Share link' : 'Copy link'),
    codespace && h('p', { className: 'soft' }, 'For the link to work, port 8080 must be Public in the Ports tab of your codespace, and the codespace must be running.'),
    h('p', { className: 'soft' }, 'They browse through your engine, so websites see its address and it uses your hours.'),
  ].filter(Boolean), [['Done', true, 'main']]);
}

function tabMenu(tab, x, y) {
  menu([
    ['reload', 'Reload', () => navigation.reload(tab)],
    ['plus', 'Duplicate', () => newTab(tab.mode, tab.view === 'web' ? tab.url : `skerry://${tab.view}`)],
    null,
    ['stop', 'Close tab', () => closeTab(tab)],
    ['stop', 'Close other tabs', () => { modeTabs(tab.mode).filter((t) => t !== tab).forEach((t) => closeTab(t)); }, modeTabs(tab.mode).length < 2],
  ], x, y);
}

// ===================================================================== my movies

const movies = { info: null, uploads: new Map(), waiting: new Map(), queue: Promise.resolve() };
const movieUrl = (m) => `${engine.url}${movies.info.path}${m.id}`;
function drawMovies() { if (currentTab()?.view === 'movies') renderPage(); }

function chooseMovies() {
  const input = h('input', { type: 'file', multiple: true, accept: 'video/*,.mkv,.m4v' });
  input.onchange = () => addMovies([...input.files]);
  input.click();
}

/** Movies are added one after the other, so each one is finished as early as possible. */
function addMovies(files) {
  for (const file of files) movies.queue = movies.queue.then(() => addMovie(file)).catch((e) => toast(e.message));
}

async function addMovie(file) {
  const ref = Math.random().toString(36).slice(2);
  const answer = await new Promise((resolve) => {
    movies.waiting.set(ref, resolve);
    setTimeout(() => resolve({ error: 'The engine did not answer. Try again.' }), 15_000);
    engine.send('movieAdd', { ref, name: file.name, size: file.size });
  });
  if (answer.error) throw new Error(`${file.name}: ${answer.error}`);
  const { id } = answer;
  const known = () => movies.info?.list.find((m) => m.id === id);
  movies.uploads.set(id, file);
  // Keeps a phone from going to sleep halfway.
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  try {
    if (!known()?.cover) firstPicture(file).then((picture) => picture && sendCover(id, picture)).catch(() => {});
    await uploadMovie(id, file, known);
    toast(`Added ${known()?.name || file.name}`);
  } finally {
    movies.uploads.delete(id);
    lock?.release().catch(() => {});
    engine.send('movies');
  }
}

async function uploadMovie(id, file, known) {
  const PART = 4 * 1024 * 1024;
  let have = known()?.have || 0;
  for (let failed = 0; have < file.size;) {
    if (!known()) throw new Error('The movie was deleted, so adding it stopped.');
    let r = null;
    try {
      r = await fetch(`${movieUrl({ id })}?at=${have}`, { method: 'PUT', body: file.slice(have, have + PART) });
    } catch { /* the connection dropped: try again below */ }
    const reply = r ? await r.json().catch(() => ({})) : {};
    if (r?.status === 507) throw new Error(reply.error);
    if (Number.isInteger(reply.have)) { have = reply.have; failed = r.ok ? 0 : failed + 1; } else failed += 1;
    if (failed > 8) throw new Error('Adding the movie stopped because the connection was lost. Choose the same file again to carry on.');
    if (failed) await new Promise((done) => setTimeout(done, failed * 1000));
    const percent = have / file.size * 100;
    const bar = document.getElementById(`bar-${id}`);
    if (bar) { bar.style.width = `${percent}%`; document.getElementById(`note-${id}`).textContent = `Adding… ${Math.floor(percent)}%`; }
    if (known()) known().have = have;
  }
}

/** Takes a picture from the movie itself. Nothing is looked up online. */
async function firstPicture(file) {
  const video = h('video', { muted: true, playsInline: true, preload: 'auto', src: URL.createObjectURL(file) });
  const event = (name) => new Promise((resolve, reject) => { video.addEventListener(name, resolve, { once: true }); video.addEventListener('error', reject, { once: true }); setTimeout(reject, 15_000); });
  try {
    await event('loadeddata');
    const sought = event('seeked');
    video.currentTime = Math.min(90, (video.duration || 0) * 0.15);
    await sought;
    return await toCover(video, video.videoWidth, video.videoHeight);
  } finally { URL.revokeObjectURL(video.src); video.removeAttribute('src'); video.load(); }
}
function toCover(source, width, height) {
  const scale = Math.min(1, 640 / Math.max(width, height));
  const canvas = h('canvas', { width: Math.round(width * scale), height: Math.round(height * scale) });
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
}
async function sendCover(id, picture) {
  await fetch(`${movieUrl({ id })}.jpg`, { method: 'PUT', body: picture });
  engine.send('movies');
}

function movieMenu(m, x, y) {
  const ready = m.have >= m.size;
  menu([
    ...(ready ? [['play', 'Play', () => playMovie(m)], ['reload', 'Play from the start', () => playMovie(m, true)], null] : []),
    ['edit', 'Rename', async () => { const r = await formBox('Rename movie', { name: ['Name', m.name] }, 'Save'); if (r?.name.trim()) engine.send('movieRename', { id: m.id, name: r.name }); }],
    ['star', 'Change picture', () => {
      const input = h('input', { type: 'file', accept: 'image/*' });
      input.onchange = async () => {
        try { const image = await createImageBitmap(input.files[0]); await sendCover(m.id, await toCover(image, image.width, image.height)); } catch { toast('That picture could not be used.'); }
      };
      input.click();
    }],
    ['trash', 'Delete', async () => { if (await confirmBox(`Delete ${m.name}?`, 'This deletes the copy on your engine. Your original file stays where it is.', 'Delete')) engine.send('movieRemove', { id: m.id }); }],
  ], x, y);
}

/** Plays in the browser you are using, not in the engine, so picture and sound are the original ones. */
function playMovie(m, fromStart = false) {
  const keep = currentTab()?.mode === 'regular' && settings.saveHistory;
  const before = store.get('watched', {})[m.id];
  const problem = h('p', { className: 'cinema-problem', hidden: true, role: 'alert' });
  const video = h('video', { controls: true, autoplay: true, playsInline: true, src: movieUrl(m) });
  const close = () => { note(); video.pause(); video.removeAttribute('src'); video.load(); box.remove(); removeEventListener('keydown', onKey, true); removeEventListener('pagehide', note); drawMovies(); };
  const onKey = (e) => { if (e.key === 'Escape' && !document.fullscreenElement) { e.stopPropagation(); close(); } };
  let noted = 0;
  const note = () => {
    if (!keep || !video.duration || !video.currentTime) return;
    const watched = store.get('watched', {});
    // Nearly at the end, or hardly started: begin again next time.
    if (video.currentTime < 5 || video.currentTime > video.duration * 0.97) delete watched[m.id];
    else watched[m.id] = { at: Math.floor(video.currentTime), of: Math.floor(video.duration) };
    store.set('watched', watched);
  };
  video.addEventListener('loadedmetadata', () => { if (before && !fromStart) video.currentTime = before.at; }, { once: true });
  video.addEventListener('timeupdate', () => { if (Date.now() - noted > 5000) { noted = Date.now(); note(); } });
  video.addEventListener('error', () => {
    problem.hidden = false;
    problem.textContent = video.error?.code === 2 ? 'The connection to your engine was lost. Go back and play it again to carry on.'
      : 'This movie could not be played. Either your engine is not running, or this browser does not know this kind of file. MP4 with H.264 video works almost everywhere.';
  });
  const box = h('div', { className: 'cinema', role: 'dialog', 'aria-label': m.name },
    h('div', { className: 'cinema-bar' }, h('button', { className: 'icon', 'aria-label': 'Back to my movies', onclick: close }, icon('back')), h('strong', {}, m.name)), video, problem);
  addEventListener('keydown', onKey, true);
  addEventListener('pagehide', note);
  document.body.append(box);
  video.focus();
}

// ===================================================================== buttons and shortcuts

// Menus opened from the bottom bar on phones sit above it.
const anchor = (el) => { const b = el.getBoundingClientRect(); return [b.left, b.top > innerHeight / 2 ? 'above' : b.bottom + 6]; };

const actions = {
  newTab: () => newTab(),
  back: () => navigation.back(currentTab()),
  forward: () => navigation.forward(currentTab()),
  reload: () => navigation.reload(currentTab()),
  retry: () => showTab(currentTab()),
  home: () => showHome(currentTab()),
  bookmark: bookmarkCurrent,
  downloads: () => openPage('downloads'),
  mute: () => setSetting('muted', !settings.muted),
  friends: () => social.toggle(),
  watchClose: () => social.leave(),
  shareStop: () => social.stop(),
  fullscreen: () => (document.fullscreenElement ? document.exitFullscreen() : $('#stage').requestFullscreen?.().catch(() => toast('Full screen is not available here.'))),
  keyboard: () => keys.focus(),
  findPrevious: () => find(true),
  findNext: () => find(false),
  findClose: () => { $('#find').hidden = true; focusScreen(); },
  site(el) {
    const s = siteSecurity(currentTab());
    if (!s.text) return focusAddress();
    popover(h('div', { className: 'panel' }, h('div', { className: 'panel-head' }, icon(s.icon), h('h2', {}, s.title)), h('p', {}, s.text)), ...anchor(el));
  },
  modes(el) {
    if (!$('#popover').hidden && $('#popover').dataset.kind === 'modes') return hidePopover();
    const count = (m) => (modeTabs(m).length ? String(modeTabs(m).length) : '');
    menu([['home', 'Regular tabs', () => switchMode('regular'), false, count('regular')], ['mask', 'Private tabs', () => switchMode('private'), false, count('private')]], ...anchor(el), 'modes');
  },
  tabSheet(el) {
    popover(h('div', { className: 'tab-sheet' },
      ...modeTabs().map((tab) => h('div', { className: 'row-line' },
        h('button', { className: `item${tab === currentTab() ? ' current' : ''}`, onclick: () => { hidePopover(); showTab(tab); } }, tabBadge(tab), h('span', {}, tabTitle(tab))),
        iconButton('stop', 'Close tab', () => { closeTab(tab); actions.tabSheet(el); }))),
      h('div', { className: 'rule' }),
      h('button', { className: 'item', onclick: () => { hidePopover(); newTab(); } }, icon('plus'), h('span', {}, 'New tab')),
      h('button', { className: 'item', onclick: () => { hidePopover(); actions.modes(el); } }, icon('mask'), h('span', {}, 'Regular or private tabs'))), ...anchor(el));
  },
  menu(el) {
    if (!$('#popover').hidden && $('#popover').dataset.kind === 'menu') return hidePopover();
    const remote = usesEngine(currentTab());
    const dark = document.documentElement.dataset.theme === 'dark';
    const zoom = remote && h('div', { className: 'zoom' }, h('span', {}, 'Zoom'),
      h('button', { className: 'icon', 'aria-label': 'Zoom out', onclick: () => setZoom(viewport.zoom - 0.1) }, '−'),
      h('b', { className: 'zoom-value' }, `${Math.round(viewport.zoom * 100)}%`),
      h('button', { className: 'icon', 'aria-label': 'Zoom in', onclick: () => setZoom(viewport.zoom + 0.1) }, '+'));
    const volume = engine.ready && h('label', { className: 'zoom' }, h('span', {}, 'Volume'),
      h('input', { type: 'range', min: 0, max: 100, value: settings.volume, oninput: (e) => { settings.muted = false; setSetting('volume', Number(e.target.value)); } }));
    menu([
      ['plus', 'New tab', () => newTab(), false, 'Alt+T'],
      ['mask', 'New private tab', () => newTab('private')],
      null,
      ['star', 'Bookmarks', () => openPage('bookmarks')], ['history', 'History', () => openPage('history')], ['download', 'Downloads', () => openPage('downloads')], ['film', 'My movies', () => openPage('movies')],
      null,
      ...(zoom ? [zoom] : []), ...(volume ? [volume] : []),
      ...(remote ? [['search', 'Find in page', openFind, false, 'Ctrl+F']] : []),
      ...(currentTab().view === 'web' ? [['open', 'Open page in a normal tab', () => openOutside(currentTab().url)]] : []),
      ['expand', 'Full screen', actions.fullscreen],
      [dark ? 'sun' : 'moon', dark ? 'Light mode' : 'Dark mode', () => setSetting('theme', dark ? 'light' : 'dark')],
      null,
      ...(engine.ready ? [['friends', 'Friends and chat', () => social.toggle(true)]] : []),
      ...(engine.ready && engine.owner ? [['plus', 'Invite a friend', invite]] : []),
      ['engine', engine.ready ? 'Engine connected' : 'Connect an engine', () => (engine.state === 'none' || engine.state === 'denied' ? connectDialog() : openPage('settings'))],
      ['settings', 'Settings', () => openPage('settings')],
    ], ...anchor(el), 'menu');
  },
};
addEventListener('click', (e) => {
  const button = e.target.closest?.('[data-act]');
  if (button && !button.disabled) actions[button.dataset.act](button);
});

function openFind() { if (!usesEngine(currentTab())) return; $('#find').hidden = false; $('#find-text').focus(); $('#find-text').select(); }
const find = (backwards) => engine.send('find', { id: currentTab().id, text: $('#find-text').value, backwards });
$('#find').addEventListener('submit', (e) => { e.preventDefault(); find(false); });
$('#find').addEventListener('keydown', (e) => { if (e.key === 'Escape') actions.findClose(); if (e.key === 'Enter') { e.preventDefault(); find(e.shiftKey); } });

// Ctrl+T, Ctrl+W and Ctrl+N belong to the real browser around Skerry, so Alt is used instead.
addEventListener('keydown', (e) => {
  if ($('#dialog').open) return;
  if (e.key === 'Escape' && !$('#popover').hidden) { hidePopover(); e.stopPropagation(); e.preventDefault(); return; }
  const command = isMac ? e.metaKey : e.ctrlKey;
  const code = e.code;
  const web = usesEngine(currentTab());
  let action = null;
  if (e.altKey && !command) action = { KeyT: () => newTab(), KeyW: () => closeTab(currentTab()), ArrowLeft: actions.back, ArrowRight: actions.forward, Home: actions.home }[code];
  else if (command && !e.altKey && !e.shiftKey) {
    action = { KeyL: focusAddress, KeyD: bookmarkCurrent, KeyR: actions.reload, KeyH: () => openPage('history') }[code]
      || (web && { KeyF: openFind, Equal: () => setZoom(viewport.zoom + 0.1), Minus: () => setZoom(viewport.zoom - 0.1), Digit0: () => setZoom(1) }[code]);
  } else if (code === 'F5' && !command) action = actions.reload;
  if (!action || (isMac && e.altKey && code.startsWith('Arrow') && e.target.matches('input'))) return;
  e.preventDefault();
  e.stopPropagation();
  action();
}, true);

// ===================================================================== start

let sameOriginEngine = false;

/** Browsers keep separate storage for "localhost" and "127.0.0.1", so the token and bookmarks
 * would seem to be forgotten. Always use the one that Skerry Manager opens. */
async function oneAddress() {
  if (location.hostname !== 'localhost' || location.protocol !== 'http:' || settings.engineUrl) return false;
  const other = `http://127.0.0.1${location.port ? `:${location.port}` : ''}`;
  try { await fetch(`${other}/api/health`, { mode: 'no-cors', signal: AbortSignal.timeout(2000) }); } catch { return false; }
  location.replace(`${other}/${location.hash}`);
  return true;
}

/** One part of starting up. If it fails, the rest still runs, so nobody is left with an empty window. */
function step(work) { try { return work(); } catch (e) { console.error(e); return undefined; } }

async function start() {
  if (await oneAddress()) return;
  // A link such as https://engine/#token=… connects by itself. The token is removed from the address straight away.
  const linkToken = new URLSearchParams(location.hash.slice(1)).get('token');
  const tidy = () => window.history.replaceState(null, '', location.pathname);
  if (linkToken) step(tidy);
  // Some browsers keep showing the old address when it changes while the page is still loading.
  if (linkToken) addEventListener('load', () => setTimeout(() => step(tidy), 300), { once: true });

  step(applySettings);
  step(checkAway);
  const saved = step(() => (settings.restoreTabs ? store.get('tabs', null) : null));
  step(() => {
    for (const t of saved?.list || []) {
      if (t?.view === 'web' ? /^https?:/.test(t.url) : t?.view in PAGES) {
        addTab({ id: t.id, mode: 'regular', url: t.url, title: t.title, view: t.view, ...(t.view === 'web' ? { trail: [t.url], position: 0 } : {}) });
      }
    }
  });
  // Show something before asking the network anything: an answer can be slow or never come.
  step(() => { const tab = findTab(saved?.current) || modeTabs()[0]; if (tab) showTab(tab); else newTab('regular'); });

  const web = /^https?:$/.test(location.protocol) && !location.hostname.endsWith('.github.io');
  const here = web && (linkToken || settings.engineUrl === location.origin || !settings.engineUrl);
  const token = linkToken || engine.token();
  if (here && token) {
    sameOriginEngine = true;
    connectTo(location.origin, token, linkToken ? true : !!store.get('token', ''));
  } else if (settings.engineUrl && token) engine.connect(settings.engineUrl, token);
  if (web && !sameOriginEngine) {
    try {
      const health = await (await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) })).json();
      sameOriginEngine = health.app === 'skerry-engine' && (health.google ? 'google' : true);
    } catch { /* an ordinary web host */ }
    if (sameOriginEngine && here && !engine.token()) connectDialog();
  }
}

start();
