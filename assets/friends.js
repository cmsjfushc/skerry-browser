// The Friends panel: friends, chat and screen sharing. The engine's side is backend/friends.js.
// This file is loaded before script.js and uses its helpers ($, h, icon, engine, toast, ...).

const social = {
  info: null, open: false, chatWith: '', items: [], drafts: {}, typing: 0, typed: 0,

  person(id) { return social.info?.list.find((p) => p.id === id); },

  receive(m) {
    switch (m.t) {
      case 'friends': {
        const before = social.info;
        social.info = m;
        $('#friends-button').hidden = false;
        if (before) for (const p of m.list) {
          const old = before.list.find((x) => x.id === p.id);
          if (p.state === 'asks' && old?.state !== 'asks') toast(`${p.name} wants to be friends`);
          if (p.state === 'friend' && old?.state === 'asked') toast(`You and ${p.name} are now friends`);
          if (p.sharing && !old?.sharing) toast(`${p.name} is sharing their screen with you`);
        }
        if (social.chatWith && social.person(social.chatWith)?.state !== 'friend') social.chatWith = '';
        social.draw();
        break;
      }
      case 'chat': if (m.id === social.chatWith) { social.items = m.items; social.drawItems(true); } break;
      case 'chatItem': social.arrived(m); break;
      case 'chatTyping': if (m.id === social.chatWith) { social.typing = Date.now(); social.drawTyping(); setTimeout(social.drawTyping, 3100); } break;
      case 'shareWatchers': share.setWatchers(m.names); break;
      case 'shareWhole': share.whole = true; share.again(); break;
      case 'shareGot': share.queue = share.queue.filter((q) => q.at > m.at); break;
      case 'shareSlow': share.slower(); break;
      case 'shareEnd': social.stop(); break;
      case 'shareOver': if (watch.id === m.id) { watch.close(); toast(`${social.person(m.id)?.name || 'Your friend'} stopped sharing`); } break;
    }
  },
  arrived({ id, item }) {
    const reading = social.open && social.chatWith === id && !document.hidden;
    if (social.chatWith === id) { social.items.push(item); social.typing = 0; social.drawItems(); social.drawTyping(); }
    if (item.by === social.info?.me) return;
    if (reading) return engine.send('chatSend', { id, seen: true });
    const p = social.person(id);
    if (!p) return;
    p.unread++;
    toast(`${p.name}: ${item.text.length > 80 ? `${item.text.slice(0, 80)}…` : item.text}`);
    if (!social.chatWith) social.draw(); else social.drawCount();
  },
  offline() {
    social.stop();
    watch.close();
    social.info = null;
    $('#friends-button').hidden = true;
    social.toggle(false);
  },

  // ---------- the panel ----------

  toggle(show = !social.open) {
    social.open = show;
    $('#friends').hidden = !show;
    if (!show) { social.chatWith = ''; $('#friends').replaceChildren(); return; }
    social.draw();
  },
  show(id) {
    social.chatWith = id;
    social.items = [];
    const p = social.person(id);
    if (p) p.unread = 0;
    social.draw();
    engine.send('chatOpen', { id });
    if (!matchMedia('(pointer: coarse)').matches) $('#chat-text')?.focus();
  },
  drawCount() {
    const n = (social.info?.list || []).reduce((sum, p) => sum + (p.state === 'asks' ? 1 : p.unread), 0);
    $('#friends-count').hidden = !n;
    $('#friends-count').textContent = n > 9 ? '9+' : n;
    $('#friends-button').setAttribute('aria-label', n ? `Friends, ${n} new` : 'Friends');
  },
  draw() {
    social.drawCount();
    if (!social.open || !social.info) return;
    if (!social.chatWith) return $('#friends').replaceChildren(...social.listView());
    const draft = $('#chat-text');
    const kept = draft ? { focus: document.activeElement === draft, at: draft.selectionStart } : null;
    $('#friends').replaceChildren(...social.chatView());
    social.drawItems(true);
    social.drawTyping();
    if (kept?.focus) { $('#chat-text').focus(); $('#chat-text').setSelectionRange(kept.at, kept.at); }
  },

  head: (title, back, extra) => h('div', { className: 'friends-head' }, back && iconButton('back', 'All friends', () => { social.chatWith = ''; social.draw(); }), h('h2', {}, title), extra, iconButton('stop', 'Close', () => social.toggle(false))),
  face: (p) => h('span', { className: `face${p.online ? ' online' : ''}`, 'aria-hidden': 'true' }, [...p.name][0]?.toUpperCase() || '?'),

  listView() {
    const { signedIn, list, name, me } = social.info;
    if (!signedIn) {
      return [social.head('Friends'), h('p', { className: 'soft' }, engine.owner ? 'Sign in with Google in Settings first. Then you can add friends, chat and share your screen.' : 'Sign in with Google to add friends, chat and share your screen.'),
        engine.owner && h('button', { className: 'btn main', onclick: () => openPage('settings') }, 'Open Settings')].filter(Boolean);
    }
    const of = (...states) => list.filter((p) => states.includes(p.state)).sort((a, b) => b.sharing - a.sharing || b.unread - a.unread || b.online - a.online || a.name.localeCompare(b.name));
    const line = (p, note, ...buttons) => h('div', { className: 'friend' }, social.face(p), h('div', {}, p.name, h('small', {}, note)), ...buttons);
    const group = (title, rows) => (rows.length ? [h('h3', {}, title), ...rows] : []);
    const asks = of('asks').map((p) => line(p, 'Wants to be friends',
      h('button', { className: 'btn main', onclick: () => engine.send('friendAdd', { id: p.id }) }, 'Accept'), iconButton('stop', `Refuse ${p.name}`, () => engine.send('friendRemove', { id: p.id }))));
    const friends = of('friend').map((p) => h('button', { className: 'friend', onclick: () => social.show(p.id) }, social.face(p),
      h('div', {}, p.name, h('small', {}, p.sharing ? 'Sharing their screen' : p.online ? 'Online' : 'Offline')), p.unread > 0 && h('b', { className: 'count' }, p.unread)));
    const others = of('none', 'asked').map((p) => (p.state === 'asked' ? line(p, 'Request sent', h('button', { className: 'btn', onclick: () => engine.send('friendRemove', { id: p.id }) }, 'Cancel'))
      : line(p, 'On this Skerry', h('button', { className: 'btn', onclick: () => engine.send('friendAdd', { id: p.id }) }, 'Add friend'))));
    return [social.head('Friends'), ...group('Requests', asks), ...group('Your friends', friends), ...group('Add friends', others),
      !list.length && h('p', { className: 'soft' }, engine.owner ? 'Nobody else has signed in yet. Invite someone, and they show up here after they sign in with Google.' : 'Nobody else has signed in yet.'),
      h('p', { className: 'soft fine' }, `Others see you as ${name}. `, me === 'owner' && h('button', { className: 'textlink', onclick: social.rename }, 'Change name'))].filter(Boolean);
  },
  async rename() {
    const r = await formBox('Your name', { name: ['What your friends see', social.info.name === 'Owner' ? '' : social.info.name] }, 'Save');
    if (r?.name.trim()) engine.send('friendName', { name: r.name });
  },

  chatView() {
    const p = social.person(social.chatWith);
    const box = h('textarea', { id: 'chat-text', className: 'field', rows: 1, maxLength: 2000, placeholder: `Message ${p.name}`, 'aria-label': `Message ${p.name}`, enterKeyHint: 'send', value: social.drafts[p.id] || '',
      oninput: () => {
        social.drafts[p.id] = box.value;
        if (box.value && Date.now() - social.typed > 2000) { social.typed = Date.now(); engine.send('chatTyping', { id: p.id }); }
      },
      onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } } });
    const send = () => {
      if (!box.value.trim() || !engine.ready) return;
      engine.send('chatSend', { id: p.id, text: box.value });
      box.value = social.drafts[p.id] = '';
      box.focus();
    };
    const sharing = share.to.has(p.id);
    return [
      social.head(p.name, true, iconButton('trash', `Remove ${p.name}`, async () => { if (await confirmBox(`Remove ${p.name}?`, 'You stop being friends, and your chat is deleted for both of you.', 'Remove')) engine.send('friendRemove', { id: p.id }); })),
      h('div', { className: 'chat-tools' }, h('span', { className: 'soft' }, p.online ? 'Online' : 'Offline'),
        p.sharing && h('button', { className: 'btn main', onclick: () => watch.start(p) }, icon('screen'), 'Watch'),
        share.possible && h('button', { className: `btn${sharing ? ' danger' : ''}`, disabled: !p.online && !sharing, onclick: () => (sharing ? social.stop() : share.start(p)) }, icon('screen'), sharing ? 'Stop sharing' : 'Share screen')),
      h('div', { id: 'chat-items', role: 'log', 'aria-label': `Chat with ${p.name}` }),
      h('p', { id: 'chat-typing', className: 'soft' }),
      h('form', { className: 'chat-form', onsubmit: (e) => { e.preventDefault(); send(); } }, box, h('button', { className: 'icon', 'aria-label': 'Send', title: 'Send' }, icon('send'))),
    ];
  },
  drawTyping() { const el = $('#chat-typing'); if (el) el.textContent = Date.now() - social.typing < 3000 ? `${social.person(social.chatWith)?.name || ''} is typing…` : ''; },
  drawItems(jump) {
    const box = $('#chat-items');
    if (!box) return;
    const atEnd = jump || box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    let day = '';
    box.replaceChildren(...social.items.flatMap((item) => {
      const date = new Date(item.at), today = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      const parts = item.text.split(/(https?:\/\/[^\s<>"]+)/).map((s, i) => (i % 2 ? h('button', { className: 'textlink', onclick: () => newTab(undefined, s) }, s) : s));
      const row = h('div', { className: `chat-item${item.by === social.info?.me ? ' mine' : ''}`, title: date.toLocaleString() }, h('p', {}, ...parts), h('time', {}, date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })));
      return today === day ? [row] : [h('div', { className: 'chat-day' }, day = today), row];
    }), ...(social.items.length ? [] : [h('p', { className: 'soft chat-day' }, 'Say hi!')]));
    if (atEnd) box.scrollTop = box.scrollHeight;
  },

  // ---------- used from script.js ----------
  packet: (buffer) => watch.packet(buffer),
  leave: () => watch.close(true),
  stop: () => share.stop(),
};

