// Cogon Meatshop — offline attendance kiosk.
// Records name + photo + time on THIS device (works with no internet). "SYNC" sends everything to the
// payroll Google Sheet (Logs + DTR) and the photos to Google Drive. No accounts, no server of our own.
import { takeStampedPhoto, consentNotice } from './camera.js';
import { makeZip, dataUrlToBytes } from './zip.js';
import { qrCanvas } from './qr.js';

const VERSION = '2.5';
const TZ = 'Asia/Manila';
const LABEL = { in: 'Time In', break_out: 'Break Out', break_in: 'Break In', out: 'Time Out' };
const TL = { in: 'Pasok', break_out: 'Break', break_in: 'Balik', out: 'Uwi' };
const ICON = { in: '🟢', break_out: '☕', break_in: '🔙', out: '🔴' };
const NEXT = { null: ['in'], in: ['break_out', 'out'], break_out: ['break_in'], break_in: ['break_out', 'out'], out: [] };
const BATCH = 6;               // photos per upload request
const KEEP_PHOTO_DAYS = 3;     // synced photos stay on the tablet this long, then only the record is kept
const KEEP_RECORD_DAYS = 40;   // synced records are cleared after this

// ---------------- small helpers ----------------
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ls = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } },
};
const fmt = (ts, o) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, ...o }).format(new Date(ts));
const dayKey = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
const timeStr = (ts) => fmt(ts, { hour: 'numeric', minute: '2-digit' });
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const initials = (n) => String(n).trim().split(/\s+/).filter((w) => /[A-Za-zÑñ]/.test(w[0])).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
const firstLetter = (n) => (String(n).trim()[0] || '#').toUpperCase();
// ---------------- install as an app (Chrome) ----------------
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
addEventListener('appinstalled', () => { installEvt = null; toast('Installed ✓ Open it from the home screen.', 'ok'); });
const installed = () => matchMedia('(display-mode: fullscreen)').matches || matchMedia('(display-mode: standalone)').matches;

// ---------------- shop location lock (GPS) ----------------
// The device keeps reading its location quietly in the background, so a punch never waits for GPS.
// If the last reading says the device is outside the shop's circle → the punch is blocked.
// GPS comes from satellites, so it works even with no internet (the first reading can take a minute).
const geo = {
  cfg: () => ls.get('geo', { on: false, lat: null, lng: null, radius: 100, noFix: 'allow' }),
  last: null, err: '', watching: null,
  start(force = false) {
    if ((!force && !this.cfg().on) || this.watching != null || !navigator.geolocation) return;
    this.watching = navigator.geolocation.watchPosition(
      (p) => { this.last = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() }; this.err = ''; },
      (e) => { this.err = e.code === 1 ? 'Location permission is blocked' : e.code === 2 ? 'Location is OFF or no GPS signal' : 'GPS is taking long'; },
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 60000 });
  },
  stop() { if (this.watching != null) navigator.geolocation.clearWatch(this.watching); this.watching = null; },
  dist(a, b) { // metres between two points
    const R = 6371000, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  },
  // → { ok, note }   note goes to the sheet's Logs (Location column)
  check() {
    const g = this.cfg();
    if (!g.on || g.lat == null) return { ok: true, note: '' };
    const f = this.last;
    if (!f || Date.now() - f.t > 3 * 60000) {
      return g.noFix === 'block' ? { ok: false, why: 'nofix', note: 'NO GPS' } : { ok: true, note: '⚠ NO GPS (' + (this.err || 'no reading yet') + ')' };
    }
    const d = Math.round(this.dist(g, f)), slack = Math.min(f.acc, 50);   // forgive weak indoor GPS a little
    return d <= g.radius + slack ? { ok: true, note: `Inside · ${d} m` } : { ok: false, why: 'outside', d, note: `OUTSIDE · ${d} m` };
  },
};
// ---------------- tablet code: a QR on the company tablet that changes every minute ----------------
// The tablet signs "minute number" with a private key that never leaves the tablet. Staff phones get only the
// matching public key (in their setup QR), so they can CHECK a code offline but can never MAKE one.
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
const EC = { name: 'ECDSA', namedCurve: 'P-256' }, SIG = { name: 'ECDSA', hash: 'SHA-256' };
const minuteNow = () => Math.floor(Date.now() / 60000);
const codeMsg = (m) => new TextEncoder().encode('cogon-ck|' + m);
async function tabletKey() {
  let k = ls.get('signkey', null);
  if (!k) {
    const kp = await crypto.subtle.generateKey(EC, true, ['sign', 'verify']);
    k = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
    ls.set('signkey', k);
  }
  return k;
}
async function makeCode() {
  const k = await tabletKey(), m = minuteNow();
  const key = await crypto.subtle.importKey('jwk', k.priv, EC, false, ['sign']);
  return `CK1.${m}.${b64u(await crypto.subtle.sign(SIG, key, codeMsg(m)))}`;
}
async function checkCode(text) {   // '' = good, otherwise the reason
  const m = /^CK1\.(\d+)\.([\w-]+)$/.exec(String(text || '').trim());
  if (!m) return 'That is not the shop tablet code';
  if (Math.abs(+m[1] - minuteNow()) > 2) return 'Old code. Scan the code on the tablet screen now.';
  if (!cfg.tabletKey) return 'This phone is not linked to the tablet. Ask the admin to set it up again.';
  try {
    const key = await crypto.subtle.importKey('raw', unb64u(cfg.tabletKey), EC, false, ['verify']);
    return (await crypto.subtle.verify(SIG, key, unb64u(m[2]), codeMsg(m[1]))) ? '' : 'Wrong code';
  } catch { return 'Wrong code'; }
}
// staff phone: open the back camera and wait for a valid tablet code
function scanTabletCode() {
  return new Promise(async (resolve) => {
    if (!('BarcodeDetector' in window)) { alert('This phone cannot scan codes. Please clock in on the shop tablet.'); return resolve(null); }
    const ov = document.createElement('div');
    ov.className = 'scan-ov';
    ov.innerHTML = `<p class="scan-t">📲 Scan the code on the shop tablet<br><small>Itutok ang camera sa QR ng tablet</small></p>
      <video playsinline muted autoplay></video><p class="scan-msg"></p><button class="ghost">✕ Cancel</button>`;
    document.body.appendChild(ov);
    let stream = null, done = false, t = 0;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); stream?.getTracks().forEach((x) => x.stop()); ov.remove(); resolve(v); };
    ov.querySelector('button').onclick = () => finish(null);
    setTimeout(() => finish(null), 90000);
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }); }
    catch { alert('Camera is blocked. Allow the camera for this site.'); return finish(null); }
    const v = ov.querySelector('video'); v.srcObject = stream; v.play().catch(() => {});
    const det = new BarcodeDetector({ formats: ['qr_code'] });
    const loop = async () => {
      if (done) return;
      try {
        for (const c of await det.detect(v)) {
          const err = await checkCode(c.rawValue);
          if (!err) return finish(c.rawValue);
          ov.querySelector('.scan-msg').textContent = '⚠ ' + err;
        }
      } catch { /* keep trying */ }
      t = setTimeout(loop, 250);
    };
    loop();
  });
}
// company tablet: show the changing code full screen
function renderCode() {
  clearTimeout(homeTimer);
  app.innerHTML = shell(`<main class="center">
    <h1>📲 Staff phone code</h1>
    <p class="sub">Staff: tap Time In on your phone, then point it here. · Itutok ang phone dito.</p>
    <div id="qr" class="qrbox"></div>
    <p class="sub" id="cd"></p>
    <button class="primary" id="back">← Back</button>
  </main>`, { bar: false });
  tick();
  let shown = -1;
  const draw = async () => {
    if (!$('#qr')) return clearInterval(iv);
    const m = minuteNow();
    if (m !== shown) { shown = m; const c = qrCanvas(await makeCode(), 8); c.style.maxWidth = 'min(80vw, 440px)'; c.style.height = 'auto'; $('#qr').replaceChildren(c); }
    $('#cd').textContent = `Changes in ${60 - new Date().getSeconds()} s`;
  };
  const iv = setInterval(draw, 1000); draw();
  $('#back').onclick = () => { clearInterval(iv); renderHome(); };
  goHome(5 * 60000);
}

