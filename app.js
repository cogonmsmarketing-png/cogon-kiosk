// Cogon Meatshop — offline attendance kiosk.
// Records name + photo + time on THIS device (works with no internet). "SYNC" sends everything to the
// payroll Google Sheet (Logs + DTR) and the photos to Google Drive. No accounts, no server of our own.
import { takeStampedPhoto, consentNotice } from './camera.js';
import { makeZip, dataUrlToBytes } from './zip.js';

const VERSION = '1.4';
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
  roster = { company: j.company || 'Cogon Meatshop', staff: j.staff || [], fetched_at: new Date().toISOString() };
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
}

// ---- home: A–Z, then names ----
function renderHome() {
  clearTimeout(homeTimer);
  if (!cfg) return renderSetup();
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
  app.innerHTML = shell(`<main>
    <h1>🙋 Find your name <small>· Hanapin ang pangalan mo</small></h1>
    <div class="letters">${AZ.map((l) => `<button data-l="${l}" class="${letter === l ? 'on' : ''}" ${have.has(l) ? '' : 'disabled'}>${l}</button>`).join('')}</div>
    ${list}
  </main>`);
  tick(); wireBar();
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
  app.innerHTML = shell(`<main class="center">
    <p class="isyou">Choose what you're doing · Ano ang gagawin mo?</p>
    ${face ? `<img class="face" src="${face}" alt="">` : `<span class="av huge" style="background:${colorFor(person.name)}">${esc(initials(person.name))}</span>`}
    <h2 class="bigname">${esc(person.name)}</h2>
    <div class="sub">${esc(person.position || '')}${last ? ` · Last today: ${ICON[last.type]} ${LABEL[last.type]} at ${timeStr(last.ts)}` : ' · Not yet timed in today'}</div>
    <div class="acts">${allowed.map((t) => `<button class="act ${t}" data-t="${t}">${ICON[t]} ${LABEL[t]}<small>${TL[t]}</small></button>`).join('')}</div>
    <div class="row">
      <button class="ghost notme" id="back">✋ Not me · Hindi ako</button>
      ${showAll ? '' : '<button class="ghost" id="all">Other… · Iba pa</button>'}
    </div>
  </main>`, { bar: false });
  tick();
  $('#back').onclick = renderHome;
  $('#all')?.addEventListener('click', () => renderAction(person, true));
  app.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => punch(person, b.dataset.t));
  goHome(45000);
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
    device: cfg.device, photo: shot.photo, consent_at: consent[person.name], synced: false };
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
          items: chunk.map(({ id, name, position, type, ts, device, photo, consent_at }) => ({ id, name, position, type, ts, device, photo, consent_at })) }, 120000);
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
      <button id="m-setup">🔧 Settings<small>Sync link, sync code, device name, admin PIN</small></button>
      <button id="m-full">⛶ Full screen</button>
      <button id="m-back" class="primary">← Back</button>
    </div>
    <p class="sub">Version ${VERSION}</p>
  </main>`, { bar: false });
  tick();
  $('#m-back').onclick = renderHome;
  $('#m-saved').onclick = renderSaved;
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
  const header = ['id', 'date', 'time', 'name', 'position', 'action', 'type', 'ts', 'device', 'photo_file', 'synced'];
  const files = [];
  const lines = [header.join(',')];
  for (const p of rows) {
    const photoFile = p.photo ? `photos/${dayKey(p.ts)}/${p.name.replace(/[^\w\- ñÑ.]/g, '')} - ${LABEL[p.type]} - ${timeStr(p.ts).replace(':', '.')} - ${p.id.slice(0, 6)}.jpg` : '';
    if (p.photo) files.push({ name: photoFile, data: dataUrlToBytes(p.photo) });
    lines.push([p.id, dayKey(p.ts), timeStr(p.ts), p.name, p.position, LABEL[p.type], p.type, p.ts, p.device, photoFile, p.synced ? 'yes' : 'no'].map(csvCell).join(','));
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
  renderHome();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  // keep the staff list fresh when online (quietly, at most every 6 hours)
  setTimeout(autoSend, 3000);
  if (cfg && navigator.onLine && Date.now() - Date.parse(roster.fetched_at || 0) > 6 * 3600e3) fetchRoster().then(() => { if (!letter) renderHome(); }).catch(() => {});
})();