// ===================================================================== sharing your screen

const share = {
  to: new Set(), stream: null, encoder: null, watchers: [], queue: [], last: null, whole: true, rate: 4_000_000, began: 0, lastWhole: 0, audio: null, busy: false,
  possible: !!navigator.mediaDevices?.getDisplayMedia && 'VideoEncoder' in window,

  async start(p) {
    if (share.busy) return;
    if (!share.stream) {
      share.busy = true;
      try {
        share.stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
          audio: !share.silent && { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: 'include', selfBrowserSurface: 'include',
        });
      } catch (e) {
        if (e.name === 'NotReadableError' && !share.silent) { share.silent = true; toast('The sound could not be shared. Press Share screen again to share without it.'); }
        else if (e.name !== 'NotAllowedError') toast('This browser could not share the screen.');
        return;
      } finally { share.busy = false; }
      if (!engine.ready) return share.stop();
      share.capture();
    }
    share.to.add(p.id);
    engine.send('shareStart', { id: p.id });
    share.show();
    social.draw();
  },
  stop() {
    share.silent = false;
    if (!share.stream && !share.to.size) return;
    share.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    share.reader?.cancel().catch(() => {});
    clearInterval(share.timer);
    share.last?.close();
    if (share.encoder?.state !== 'closed') share.encoder?.close();
    share.audio?.close();
    Object.assign(share, { stream: null, reader: null, encoder: null, audio: null, last: null, watchers: [], queue: [] });
    share.to.clear();
    engine.send('shareStop');
    share.show();
    social.draw();
  },
  show() {
    const names = [...share.to].map((id) => social.person(id)?.name).filter(Boolean).join(' and ');
    $('#sharing').hidden = !share.stream;
    $('#sharing-text').textContent = share.watchers.length ? `${share.watchers.join(' and ')} can see your screen` : `Sharing your screen with ${names}. Waiting for them to watch.`;
  },
  setWatchers(names) {
    share.watchers = names;
    share.whole = true;
    if (share.stream) { share.show(); share.again(); }
  },

  async capture() {
    const stream = share.stream;
    const [track] = stream.getVideoTracks();
    track.contentHint = 'motion';
    track.onended = () => social.stop();             // "Stop sharing" in the browser's own bar
    Object.assign(share, { began: performance.now(), whole: true, rate: 4_000_000, raised: 0 });
    share.listen(stream);
    if ('MediaStreamTrackProcessor' in window) {      // also runs while Skerry is behind another window
      share.reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
      try {
        for (;;) {
          const { value, done } = await share.reader.read();
          if (done || share.stream !== stream) { value?.close(); break; }
          share.frame(value);
        }
      } catch { /* stopped */ }
      return;
    }
    const video = h('video', { muted: true, playsInline: true, srcObject: stream });
    await video.play().catch(() => {});
    if (share.stream !== stream) return;
    share.timer = setInterval(() => { if (video.videoWidth) share.frame(new VideoFrame(video, { timestamp: performance.now() * 1000 })); }, 33);
  },
  frame(frame) {
    share.last?.close();
    share.last = frame.clone();
    share.encode(frame);
    frame.close();
  },
  /** Sends the last picture again as a whole one. A screen where nothing moves gives no new pictures. */
  again() { setTimeout(() => { if (share.whole && share.last) share.encode(share.last); }, 60); },

  encode(frame) {
    if (!share.watchers.length || !engine.ready) return;
    const now = performance.now();
    // Skipping a picture is better than sending it late.
    const late = share.queue.length && now - share.queue[0].time > 700;
    if (late || engine.socket.bufferedAmount > 400_000 || share.encoder?.encodeQueueSize > 2) {
      if (late || engine.socket.bufferedAmount > 400_000) share.slower();
      if (share.queue.length && now - share.queue[0].time > 4000) share.queue = [];
      return;
    }
    const width = frame.displayWidth & ~1, height = frame.displayHeight & ~1;
    if (width < 2 || height < 2) return;
    if (!share.encoder || share.encoder.state === 'closed') {
      share.encoder = new VideoEncoder({ output: share.output, error: () => { share.encoder = null; share.whole = true; } });
      share.set = '';
    }
    if (now - share.raised > 5000) { share.raised = now; share.rate = Math.min(6_000_000, share.rate * 1.25); }
    const set = `${width}x${height}@${Math.round(share.rate / 250_000)}`;
    if (set !== share.set) {
      share.encoder.configure({ codec: 'vp8', width, height, bitrate: Math.round(share.rate), framerate: 30, latencyMode: 'realtime' });
      if (share.set.split('@')[0] !== set.split('@')[0]) share.whole = true;
      share.set = set;
    }
    const at = Math.round(now - share.began);
    const keyFrame = share.whole;
    share.whole = false;
    const stamped = new VideoFrame(frame, { timestamp: at * 1000 });
    share.encoder.encode(stamped, { keyFrame });
    stamped.close();
  },
  output(chunk) {
    const at = Math.round(chunk.timestamp / 1000);
    const packet = new Uint8Array(6 + chunk.byteLength);
    packet[0] = 3;
    packet[1] = chunk.type === 'key' ? 1 : 0;
    new DataView(packet.buffer).setUint32(2, at, true);
    chunk.copyTo(packet.subarray(6));
    share.queue.push({ at, time: performance.now() });
    if (engine.ready) engine.socket.send(packet);
  },
  slower() {
    const now = performance.now();
    if (now - (share.slowed || 0) < 1000) return;
    share.slowed = share.raised = now;
    share.rate = Math.max(300_000, share.rate * 0.6);
  },

  async listen(stream) {
    if (!stream.getAudioTracks().length) return;
    try {
      const context = share.audio = new AudioContext({ sampleRate: 48000 });
      await context.audioWorklet.addModule('assets/capture.js');
      if (share.audio !== context) return;
      const node = new AudioWorkletNode(context, 'capture', { numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit' });
      node.port.onmessage = ({ data }) => {
        if (!share.watchers.length || !engine.ready || engine.socket.bufferedAmount > 400_000) return;
        const packet = new Uint8Array(6 + data.byteLength);
        packet[0] = 4;
        packet.set(new Uint8Array(data.buffer), 6);
        engine.socket.send(packet);
      };
      context.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(node);
    } catch { toast('The sound could not be shared. The picture still works.'); }
  },
};

// ===================================================================== watching a friend's screen

const watch = {
  id: '', decoder: null, need: true,

  async start(p) {
    if (watch.id === p.id) return;
    const able = 'VideoDecoder' in window && (await VideoDecoder.isConfigSupported({ codec: 'vp8' }).catch(() => null))?.supported;
    if (!able) return toast('This browser cannot show shared screens. Update it, or try Chrome, Edge or Brave.');
    watch.close();
    watch.id = p.id;
    watch.need = true;
    $('#watch-name').textContent = `${p.name}’s screen`;
    $('#watch-text').textContent = 'Waiting for the picture…';
    $('#watch').hidden = false;
    if (matchMedia('(max-width: 720px)').matches) social.toggle(false);
    engine.send('shareWatch', { id: p.id });
  },
  close(tell) {
    if (!watch.id) return;
    if (tell) engine.send('shareLeave');
    watch.id = '';
    if (watch.decoder?.state !== 'closed') watch.decoder?.close();
    watch.decoder = null;
    $('#watch').hidden = true;
    const canvas = $('#watch-canvas');
    canvas.width = canvas.height = 1;
  },
  packet(buffer) {
    if (!watch.id) return;
    const view = new DataView(buffer);
    if (view.getUint8(0) === 4) return sound.play(new Int16Array(buffer.slice(6)), 2);
    const whole = view.getUint8(1) === 1, at = view.getUint32(2, true);
    if (watch.need && !whole) return;
    if (!watch.decoder || watch.decoder.state === 'closed') {
      watch.decoder = new VideoDecoder({ output: watch.show, error: () => { watch.decoder = null; watch.need = true; } });
      watch.decoder.configure({ codec: 'vp8', optimizeForLatency: true });
    }
    watch.need = false;
    try { watch.decoder.decode(new EncodedVideoChunk({ type: whole ? 'key' : 'delta', timestamp: at * 1000, data: new Uint8Array(buffer, 6) })); } catch { watch.need = true; }
  },
  show(frame) {
    if (watch.id) {
      const canvas = $('#watch-canvas');
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
      canvas.getContext('2d', { alpha: false }).drawImage(frame, 0, 0);
      $('#watch-text').textContent = '';
      engine.send('shareSeen', { at: Math.round(frame.timestamp / 1000) });
    }
    frame.close();
  },
};