// ---------------- group photo (company devices only, confirmed with the admin PIN) ----------------
const hhmm = (ts) => fmt(ts, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
// who can do each group action right now (based on their last punch today)
const GROUP_OK = { in: [undefined, 'out'], break_out: ['in', 'break_in'], break_in: ['break_out'], out: ['in', 'break_in', 'break_out'] };
const GROUP_TL = { in: 'Sabay-sabay na pasok', break_out: 'Sabay-sabay na break', break_in: 'Sabay-sabay na balik', out: 'Sabay-sabay na uwi' };
const groupTypes = () => ['in', 'break_out', 'break_in', 'out'];
const eligible = (type) => roster.staff.filter((p) => GROUP_OK[type].includes(lastToday(p.name)?.type));
// Group photos have their own password (⚙︎ → Group photo password). Until one is set, the admin PIN is used.
const groupPin = () => ls.get('groupPin', '');
// hidden-typing password box (staff are standing around the tablet) → resolves the typed text, or null if cancelled
function askSecret(title, sub = '') {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'pw-ov';
    ov.innerHTML = `<form class="pw-box"><h2>${esc(title)}</h2><p class="sub">${esc(sub)}</p>
      <input id="pw-in" type="password" autocomplete="new-password">
      <div class="row"><button type="button" class="ghost" id="pw-no">Cancel</button><button class="primary" id="pw-ok">OK</button></div></form>`;
    document.body.appendChild(ov);
    const inp = ov.querySelector('#pw-in');
    const done = (v) => { ov.remove(); resolve(v); };
    ov.querySelector('#pw-no').onclick = () => done(null);
    ov.querySelector('form').onsubmit = (e) => { e.preventDefault(); done(inp.value.trim()); };
    inp.focus();
  });
}
async function groupOk(what) {   // → who approved, or '' if not allowed
  const own = groupPin(), need = own || cfg?.pin;
  if (!need) return 'No PIN set';
  const v = await askSecret(own ? '🔒 Group photo password' : '🔒 Admin PIN', what);
  if (v === null) return '';
  if (v === need) return own ? 'Group password' : 'Admin PIN';
  toast(own ? 'Wrong group photo password' : 'Wrong PIN', 'err');
  return '';
}
async function setGroupPin() {
  const v = await askSecret('New group photo password', 'At least 4 letters or numbers. Must be different from the admin PIN.');
  if (v === null) return;
  if (v.length < 4) return toast('Use at least 4 letters or numbers', 'err');
  if (v === cfg.pin) return toast('Must be different from the admin PIN', 'err');
  const again = await askSecret('Type it again', 'To make sure there is no typing mistake.');
  if (again === null) return;
  if (again !== v) return toast('The two did not match. Try again.', 'err');
  ls.set('groupPin', v);
  toast('Group photo password saved ✓', 'ok');
  renderMenu();
}
function renderGroupMenu() {
  clearTimeout(homeTimer);
  const opts = groupTypes().map((t) => ({ t, n: eligible(t).length }));
  app.innerHTML = shell(`<main class="center">
    <h1>👥 Group photo · Sabay-sabay</h1>
    <p class="sub">One photo for several staff. Choose what the group is doing. It needs the group photo password.</p>
    <div class="acts">${opts.map(({ t, n }) => `<button class="act ${t}" data-t="${t}" ${n ? '' : 'disabled'}>${ICON[t]} Group ${LABEL[t]}<small>${n} staff can</small></button>`).join('')}</div>
    <button class="ghost" id="back">← Back</button>
  </main>`, { bar: false });
  tick();
  $('#back').onclick = renderHome;
  app.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => renderGroup(b.dataset.t));
  goHome(60000);
}
function renderGroup(type = 'out', sel = new Set()) {
  clearTimeout(homeTimer);
  const list = eligible(type).sort((a, b) => a.name.localeCompare(b.name));
  app.innerHTML = shell(`<main>
    <h1>👥 Group ${LABEL[type]} <small>· ${GROUP_TL[type]}</small></h1>
    <p class="sub">Tap everyone who is in the group photo. Only staff who can ${LABEL[type]} right now are shown.</p>
    <div class="names">${list.map((p) => `<button class="name pick ${sel.has(p.name) ? 'on' : ''}" data-n="${esc(p.name)}"><span class="av" style="background:${colorFor(p.name)}">${sel.has(p.name) ? '✓' : esc(initials(p.name))}</span><span class="nm">${esc(p.name)}<small>${esc(p.position || '')}</small></span></button>`).join('') || '<p class="hint">Nobody can do this right now.</p>'}</div>
    <div class="row">
      <button class="ghost" id="all">${sel.size === list.length && list.length ? 'Clear all' : 'Select all'}</button>
      <button class="ghost" id="back">Cancel</button>
      <button class="primary" id="go" ${sel.size ? '' : 'disabled'}>📷 Take group photo (${sel.size})</button>
    </div>
  </main>`, { bar: false });
  tick();
  app.querySelectorAll('[data-n]').forEach((b) => b.onclick = () => { const n = b.dataset.n; sel.has(n) ? sel.delete(n) : sel.add(n); renderGroup(type, sel); });
  $('#all').onclick = () => renderGroup(type, sel.size === list.length ? new Set() : new Set(list.map((p) => p.name)));
  $('#back').onclick = renderGroupMenu;
  $('#go').onclick = () => groupShot(list.filter((p) => sel.has(p.name)), type);
  goHome(120000);
}
async function groupShot(people, type = 'out') {
  const where = geo.check();
  if (!where.ok) return renderBlocked({ name: `${people.length} staff` }, where);
  const shot = await takeStampedPhoto({ stamp: { name: `Group ${LABEL[type]} · ${people.length} staff`, type, company: roster.company, place: cfg.device },
    facingKey: 'kiosk_cam', hint: 'Fit everyone in the photo · Dapat kita lahat' });
  if (!shot) return renderGroup(type, new Set(people.map((p) => p.name)));
  app.innerHTML = shell(`<main class="center">
    <img class="grpimg" src="${shot.photo}" alt="">
    <p class="isyou">Is everyone in the photo? · Nandito ba lahat?</p>
    <div class="grplist">${people.map((p) => `<span>${esc(p.name)}</span>`).join('')}</div>
    <div class="row"><button class="ghost" id="no">✕ Cancel</button><button class="primary" id="ok">🔒 Confirm ${LABEL[type]} (${people.length})</button></div>
  </main>`, { bar: false });
  tick();
  $('#no').onclick = () => renderGroup(type, new Set(people.map((p) => p.name)));
  $('#ok').onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const approved = await groupOk(`Confirm Group ${LABEL[type]} for ${people.length} staff`);
    if (!approved) { btn.disabled = false; return; }
    const gid = 'G-' + uuid().slice(0, 8), names = people.map((p) => p.name).join(', ');
    const recs = people.map((p) => ({ id: uuid(), name: p.name, position: p.position || '', type, ts: shot.at, device: cfg.device,
      photo: shot.photo, consent_at: ls.get('consent', {})[p.name] || '', gps: ['👥 Group photo ' + gid, where.note].filter(Boolean).join(' · '),
      group_id: gid, group_names: names, group_size: people.length, approved_by: approved, synced: false }));
    try { await db.putMany(recs); } catch (err) { alert('Could not save on this tablet (storage full?). Tell the admin.\n' + err.message); return renderHome(); }
    punches.push(...recs);
    beep();
    if (ls.get('gallery', true)) saveToGallery(recs[0]);
    setTimeout(autoSend, 2500);
    app.innerHTML = shell(`<main class="center done approved">
      <div class="check">✓</div>
      <h2 class="atype ${type}">${ICON[type]} ${LABEL[type]} · ${recs.length} staff</h2>
      <div class="grplist">${people.map((p) => `<span>${esc(p.name)}</span>`).join('')}</div>
    </main>`, { bar: false });
    tick();
    app.querySelector('.done').onclick = renderHome;
    goHome(4000);
  };
}
const COLORS = ['#b83232', '#2f855a', '#2b6cb0', '#b7791f', '#6b46c1', '#c05621', '#2c7a7b', '#97266d'];
const colorFor = (n) => COLORS[[...String(n)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

// ---------------- storage (IndexedDB) ----------------
const db = (() => {
  let p;
  const open = () => p ||= new Promise((res, rej) => {
    const r = indexedDB.open('cogon-kiosk', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('punches', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('punches', mode), st = t.objectStore('punches');
      const out = fn(st);
      t.oncomplete = () => res(out?.result ?? out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return {
    all: () => tx('readonly', (s) => s.getAll()),
    put: (v) => tx('readwrite', (s) => { s.put(v); }),
    putMany: (vs) => tx('readwrite', (s) => { vs.forEach((v) => s.put(v)); }),
    del: (id) => tx('readwrite', (s) => { s.delete(id); }),
  };
})();
try { navigator.storage?.persist?.(); } catch { /* ignore */ }   // ask the browser not to clear our data

// ---------------- config ----------------
// cfg: { url, code, device, pin }   roster: { company, staff: [{ name, position }], fetched_at }
let cfg = ls.get('cfg', null);
let roster = ls.get('roster', { company: 'Cogon Meatshop', staff: [] });
let punches = [];   // cache of what's in IndexedDB
let letter = '';
let homeTimer = null;
const app = $('#app');

async function reload() { punches = (await db.all()).sort((a, b) => a.ts.localeCompare(b.ts)); }
const unsynced = () => punches.filter((p) => !p.synced);
function lastToday(name) {
  const today = dayKey(Date.now());
  const mine = punches.filter((p) => p.name === name && dayKey(p.ts) === today);
  return mine[mine.length - 1] || null;
}

// ---------------- server (the Google Sheet's script) ----------------
async function callSheet(body, timeoutMs = 60000) {
  if (!cfg?.url) throw new Error('Not set up yet.');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  let r;
  try {
    r = await fetch(cfg.url, { method: 'POST', body: JSON.stringify({ ...body, code: cfg.code, device: cfg.device, version: VERSION }),
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', signal: ctl.signal });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'The internet is too slow — try again.' : 'No internet connection.');
  } finally { clearTimeout(t); }
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error('The Google Sheet did not answer properly. Check the sync link in Settings.'); }
  if (!j.ok) throw new Error(j.error || 'The Google Sheet refused the request.');
  return j;
}
async function fetchRoster() {
  const j = await callSheet({ action: 'roster' }, 30000);
  roster = { company: j.company || 'Cogon Meatshop', staff: j.staff || [], qr_required: !!j.qr_required, memo_types: j.memo_types || null, violations: j.violations || null, fetched_at: new Date().toISOString() };
  ls.set('roster', roster);
  return roster;
}

// ---------------- screens ----------------
function shell(inner, { bar = true } = {}) {
  const n = unsynced().length;
  const old = unsynced().find((p) => Date.now() - Date.parse(p.ts) > 36 * 3600e3);
  return `<div class="wrap">
    <header class="top">
      <div><div class="brand">🥩 ${esc(roster.company)}</div><div class="sub">${esc(cfg?.device || '')}</div></div>
      <div class="clock"><div id="clk"></div><div class="sub" id="dte"></div></div>
    </header>
    ${inner}
    ${bar ? `<footer class="bar">
      <button class="syncbtn ${n ? (old ? 'warn' : 'due') : ''}" id="sync">${n ? `${sending ? '⬆ Sending…' : '⬆ SYNC'} <span class="pill">${n}</span>` : '✅ All synced'}</button>
      <button class="ghost histbtn" id="hist" aria-label="Log history">🕘 <span>History</span></button>
      <button class="ghost" id="menu" aria-label="Admin menu">⚙︎</button>
    </footer>
    ${old ? '<div class="alert">⚠️ Some records are more than a day old and not synced yet. Connect to the internet and tap SYNC.</div>' : ''}` : ''}
  </div>`;
}
function tick() {
  const c = $('#clk'), d = $('#dte');
  if (c) c.textContent = fmt(Date.now(), { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  if (d) d.textContent = fmt(Date.now(), { weekday: 'long', month: 'long', day: 'numeric' });
}
setInterval(tick, 1000);
function goHome(ms) { clearTimeout(homeTimer); homeTimer = setTimeout(renderHome, ms); }
function wireBar() {
  $('#sync')?.addEventListener('click', () => syncNow());
  $('#menu')?.addEventListener('click', () => askPin(renderMenu));
  $('#hist')?.addEventListener('click', () => renderHistory());
}

// ---------------- 🕘 log history ----------------
// Company kiosk: the latest 20 logs. "My phone": only that person's logs.
// Shows this device's records at once (✓ sent / ⏳ waiting), then adds the ones from the sheet when online.
const HIST_N = 20;
const minutesOf = (t) => { const m = /(\d+):(\d+)\s*(AM|PM)/i.exec(String(t)); return m ? ((+m[1] % 12) + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + +m[2] : 0; };
function localHistory() {
  return punches.filter((p) => !cfg.owner || p.name === cfg.owner).map((p) => ({
    id: p.id, name: p.name, type: p.type, date: fmt(p.ts, { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2'),
    time: timeStr(p.ts), sort: Date.parse(p.ts), device: cfg.device, status: p.synced ? 'sent' : 'wait', group: !!p.group_id,
  }));
}
function renderHistory(extra = null, note = '') {
  clearTimeout(homeTimer);
  const byId = new Map();
  (extra || []).forEach((x) => byId.set(x.id, { ...x, status: 'sheet' }));
  localHistory().forEach((x) => byId.set(x.id, x));   // this device's copy wins (shows ✓ / ⏳)
  const list = [...byId.values()].map((x) => ({ ...x, sort: x.sort || Date.parse(x.date + 'T00:00:00+08:00') + minutesOf(x.time) * 60000 }))
    .sort((a, b) => b.sort - a.sort).slice(0, HIST_N);
  const day = (d) => { const t = Date.parse(d + 'T12:00:00+08:00'); return isNaN(t) ? d : fmt(t, { weekday: 'short', month: 'short', day: 'numeric' }); };
  let lastDay = '';
  const rows = list.map((x) => {
    const head = x.date !== lastDay ? `<div class="hday">${esc(day(x.date))}</div>` : '';
    lastDay = x.date;
    const st = x.status === 'wait' ? '<span class="hst wait">⏳ not sent yet</span>' : x.status === 'sent' ? '<span class="hst ok">✓ sent</span>' : `<span class="hst sheet">✓ ${esc(x.device || 'other device')}</span>`;
    return `${head}<div class="hrow"><span class="htime">${esc(x.time)}</span><span class="atype ${x.type}">${ICON[x.type] || ''} ${LABEL[x.type] || ''}</span>
      ${cfg.owner ? '' : `<span class="hname">${esc(x.name)}${x.group ? ' 👥' : ''}</span>`}${st}</div>`;
  }).join('');
  app.innerHTML = shell(`<main>
    <h1>🕘 ${cfg.owner ? 'My log history' : 'Latest logs'} <small>· Kasaysayan</small></h1>
    <p class="sub">${cfg.owner ? esc(cfg.owner) + ' · ' : ''}Check here if your Time In / Break / Time Out was recorded.</p>
    <div class="hist">${rows || '<p class="hint">No logs yet.</p>'}</div>
    <p class="sub" id="hnote">${esc(note)}</p>
    <button class="primary" id="back">← Back</button>
  </main>`, { bar: false });
  tick();
  $('#back').onclick = renderHome;
  goHome(60000);
  if (extra === null && cfg?.url && navigator.onLine) {
    $('#hnote').textContent = 'Checking the sheet for logs from other devices…';
    callSheet({ action: 'history', name: cfg.owner || '', limit: HIST_N }, 20000)
      .then((j) => { if ($('#hnote')) renderHistory(j.logs || [], 'Includes logs from all devices (from the sheet).'); })
      .catch(() => { if ($('#hnote')) renderHistory([], 'Showing this device only (offline or sheet not updated).'); });
  } else if (extra === null) $('#hnote').textContent = 'Offline: showing logs saved on this device.';
}

// ---- home: A–Z, then names ----
function renderHome() {
  clearTimeout(homeTimer);
  if (!cfg) return renderSetup();
  if (cfg.owner) return renderAction(roster.staff.find((s) => s.name === cfg.owner) || { name: cfg.owner, position: '' });
  const have = new Set(roster.staff.map((s) => firstLetter(s.name)));
  if (letter && !have.has(letter)) letter = '';
  const AZ = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', ...[...have].filter((l) => !/[A-Z]/.test(l)).sort()];
  let list = '';
  if (!roster.staff.length) list = `<p class="hint">No staff list yet. Connect to the internet, then open ⚙︎ → <b>Refresh staff list</b>.</p>`;
  else if (letter) {
    list = `<div class="names">${roster.staff.filter((s) => firstLetter(s.name) === letter).sort((a, b) => a.name.localeCompare(b.name)).map((s) => {
      const l = lastToday(s.name);
      return `<button class="name" data-name="${esc(s.name)}"><span class="av" style="background:${colorFor(s.name)}">${esc(initials(s.name))}</span>
        <span class="nm">${esc(s.name)}<small>${esc(s.position || '')}${l ? ` · ${ICON[l.type]} ${LABEL[l.type]} ${timeStr(l.ts)}` : ''}</small></span></button>`;
    }).join('')}</div>`;
  } else list = `<p class="hint">👆 Tap the <b>first letter of your name</b>.<br>Pindutin ang <b>unang letra</b> ng pangalan mo.</p>`;
  const showGroup = !cfg.owner && roster.staff.length > 0;
  const extras = (showGroup || roster.qr_required) ? `<div class="extras">
    ${showGroup ? '<button class="grpbtn" id="grp">👥 Group photo</button>' : ''}
    ${roster.qr_required ? '<button class="ghost" id="code">📲 Staff phone code</button>' : ''}</div>` : '';
  app.innerHTML = shell(`<main>
    ${extras}
    <h1>🙋 Find your name <small>· Hanapin ang pangalan mo</small></h1>
    <div class="letters">${AZ.map((l) => `<button data-l="${l}" class="${letter === l ? 'on' : ''}" ${have.has(l) ? '' : 'disabled'}>${l}</button>`).join('')}</div>
    ${list}
  </main>`);
  tick(); wireBar();
  $('#grp')?.addEventListener('click', renderGroupMenu);
  $('#code')?.addEventListener('click', renderCode);
  app.querySelectorAll('[data-l]').forEach((b) => b.onclick = () => { letter = letter === b.dataset.l ? '' : b.dataset.l; renderHome(); goHome(60000); });
  app.querySelectorAll('[data-name]').forEach((b) => b.onclick = () => renderAction(roster.staff.find((s) => s.name === b.dataset.name)));
}

// ---- pick Time In / Break / Time Out ----
// "Is this you?" — shows the person's face from their last clock-in on this device.
// Tapping Time In / Break / Time Out is the "yes, that's me".
function renderAction(person, showAll = false) {
  const last = lastToday(person.name);
  let allowed = NEXT[last?.type ?? null];
  if (showAll || !allowed.length) allowed = ['in', 'break_out', 'break_in', 'out'];
  const face = ls.get('faces', {})[person.name];
  const mine = !!cfg?.owner;   // "My phone" mode: this phone belongs to one person only
  app.innerHTML = shell(`<main class="center">
    ${mine ? '<p class="sub">📱 My phone · ' + esc(cfg.device || '') + '</p>' : ''}
    <p class="isyou">Choose what you're doing · Ano ang gagawin mo?</p>
    ${face ? `<img class="face" src="${face}" alt="">` : `<span class="av huge" style="background:${colorFor(person.name)}">${esc(initials(person.name))}</span>`}
    <h2 class="bigname">${esc(person.name)}</h2>
    <div class="sub">${esc(person.position || '')}${last ? ` · Last today: ${ICON[last.type]} ${LABEL[last.type]} at ${timeStr(last.ts)}` : ' · Not yet timed in today'}</div>
    <div class="acts">${allowed.map((t) => `<button class="act ${t}" data-t="${t}">${ICON[t]} ${LABEL[t]}<small>${TL[t]}</small></button>`).join('')}</div>
    <div class="row">
      ${mine ? (showAll ? '<button class="ghost" id="back">← Back</button>' : '') : '<button class="ghost notme" id="back">✋ Not me · Hindi ako</button>'}
      ${showAll ? '' : '<button class="ghost" id="all">Other… · Iba pa</button>'}
    </div>
  </main>`, { bar: mine });
  tick(); if (mine) wireBar();
  $('#back')?.addEventListener('click', renderHome);
  $('#all')?.addEventListener('click', () => renderAction(person, true));
  app.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => punch(person, b.dataset.t));
  goHome(mine ? 60000 : 45000);
}
// keep a small copy of each person's latest photo on this device for the "Is this you?" screen
function rememberFace(name, photo) {
  const img = new Image();
  img.onload = () => {
    try {
      const c = document.createElement('canvas'); c.width = 150; c.height = 200;
      // the photo has a 150px stamp strip under it: crop a 3:4 head-and-shoulders area from the middle of the picture part
      const ph = img.naturalHeight - 150 > 50 ? img.naturalHeight - 150 : img.naturalHeight;
      const sw = Math.min(img.naturalWidth, ph * 0.75), sx = (img.naturalWidth - sw) / 2;
      c.getContext('2d').drawImage(img, sx, 0, sw, sw / 0.75 > ph ? ph : sw / 0.75, 0, 0, 150, 200);
      const faces = ls.get('faces', {}); faces[name] = c.toDataURL('image/jpeg', 0.6); ls.set('faces', faces);
    } catch { /* ignore */ }
  };
  img.src = photo;
}

async function punch(person, type, direct = false) {
  clearTimeout(homeTimer);
  const where = geo.check();
  if (!where.ok) return renderBlocked(person, where);
  let qrNote = '';
  if (cfg.owner && roster.qr_required) {        // staff phone: prove you're at the shop tablet
    if (!(await scanTabletCode())) return renderHome();
    qrNote = 'QR ✓';
  }
  const consent = ls.get('consent', {});
  if (!consent[person.name]) {
    const ok = await consentNotice({ company: roster.company, name: person.name });
    if (!ok) return renderHome();
    consent[person.name] = new Date().toISOString(); ls.set('consent', consent);
  }
  const shot = await takeStampedPhoto({ stamp: { name: person.name, type, company: roster.company, place: cfg.device },
    facingKey: 'kiosk_cam', hint: 'Step back a little so your face AND uniform show · Umatras nang kaunti' });
  if (!shot) { letter = ''; return renderHome(); }   // Cancel → back to the name list
  // the recorded time is the moment the photo was taken (same as the time printed on the photo)
  const rec = { id: uuid(), name: person.name, position: person.position || '', type, ts: shot.at,
    device: cfg.device, photo: shot.photo, consent_at: consent[person.name], gps: [geo.check().note || where.note, qrNote].filter(Boolean).join(' · '), synced: false };
  try { await db.put(rec); } catch (e) {
    alert('Could not save on this tablet (storage full?). Tell the admin.\n' + e.message);
    return renderHome();
  }
  punches.push(rec);
  beep();
  if (ls.get('gallery', true)) saveToGallery(rec);
  rememberFace(person.name, rec.photo);
  letter = '';
  setTimeout(autoSend, 2500);   // send quietly in the background; staff never wait for it
  app.innerHTML = shell(`<main class="center done approved">
    <div class="check">✓</div>
    <p class="nm2">${esc(person.name)}</p>
    <h2 class="atype ${type}">${ICON[type]} ${LABEL[type]}</h2>
  </main>`, { bar: false });
  tick();
  app.querySelector('.done').onclick = renderHome;
  goHome(2000);
}
// A copy of the stamped photo in the device's Downloads folder (shows in Gallery / Google Photos).
// It survives even if Chrome's data is cleared. Chrome asks once: "Allow multiple downloads" → Allow.
function saveToGallery(rec) {
  try {
    const a = document.createElement('a');
    a.href = rec.photo;
    a.download = `Attendance ${dayKey(rec.ts)} ${fmt(rec.ts, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).replace(':', '')} ${rec.name.replace(/[^\w\- ñÑ.]/g, '')} ${LABEL[rec.type]}.jpg`;
    document.body.appendChild(a); a.click(); a.remove();
  } catch { /* the main copy is still saved */ }
}
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
    g.gain.setValueAtTime(0.15, ctx.currentTime); o.start(); o.stop(ctx.currentTime + 0.15);
  } catch { /* ignore */ }
}

// ---------------- sending to the sheet (background + SYNC button) ----------------
let sending = null;          // the send in progress (shared by background and the SYNC button)
let retryTimer = null, retryMs = 30000;
async function sendPending(onProgress, { force = false } = {}) {
  if (sending) return sending;
  sending = (async () => {
    await reload();
    const todo = unsynced();
    let sent = 0, error = '';
    try {
      for (let i = 0; i < todo.length; i += BATCH) {
        const chunk = todo.slice(i, i + BATCH);
        const j = await callSheet({ action: 'sync', sent_at: new Date().toISOString(),
          items: chunk.map(({ id, name, position, type, ts, device, photo, consent_at, gps, group_id, group_names, group_size, approved_by }) => ({ id, name, position, type, ts, device, photo, consent_at, gps, group_id, group_names, group_size, approved_by })) }, 120000);
        const okIds = new Set((j.results || []).filter((x) => x.ok).map((x) => x.id));
        const now = new Date().toISOString();
        const done = chunk.filter((p) => okIds.has(p.id)).map((p) => ({ ...p, synced: true, synced_at: now }));
        await db.putMany(done);
        sent += done.length;
        onProgress?.(sent, todo.length);
        const bad = (j.results || []).find((x) => !x.ok);
        if (bad) { error = bad.error || 'Some records were not accepted.'; break; }
      }
      if (sent && Date.now() - Date.parse(roster.fetched_at || 0) > 3600e3) { try { await fetchRoster(); } catch { /* optional */ } }
      await cleanup();
    } catch (e) { error = e.message; }
    await reload();
    return { sent, total: todo.length, error };
  })();
  try { return await sending; } finally { sending = null; refreshBar(); }
}
// quietly send whatever is waiting; if it fails, try again later (30s, 1m, 2m … up to 10m)
async function autoSend() {
  clearTimeout(retryTimer);
  if (!cfg || !unsynced().length) return;
  if (!navigator.onLine) { retryTimer = setTimeout(autoSend, 60000); return; }
  refreshBar(true);
  const r = await sendPending();
  if (r.error) { retryTimer = setTimeout(autoSend, retryMs); retryMs = Math.min(retryMs * 2, 600000); }
  else { retryMs = 30000; if (unsynced().length) retryTimer = setTimeout(autoSend, 1000); }   // more came in while sending
}
addEventListener('online', () => { retryMs = 30000; autoSend(); });
setInterval(() => { if (!sending) autoSend(); }, 5 * 60000);
// update just the bottom button (without redrawing the screen someone is using)
function refreshBar(busy = !!sending) {
  const b = $('#sync'); if (!b) return;
  const n = unsynced().length;
  b.className = `syncbtn ${busy ? 'due' : n ? 'due' : ''}`;
  b.innerHTML = busy && n ? `⬆ Sending… <span class="pill">${n}</span>` : n ? `⬆ SYNC <span class="pill">${n}</span>` : '✅ All synced';
}

// the SYNC button: same sending, with a progress screen
async function syncNow() {
  await reload();
  if (!unsynced().length && !sending) { toast('Everything is already synced ✓', 'ok'); return renderHome(); }
  clearTimeout(homeTimer);
  const total0 = unsynced().length;
  const draw = (sent, total, msg) => {
    app.innerHTML = shell(`<main class="center">
      <h2>⬆ Sending to the Google Sheet…</h2>
      <div class="progress"><div style="width:${total ? Math.round((sent / total) * 100) : 0}%"></div></div>
      <p class="big-num">${sent} / ${total}</p>
      <p class="sub">${esc(msg || 'Please keep this screen open and stay connected.')}</p>
    </main>`, { bar: false });
    tick();
  };
  draw(0, total0);
  if (sending) await sending.catch(() => {});    // a background send was already running: let it finish first
  const r = unsynced().length ? await sendPending((a, b) => draw(a, b), { force: true }) : { sent: total0, total: total0, error: '' };
  retryMs = 30000;
  const left = unsynced().length;
  app.innerHTML = shell(`<main class="center">
    <div class="big-ok">${r.error ? '⚠️' : '✅'}</div>
    <h2>${r.error ? `Sent ${r.sent} of ${r.total}` : 'All sent ✓'}</h2>
    ${r.error ? `<p class="err">${esc(r.error)}</p><p class="sub">${left} still saved on this tablet — nothing is lost. It will keep trying by itself, or tap SYNC again later.</p>` : '<p class="sub">Times are in the DTR and photos are in Google Drive.</p>'}
    <button class="primary" id="ok">OK</button>
  </main>`, { bar: false });
  tick();
  $('#ok').onclick = renderHome;
  if (r.error) retryTimer = setTimeout(autoSend, retryMs);
}
async function cleanup() {
  const now = Date.now(), changed = [];
  for (const p of punches) {
    if (!p.synced) continue;
    const age = now - Date.parse(p.synced_at || p.ts);
    if (age > KEEP_RECORD_DAYS * 864e5) await db.del(p.id);
    else if (p.photo && age > KEEP_PHOTO_DAYS * 864e5) changed.push({ ...p, photo: null });
  }
  if (changed.length) await db.putMany(changed);
}

// ---------------- admin menu (PIN) ----------------
function renderBlocked(person, w) {
  beep(); letter = '';
  app.innerHTML = shell(`<main class="center done blocked">
    <div class="check no">✕</div>
    <p class="nm2">${esc(person.name)}</p>
    <h2>${w.why === 'outside' ? 'Outside the shop · Nasa labas ka ng shop' : 'Location not found · Walang GPS'}</h2>
    <p class="sub">${w.why === 'outside' ? `This device is about ${w.d} m away. Clock in only inside Cogon Meatshop.` : 'Turn on Location on this device, then try again.'}</p>
  </main>`, { bar: false });
  tick();
  app.querySelector('.done').onclick = renderHome;
  goHome(5000);
}
function renderGeo() {
  clearTimeout(homeTimer);
  const g = geo.cfg();
  geo.start(true);   // read GPS while this screen is open, even if the lock is OFF
  app.innerHTML = shell(`<main>
    <h1>📍 Shop location lock</h1>
    <p class="sub">When ON, Time In / Break / Time Out only works inside the shop. Stand inside the shop to set it.</p>
    <div class="menu">
      <button id="g-on">Lock: <b>${g.on ? 'ON' : 'OFF'}</b><small>Tap to switch</small></button>
      <button id="g-here">📍 Set shop location HERE<small id="g-now">Reading GPS…</small></button>
      <label class="gl">Allowed distance from shop (metres)
        <input id="g-rad" type="number" inputmode="numeric" min="30" max="1000" value="${g.radius}"></label>
      <button id="g-nofix">If GPS can't be read: <b>${g.noFix === 'block' ? 'BLOCK the punch' : 'ALLOW, but mark ⚠ NO GPS in the sheet'}</b><small>Tap to switch. "Allow" is safer: staff are never stuck at the door.</small></button>
      <button id="g-back" class="primary">← Back</button>
    </div>
    <p class="sub" id="g-saved">${g.lat != null ? `Saved shop spot: ${g.lat.toFixed(5)}, ${g.lng.toFixed(5)}` : '⚠ Shop spot not set yet'}</p>
  </main>`, { bar: false });
  const live = setInterval(() => {
    const el = $('#g-now'); if (!el) return clearInterval(live);
    const f = geo.last, cur = geo.cfg();
    el.textContent = f ? `Now: accuracy ±${Math.round(f.acc)} m${cur.lat != null ? ` · ${Math.round(geo.dist(cur, f))} m from saved spot` : ''}` : (geo.err || 'Reading GPS… (can take up to a minute)');
  }, 1000);
  const save = (patch) => { ls.set('geo', { ...geo.cfg(), ...patch }); };
  $('#g-on').onclick = () => {
    const cur = geo.cfg();
    if (!cur.on && cur.lat == null) return toast('Set the shop location first', 'err');
    save({ on: !cur.on }); if (!cur.on) geo.start(); else geo.stop(); renderGeo();
  };
  $('#g-here').onclick = () => {
    const f = geo.last;
    if (!f) return toast('No GPS reading yet. Wait a moment.', 'err');
    if (f.acc > 100) return toast(`GPS is weak (±${Math.round(f.acc)} m). Stand near the door or window and try again.`, 'err');
    save({ lat: f.lat, lng: f.lng }); toast('Shop location saved ✓', 'ok'); renderGeo();
  };
  $('#g-rad').onchange = (e) => { const v = Math.max(30, Math.min(1000, +e.target.value || 100)); save({ radius: v }); toast(`Allowed distance: ${v} m`, 'ok'); };
  $('#g-nofix').onclick = () => { save({ noFix: geo.cfg().noFix === 'block' ? 'allow' : 'block' }); renderGeo(); };
  $('#g-back').onclick = () => { clearInterval(live); if (!geo.cfg().on) geo.stop(); renderMenu(); };
}
function pickStaff(title, then, allowOff = false) {
  const staff = [...roster.staff].sort((a, b) => a.name.localeCompare(b.name));
  app.innerHTML = shell(`<main>
    <h1>${title}</h1>
    <div class="names">${staff.map((p) => `<button class="name" data-n="${esc(p.name)}"><span class="av" style="background:${colorFor(p.name)}">${esc(initials(p.name))}</span><span class="nm">${esc(p.name)}<small>${esc(p.position || '')}</small></span></button>`).join('')}</div>
    <div class="row">${allowOff ? '<button class="ghost" id="off">OFF — shared kiosk (everyone)</button>' : ''}<button class="primary" id="back">← Back</button></div>
  </main>`, { bar: false });
  $('#back').onclick = renderMenu;
  $('#off')?.addEventListener('click', () => then(''));
  app.querySelectorAll('[data-n]').forEach((b) => b.onclick = () => then(b.dataset.n));
}
// One QR = everything a staff phone needs (sync link, code, PIN, shop location, owner name).
// The part after # never leaves the phone (GitHub never sees it).
async function joinLink(owner) {
  const data = { u: cfg.url, c: cfg.code, p: cfg.pin, o: owner, g: geo.cfg(), k: (await tabletKey()).pub };
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(data)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return location.origin + location.pathname + '#join=' + b64;
}
async function renderJoinQr(owner) {
  const link = await joinLink(owner);
  app.innerHTML = shell(`<main class="center">
    <h1>📲 ${esc(owner)}</h1>
    <p class="sub">On ${esc(owner.split(' ')[0])}'s phone: open the <b>Camera</b> (or Google Lens), point it here, tap the link, then tap <b>Set up</b>. Use <b>Chrome</b>.</p>
    <div id="qr" class="qrbox"></div>
    <p class="sub">⚠ Show this only to ${esc(owner.split(' ')[0])}. It contains the sync code. Don't post or send it in group chats.</p>
    <div class="row"><button class="ghost" id="other">Another staff</button><button class="primary" id="back">← Done</button></div>
  </main>`, { bar: false });
  try { const c = qrCanvas(link, 7); c.style.maxWidth = 'min(80vw, 420px)'; c.style.height = 'auto'; $('#qr').appendChild(c); }
  catch (e) { $('#qr').textContent = e.message; }
  $('#back').onclick = renderMenu;
  $('#other').onclick = () => pickStaff('📲 Whose phone is this for?', renderJoinQr);
}
// opened from a setup QR (…/#join=…)
function readJoin() {
  const m = location.hash.match(/^#join=([\w-]+)$/);
  if (!m) return null;
  try { return JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))))); } catch { return null; }
}
function renderJoin(j) {
  history.replaceState(null, '', location.pathname);   // don't keep the code in the address bar
  app.innerHTML = `<div class="wrap"><main class="center setup">
    <h1>📱 Set up attendance</h1>
    <p class="bigname">${esc(j.o)}</p>
    <p class="sub">This phone will clock in <b>only ${esc(j.o)}</b>. Photos and times save on the phone and send to the office automatically when there's internet.</p>
    <div class="row"><button class="primary" id="j-ok">✓ Set up</button><button class="ghost" id="j-no">Cancel</button></div>
    <p id="j-msg" class="sub"></p>
  </main></div>`;
  $('#j-no').onclick = () => (cfg ? renderHome() : renderSetup());
  $('#j-ok').onclick = async (e) => {
    const btn = e.currentTarget; btn.disabled = true; $('#j-msg').textContent = 'Connecting…';
    cfg = { url: j.u, code: j.c, pin: j.p, device: j.o.split(' ')[0] + "'s phone", owner: j.o, tabletKey: j.k || '' };
    ls.set('cfg', cfg);
    ls.set('gallery', false);                          // don't fill staff phones' storage
    if (j.g && j.g.lat != null) ls.set('geo', j.g);
    try { await fetchRoster(); } catch { if (!roster.staff.length) roster = { ...roster, staff: [{ name: j.o, position: '' }] }; }
    geo.start();
    toast('Ready ✓', 'ok');
    renderHome();
    if (j.g?.on && navigator.geolocation) navigator.geolocation.getCurrentPosition(() => {}, () => toast('Please allow Location for this site', 'err'));
  };
}
function askPin(then) {
  if (!cfg?.pin) return then();
  const v = prompt('Admin PIN');
  if (v === null) return;
  if (v.trim() === cfg.pin) then(); else toast('Wrong PIN', 'err');
}
function renderMenu() {
  clearTimeout(homeTimer);
  const n = unsynced().length;
  app.innerHTML = shell(`<main>
    <h1>⚙︎ Admin</h1>
    <div class="menu">
      <button id="m-saved">📁 Saved on this tablet <span class="pill">${punches.length}</span><small>${n} not synced yet</small></button>
      <button id="m-staff">🔄 Refresh staff list<small>${roster.staff.length} staff · ${roster.fetched_at ? 'updated ' + fmt(roster.fetched_at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never'}</small></button>
      <button id="m-gal">🖼️ Photo copy in Gallery: <b>${ls.get('gallery', true) ? 'ON' : 'OFF'}</b><small>Each photo is also saved to this device's Downloads (shows in Gallery). Tap to switch.</small></button>
      <button id="m-backup">💾 Download backup (CSV + photos)<small>For when the internet is down for days. Import it from the sheet's ⏱ Attendance menu.</small></button>
      <button id="m-geo">📍 Shop location lock: <b>${geo.cfg().on ? 'ON' : 'OFF'}</b><small>Only allow clock-in inside the shop (GPS)</small></button>
      <button id="m-join">📲 Set up a staff phone (QR)<small>Staff scans a QR code with their phone camera. No typing.</small></button>
      ${cfg.owner ? '' : `<button id="m-qr">📲 Staff phone QR scan: <b>${roster.qr_required ? 'ON' : 'OFF'}</b><small>When ON, staff phones must scan this tablet's code. Needs internet to change.</small></button>
      <button id="m-memo">📄 Memo maker (NTE, warnings, memos)<small>Fill in, see the memo, print or save as PDF. Works offline.</small></button>`}
      ${cfg.owner ? '' : `<button id="m-gpw">🔒 Group photo password: <b>${groupPin() ? 'SET' : 'NOT SET (uses admin PIN)'}</b><small>Separate from the admin PIN. Tap to set or change.</small></button>`}
      <button id="m-mine">👤 My phone mode: <b>${cfg.owner ? esc(cfg.owner) : 'OFF (shared kiosk)'}</b><small>Lock this device to one person's name</small></button>
      <button id="m-setup">🔧 Settings<small>Sync link, sync code, device name, admin PIN</small></button>
      ${installed() ? '' : `<button id="m-install">📲 Install as app<small>${installEvt ? 'Adds the Attendance app to this device' : 'Chrome menu ⋮ → Install app (or Add to Home screen → Install)'}</small></button>`}
      <button id="m-full">⛶ Full screen</button>
      <button id="m-back" class="primary">← Back</button>
    </div>
    <p class="sub">Version ${VERSION}</p>
  </main>`, { bar: false });
  tick();
  $('#m-back').onclick = renderHome;
  $('#m-saved').onclick = renderSaved;
  $('#m-geo').onclick = renderGeo;
  $('#m-gpw')?.addEventListener('click', setGroupPin);
  $('#m-install')?.addEventListener('click', async () => {
    if (!installEvt) return alert('In Chrome: tap the ⋮ menu (top right) → "Install app".\n\nIf you only see "Add to Home screen", tap it and choose "Install" (not "Create shortcut").');
    installEvt.prompt();
    await installEvt.userChoice.catch(() => {});
    installEvt = null; renderMenu();
  });
  $('#m-qr')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget, want = !roster.qr_required;
    if (want && !confirm('Turn ON the QR scan?\n\nStaff phones will need to scan the code on this tablet before every clock-in. They pick up the change the next time they are online.')) return;
    btn.disabled = true; btn.querySelector('b').textContent = 'saving…';
    try {
      const j = await callSheet({ action: 'setqr', on: want }, 30000);
      roster = { ...roster, qr_required: !!j.qr_required }; ls.set('roster', roster);
      toast(j.qr_required ? 'QR scan is ON ✓' : 'QR scan is OFF ✓', 'ok');
    } catch (err) { toast(err.message.includes('Unknown action') ? 'Update the sheet script first (Attendance-Sync-Code.gs).' : err.message, 'err'); }
    renderMenu();
  });
  $('#m-memo')?.addEventListener('click', () => { location.href = 'memo.html'; });
  $('#m-join').onclick = () => pickStaff('📲 Whose phone is this for?', renderJoinQr);
  $('#m-mine').onclick = () => pickStaff('👤 Lock this device to…', (name) => { cfg = { ...cfg, owner: name || undefined }; if (!name) delete cfg.owner; ls.set('cfg', cfg); if (name) ls.set('gallery', false); toast(name ? `This device now shows only ${name}` : 'Shared kiosk mode ✓', 'ok'); renderMenu(); }, true);
  $('#m-setup').onclick = () => renderSetup(true);
  $('#m-full').onclick = () => { document.documentElement.requestFullscreen?.().catch(() => {}); };
  $('#m-staff').onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await fetchRoster(); toast(`Staff list updated: ${roster.staff.length} staff ✓`, 'ok'); renderMenu(); }
    catch (err) { toast(err.message, 'err'); btn.disabled = false; }
  };
  $('#m-backup').onclick = downloadBackup;
  $('#m-gal').onclick = () => { ls.set('gallery', !ls.get('gallery', true)); renderMenu(); };
}
function renderSaved() {
  const rows = [...punches].reverse();
  app.innerHTML = shell(`<main>
    <h1>📁 Saved on this tablet</h1>
    <p class="sub">${unsynced().length} waiting to sync · synced photos are cleared after ${KEEP_PHOTO_DAYS} days.</p>
    <div class="saved">${rows.slice(0, 200).map((p) => `<div class="srow">
      ${p.photo ? `<img src="${p.photo}" alt="" loading="lazy">` : '<div class="nophoto">✓</div>'}
      <div><b>${esc(p.name)}</b><br><small>${ICON[p.type]} ${LABEL[p.type]} · ${fmt(p.ts, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</small></div>
      <span class="st ${p.synced ? 'ok' : 'wait'}">${p.synced ? '✅ Synced' : '⏳ Waiting'}</span>
    </div>`).join('') || '<p class="hint">Nothing saved yet.</p>'}</div>
    <button class="primary" id="back">← Back</button>
  </main>`, { bar: false });
  tick();
  $('#back').onclick = renderMenu;
}
const csvCell = (v) => /[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? '');
async function downloadBackup() {
  await reload();
  const rows = punches;
  const header = ['id', 'date', 'time', 'name', 'position', 'action', 'type', 'ts', 'device', 'photo_file', 'synced', 'location'];
  const files = [];
  const lines = [header.join(',')];
  for (const p of rows) {
    const photoFile = p.photo ? `photos/${dayKey(p.ts)}/${p.name.replace(/[^\w\- ñÑ.]/g, '')} - ${LABEL[p.type]} - ${timeStr(p.ts).replace(':', '.')} - ${p.id.slice(0, 6)}.jpg` : '';
    if (p.photo) files.push({ name: photoFile, data: dataUrlToBytes(p.photo) });
    lines.push([p.id, dayKey(p.ts), timeStr(p.ts), p.name, p.position, LABEL[p.type], p.type, p.ts, p.device, photoFile, p.synced ? 'yes' : 'no', p.gps || ''].map(csvCell).join(','));
  }
  files.unshift({ name: 'attendance.csv', data: '﻿' + lines.join('\r\n') });
  const blob = makeZip(files);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `attendance-backup-${(cfg.device || 'tablet').replace(/\W+/g, '-')}-${dayKey(Date.now())}.zip`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast(`Backup saved: ${rows.length} records, ${files.length - 1} photos`, 'ok');
}

// ---------------- first-time setup ----------------
function renderSetup(editing = false) {
  clearTimeout(homeTimer);
  const c = cfg || { device: 'Shop Tablet' };
  app.innerHTML = `<div class="wrap"><main class="setup">
    <h1>🔧 Set up this ${editing ? 'device' : 'tablet'}</h1>
    <p class="sub">Do this once. You need internet for this step only.</p>
    <label>Sync link <small>(the Web app URL from the payroll sheet's Apps Script)</small>
      <input id="s-url" inputmode="url" autocomplete="off" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(c.url || '')}"></label>
    <label>Sync code <small>(the SYNC_CODE in the script)</small>
      <input id="s-code" autocomplete="off" autocapitalize="none" value="${esc(c.code || '')}"></label>
    <label>Device name <small>(shows on photos and in the sheet)</small>
      <input id="s-dev" value="${esc(c.device || '')}"></label>
    <label>Admin PIN <small>(protects this menu from staff — 4 to 8 digits)</small>
      <input id="s-pin" inputmode="numeric" type="password" autocomplete="new-password" value="${esc(c.pin || '')}"></label>
    <div class="row"><button class="primary" id="s-save">Save & test connection</button>${editing ? '<button class="ghost" id="s-cancel">Cancel</button>' : ''}</div>
    <p id="s-msg" class="sub"></p>
  </main></div>`;
  $('#s-cancel')?.addEventListener('click', renderMenu);
  $('#s-save').onclick = async (e) => {
    const btn = e.currentTarget;
    const n = { url: $('#s-url').value.trim(), code: $('#s-code').value.trim(), device: $('#s-dev').value.trim() || 'Shop Tablet', pin: $('#s-pin').value.trim() };
    const msg = $('#s-msg');
    if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(n.url)) { msg.textContent = '⚠️ The sync link should start with https://script.google.com/'; return; }
    if (!n.code) { msg.textContent = '⚠️ Enter the sync code.'; return; }
    if (!/^\d{4,8}$/.test(n.pin)) { msg.textContent = '⚠️ Admin PIN must be 4 to 8 digits.'; return; }
    btn.disabled = true; msg.textContent = 'Connecting to the Google Sheet…';
    const old = cfg; cfg = n;
    try {
      await fetchRoster();
      ls.set('cfg', cfg);
      toast(`Connected ✓ ${roster.staff.length} staff loaded`, 'ok');
      renderHome();
    } catch (err) {
      cfg = old; msg.textContent = '⚠️ ' + err.message; btn.disabled = false;
    }
  };
}

// ---------------- start ----------------
(async () => {
  try { await reload(); } catch (e) { app.innerHTML = `<p style="padding:2rem">This browser cannot store data (${esc(e.message)}). Use Chrome and don't use incognito mode.</p>`; return; }
  await cleanup().catch(() => {});
  geo.start();
  const j = readJoin();
  if (j && j.u && j.c && j.o) renderJoin(j); else renderHome();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  // keep the staff list fresh when online (quietly, at most every 6 hours)
  setTimeout(autoSend, 3000);
  if (cfg && navigator.onLine && Date.now() - Date.parse(roster.fetched_at || 0) > (cfg?.owner ? 1 : 6) * 3600e3) fetchRoster().then(() => { if (!letter) renderHome(); }).catch(() => {});
})();
