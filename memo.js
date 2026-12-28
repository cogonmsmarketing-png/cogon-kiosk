// Cogon Meatshop — offline memo maker. Fill the form, see the memo live, print or save as PDF.
// Works with no internet. Saved memos go to the sheet's "Memo Log" tab the next time there is internet
// (only on a device where the kiosk is set up — it uses the same sync link and code).

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ls = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } },
};
const TZ = 'Asia/Manila';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());   // yyyy-mm-dd
const longDate = (ymd) => { if (!ymd) return ''; const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); };
const addDays = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); const t = new Date(y, m - 1, d + n); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
const toast = (m) => { const t = $('#toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, 2600); };

const cfg = ls.get('cfg', null);
const roster = ls.get('roster', { company: 'COGON MEATSHOP', staff: [] });

const VIOLATIONS = ['Tardiness (late)', 'Undertime / leaving early', 'Absence without approved leave', 'AWOL (no call, no show)', 'Incomplete / no uniform',
  'No clock-in or clock-out', 'Extended break', 'Cash shortage', 'Food safety / hygiene violation', 'Damage or loss of company property',
  'Rude behavior to customer or co-worker', 'Insubordination', 'Other (write it below)'];
// {X} = filled from the form. Lines starting with # are the indented fact lines.
const TYPES = {
  nte: { name: 'Notice to Explain (NTE)', title: 'NOTICE TO EXPLAIN', receive: true, body: [
    'You are hereby directed to explain in writing, within five (5) calendar days from receipt of this notice or on or before {DUE}, why no disciplinary action should be taken against you for the following:',
    '#', 'This is your offense no. {OFF} for this violation on record. Under the company\'s Code of Discipline, this may result in: {SAN}.',
    'You may submit any evidence in your favor and may ask for a meeting to explain your side. If you do not submit a written explanation by the date above, the company will decide based on the records available.'] },
  warning: { name: 'Written Warning', title: 'WRITTEN WARNING', receive: true, body: [
    'After reviewing the incident below and your explanation (if any was submitted), the management finds that you committed the following violation:',
    '#', 'This is your offense no. {OFF} for this violation on record. You are given this WRITTEN WARNING. {SAN}',
    'Please be reminded that a repeat of this or any similar violation will be dealt with more seriously, in line with the Code of Discipline.'] },
  final: { name: 'Final Written Warning', title: 'FINAL WRITTEN WARNING', receive: true, body: [
    'Despite previous reminders and warnings, the management finds that you again committed the following violation:',
    '#', 'This is your offense no. {OFF} for this violation on record. This serves as your FINAL WRITTEN WARNING. {SAN}',
    'Any further violation may result in a heavier penalty, up to and including suspension or termination, subject to due process.'] },
  suspension: { name: 'Notice of Suspension', title: 'NOTICE OF SUSPENSION', receive: true, body: [
    'After considering the facts and your explanation (if any was submitted), the management finds you liable for the following violation:',
    '#', 'This is your offense no. {OFF} for this violation on record. In line with the Code of Discipline, you are hereby given the following penalty:',
    '!Penalty: {SAN}', 'Please report back to work on the date stated above. A repeat of this violation will be dealt with more seriously.'] },
  memo: { name: 'Office memo / reminder (to staff)', title: 'OFFICE MEMORANDUM', receive: false, body: [
    '!Subject: {VIOL}', '{DET}', 'For your strict compliance. Thank you.'] },
};

// ---------------- form setup ----------------
$('#type').innerHTML = Object.entries(TYPES).map(([k, t]) => `<option value="${k}">${esc(t.name)}</option>`).join('');
$('#viol').innerHTML = VIOLATIONS.map((v) => `<option>${esc(v)}</option>`).join('');
$('#staff').innerHTML = ['All staff', ...roster.staff.map((p) => p.name)].map((n) => `<option value="${esc(n)}">`).join('');
const lh = ls.get('memoHead', { co: roster.company || 'COGON MEATSHOP', addr: 'Osmeña St., Brgy. 34, Cogon, Cagayan de Oro City', logo: true });
$('#co').value = lh.co; $('#addr').value = lh.addr; $('#logo').checked = lh.logo !== false;
$('#by').value = ls.get('memoBy', '');
$('#inc').value = today();
$('#due').value = addDays(today(), 5);

// ---------------- numbering + log (on this device) ----------------
const memos = () => ls.get('memos', []);
const tag = () => (cfg?.device || 'PC').split(/\s+/).map((w) => w[0]).join('').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'PC';
function nextNo() {
  const y = today().slice(0, 4);
  const n = 1 + memos().filter((m) => m.no.startsWith(`CMS-${y}-`)).length;
  return `CMS-${y}-${String(n).padStart(3, '0')}-${tag()}`;
}
function offenseNo(f) {
  if (f.type === 'memo' || !f.name) return '';
  const isNte = f.type === 'nte';
  const same = (m) => norm(m.name) === norm(f.name) && norm(m.violation) === norm(f.violation) && (m.type === 'nte') === isNte && m.status !== 'Cancelled';
  const fromSheet = ls.get('memosSheet', []).filter((m) => !memos().some((x) => x.no === m.no));
  return 1 + memos().filter(same).length + fromSheet.filter(same).length;
}

// ---------------- the live preview ----------------
let saved = null, editing = false;
const read = () => ({
  type: $('#type').value, name: $('#name').value.trim(), position: $('#pos').value.trim(),
  violation: $('#viol2').value.trim() || ($('#viol').value.startsWith('Other') ? '' : $('#viol').value),
  incident: $('#inc').value, details: $('#det').value.trim(), sanction: $('#san').value.trim(), due: $('#due').value, issued_by: $('#by').value.trim(),
});
const blank = (v, w = '__________') => v ? esc(v) : `<span class="blank">${w}</span>`;
function render() {
  if (editing) return;
  const f = read(), T = TYPES[f.type], off = saved ? saved.offense : offenseNo(f);   // once saved, keep its own number
  const no = saved?.no || nextNo();
  const san = f.sanction || (f.type === 'nte' ? 'disciplinary action, depending on your explanation' : '');
  const fill = (s) => s.replace('{DUE}', blank(longDate(f.due))).replace('{OFF}', blank(String(off))).replace('{SAN}', f.type === 'warning' || f.type === 'final' ? esc(san) : blank(san))
    .replace('{VIOL}', blank(f.violation)).replace('{DET}', blank(f.details, '(write the message here)'));
  const facts = `<div class="facts"><div><b>Violation:</b> ${blank(f.violation)}</div><div><b>Date of incident:</b> ${blank(longDate(f.incident))}</div><div><b>Details:</b> ${blank(f.details)}</div></div>`;
  $('#paper').innerHTML = `
    <div class="lh">${$('#logo').checked ? `<img src="logo.png" alt="${esc($('#co').value || 'COGON MEATSHOP')}">` : `<b>${esc($('#co').value || 'COGON MEATSHOP')}</b>`}<div>${esc($('#addr').value)}</div></div>
    <h2>${T.title}</h2>
    <table class="meta">
      <tr><td>Memo No.:</td><td>${esc(no)}</td></tr>
      <tr><td>Date:</td><td>${esc(longDate(today()))}</td></tr>
      <tr><td>To:</td><td>${blank(f.name)}${f.position ? ' — ' + esc(f.position) : ''}</td></tr>
      <tr><td>From:</td><td>${blank(f.issued_by)}</td></tr>
    </table><hr>
    <div class="body">${T.body.map((l) => l === '#' ? facts : l.startsWith('!') ? `<div class="facts"><div><b>${esc(l.slice(1).split(':')[0])}:</b> ${fill(l.slice(l.indexOf(':') + 2))}</div></div>` : `<p>${fill(esc(l).replace(/&#39;/g, "'"))}</p>`).join('')}</div>
    <div class="sig">
      <div>Issued by:<div class="line">${blank(f.issued_by, '')}</div></div>
      ${T.receive ? `<div>Received by:<div class="line">${blank(f.name, '')}</div><div class="small">Date/Time received: ______________</div></div>` : ''}
    </div>`;
  $('#off').hidden = !off;
  if (off) $('#off').textContent = `⚠ ${f.name}: this is ${f.type === 'nte' ? 'NTE' : 'sanction'} no. ${off} for “${f.violation || '…'}” on record.`;
  $('#due').closest('label').hidden = f.type !== 'nte';
  $('#status').textContent = saved ? `Saved as ${saved.no}` : '';
}
// fill position from the staff list
$('#name').addEventListener('input', () => {
  const p = roster.staff.find((x) => norm(x.name) === norm($('#name').value));
  if (p) $('#pos').value = p.position || '';
});
$('#f').addEventListener('input', (e) => {
  const head = ['co', 'addr', 'logo'].includes(e.target.id);
  if (saved && !head) { saved = null; }
  if (head) ls.set('memoHead', { co: $('#co').value, addr: $('#addr').value, logo: $('#logo').checked });
  if (e.target.id === 'by') ls.set('memoBy', $('#by').value);
  render();
});

// ---------------- save / print / edit ----------------
function check(f) {
  if (!f.name) return 'Write the employee name (or "All staff").';
  if (!f.violation) return f.type === 'memo' ? 'Write the subject.' : 'Choose or write the violation.';
  if (!f.issued_by) return 'Write who is issuing the memo.';
  if (f.type === 'nte' && f.due && f.due < addDays(today(), 5)) return 'The reply date must be at least 5 calendar days from today (DOLE rule).';
  return '';
}
function save() {
  if (saved) return saved;
  const f = read(), err = check(f);
  if (err) { toast('⚠ ' + err); return null; }
  const rec = { no: nextNo(), date: today(), ...f, type_name: TYPES[f.type].name, offense: offenseNo(f), device: cfg?.device || 'PC', sent: false, status: 'Issued' };
  ls.set('memos', [...memos(), rec]);
  saved = rec;
  render();
  sendLog();
  return rec;
}
$('#save').onclick = () => { if (save()) toast('Saved ✓ ' + saved.no); };
$('#print').onclick = () => {
  if (!editing && !save()) return;
  if (editing) { if (!save()) return; }
  setTimeout(() => window.print(), 50);
};
$('#edit').onclick = () => {
  editing = !editing;
  $('#paper').querySelector('.body')?.setAttribute('contenteditable', editing ? 'true' : 'false');
  $('#edit').textContent = editing ? '✅ Done editing' : '✏️ Edit wording';
  [...$('#f').elements].forEach((el) => { el.disabled = editing; });
  if (editing) toast('Tap the memo text to change the wording. Form is locked while editing.');
};
$('#clear').onclick = () => {
  if (editing) $('#edit').click();
  saved = null;
  ['name', 'pos', 'viol2', 'det', 'san'].forEach((id) => { $('#' + id).value = ''; });
  $('#inc').value = today(); $('#due').value = addDays(today(), 5);
  render();
};

// ---------------- send the log to the Google Sheet when online ----------------
async function call(body) {
  const r = await fetch(cfg.url, { method: 'POST', body: JSON.stringify({ ...body, code: cfg.code, device: cfg.device }), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow' });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'refused');
  return j;
}
let sending = false;
async function sendLog() {
  if (!cfg?.url || !navigator.onLine || sending) return;
  sending = true;
  try { await sendLog_(); } finally { sending = false; }
}
async function sendLog_() {
  const todo = memos().filter((m) => !m.sent);
  if (!todo.length) return;
  try {
    const j = await call({ action: 'memolog', items: todo.map(({ sent, ...m }) => m) });
    const ok = new Set(j.saved || []);
    ls.set('memos', memos().map((m) => (ok.has(m.no) ? { ...m, sent: true } : m)));
  } catch { /* try again later */ }
}
async function pullSheet() {   // memos made on other devices, for counting offenses
  if (!cfg?.url || !navigator.onLine) return;
  try { const j = await call({ action: 'memos' }); ls.set('memosSheet', j.memos || []); render(); } catch { /* offline */ }
}
addEventListener('online', () => { sendLog(); pullSheet(); });
if (navigator.serviceWorker) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
sendLog(); pullSheet();
