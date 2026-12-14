/**
 * Cogon Meatshop — attendance SYNC for the payroll Google Sheet.
 *
 * What it does when the tablet taps SYNC:
 *   1. Saves each photo in Google Drive:  Cogon Attendance Photos / 2026-12 / 2026-12-11 / <name> – <action> – <time>.jpg
 *   2. Adds one row per punch to the "Logs" tab (with a 📷 link to the photo). The same punch is never added twice.
 *   3. Writes the time into the DTR tab (Time in / Break out / Break in / Time out) — ONLY into empty cells,
 *      so anything you typed or corrected yourself is never overwritten.
 *
 * Setup: paste this whole file in Extensions → Apps Script, change SYNC_CODE, run "setup" once,
 * then Deploy → New deployment → Web app (Execute as: Me, Who has access: Anyone). Full steps are in the guide.
 */
const SYNC_CODE = 'cogon-lj664umj45';            // the same code is typed once on the tablet
const PHOTO_FOLDER = 'Cogon Attendance Photos';
const TZ = 'Asia/Manila';
const LABEL = { in: 'TIME IN', break_out: 'BREAK OUT', break_in: 'BREAK IN', out: 'TIME OUT' };
const DTR_COL = { in: 5, break_out: 6, break_in: 7, out: 8 };   // DTR columns E, F, G, H
const LOG_HEADERS = ['Record ID', 'Date', 'Time', 'Employee', 'Action', 'Device', 'Photo', 'DTR', 'Clock check', 'Synced at'];

// ---------------- web app (called by the tablet) ----------------
function doGet() {
  return ContentService.createTextOutput('Cogon attendance sync is running. Use this link on the tablet.');
}

function doPost(e) {
  const out = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let b;
  try { b = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: 'Bad data' }); }
  if (SYNC_CODE === 'CHANGE-ME') return out({ ok: false, error: 'The sheet script is not set up yet (SYNC_CODE).' });
  if (String(b.code || '') !== SYNC_CODE) return out({ ok: false, error: 'Wrong sync code. Check Settings on the tablet.' });
  try {
    if (b.action === 'roster') return out(Object.assign({ ok: true, server_time: new Date().toISOString() }, roster_()));
    if (b.action === 'sync') {
      const lock = LockService.getScriptLock();
      lock.waitLock(60000);
      try {
        const drift = b.sent_at ? Math.abs(Date.parse(b.sent_at) - Date.now()) : null;
        return out({ ok: true, results: saveItems_(b.items || [], { device: b.device, drift: drift }) });
      } finally { lock.releaseLock(); }
    }
    return out({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return out({ ok: false, error: String(err && err.message || err) });
  }
}

// ---------------- staff list for the tablet (from the Employees tab) ----------------
function roster_() {
  const ss = SpreadsheetApp.getActive();
  const emp = ss.getSheetByName('Employees');
  if (!emp) throw new Error('No "Employees" tab in the sheet.');
  const last = emp.getLastRow();
  const vals = last >= 5 ? emp.getRange(5, 2, last - 4, 2).getValues() : [];
  const staff = vals.filter((r) => String(r[0]).trim()).map((r) => ({ name: String(r[0]).trim(), position: String(r[1] || '').trim() }));
  let company = 'Cogon Meatshop';
  try { company = String(ss.getSheetByName('Settings').getRange('B13').getValue() || company); } catch (e) { /* keep default */ }
  return { company: company, staff: staff };
}

// ---------------- saving punches ----------------
function saveItems_(items, meta) {
  const ss = SpreadsheetApp.getActive();
  const logs = logsSheet_(ss);
  const seen = existingIds_(logs);
  const dtrIndex = dtrIndex_(ss);
  const results = [];
  const clock = meta.drift == null ? 'old tablet version' : meta.drift <= 5 * 60000 ? 'OK' : '⚠ tablet clock off by ' + Math.round(meta.drift / 60000) + ' min';
  for (const it of items) {
    try {
      if (!it || !it.id || !it.name || !LABEL[it.type] || !Date.parse(it.ts)) { results.push({ id: it && it.id, ok: false, error: 'Incomplete record' }); continue; }
      if (seen[it.id]) { results.push({ id: it.id, ok: true, duplicate: true }); continue; }
      const ts = new Date(it.ts);
      const date = Utilities.formatDate(ts, TZ, 'yyyy-MM-dd');
      const time = Utilities.formatDate(ts, TZ, 'h:mm a');
      let photoLink = '';
      if (it.photo) photoLink = savePhoto_(it, ts, date, time);
      const dtr = fillDtr_(ss, dtrIndex, it.name, date, it.type, ts);
      logs.appendRow([it.id, date, time, it.name, LABEL[it.type], meta.device || it.device || '',
        photoLink ? '=HYPERLINK("' + photoLink + '","📷 photo")' : (it.photo_note || ''), dtr, it.clock || clock, new Date()]);
      seen[it.id] = true;
      results.push({ id: it.id, ok: true, dtr: dtr });
    } catch (err) {
      results.push({ id: it && it.id, ok: false, error: String(err && err.message || err) });
    }
  }
  return results;
}

function logsSheet_(ss) {
  let sh = ss.getSheetByName('Logs');
  if (!sh) {
    sh = ss.insertSheet('Logs');
    sh.appendRow(LOG_HEADERS);
    sh.getRange(1, 1, 1, LOG_HEADERS.length).setFontWeight('bold').setBackground('#7a1f1f').setFontColor('#ffffff');
    sh.setFrozenRows(1);
    sh.getRange('B:C').setNumberFormat('@');   // keep Date and Time as plain text (exactly as the tablet recorded)
    sh.setColumnWidth(1, 90); sh.setColumnWidth(4, 200); sh.setColumnWidth(8, 260);
  }
  return sh;
}
function existingIds_(logs) {
  const n = logs.getLastRow();
  const ids = {};
  if (n > 1) logs.getRange(2, 1, n - 1, 1).getValues().forEach((r) => { if (r[0]) ids[String(r[0])] = true; });
  return ids;
}

// "2026-12-11|Juan Dela Cruz" → DTR row number
function dtrIndex_(ss) {
  const dtr = ss.getSheetByName('DTR');
  const idx = {};
  if (!dtr) return idx;
  const tz = ss.getSpreadsheetTimeZone();
  const n = dtr.getLastRow();
  if (n < 5) return idx;
  const vals = dtr.getRange(5, 1, n - 4, 2).getValues();
  vals.forEach((r, i) => {
    if (r[0] instanceof Date && String(r[1]).trim()) idx[Utilities.formatDate(r[0], tz, 'yyyy-MM-dd') + '|' + norm_(r[1])] = i + 5;
  });
  return idx;
}
const norm_ = (s) => String(s).trim().replace(/\s+/g, ' ').toLowerCase();

function fillDtr_(ss, idx, name, date, type, ts) {
  const row = idx[date + '|' + norm_(name)];
  if (!row) return 'Not in DTR (date outside this cut-off, or name not in Employees)';
  const cell = ss.getSheetByName('DTR').getRange(row, DTR_COL[type]);
  if (cell.getValue() !== '' && cell.getValue() !== null) return 'DTR already had a ' + LABEL[type].toLowerCase() + ' — not changed';
  const h = Number(Utilities.formatDate(ts, TZ, 'H')), m = Number(Utilities.formatDate(ts, TZ, 'm'));
  cell.setValue((h * 60 + m) / 1440).setNumberFormat('h:mm am/pm');   // a real time value, so the formulas can calculate
  return 'Filled in DTR row ' + row;
}

function savePhoto_(it, ts, date, time) {
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(String(it.photo));
  if (!m) return '';
  const folder = folderFor_(date);
  const safe = String(it.name).replace(/[\\/:*?"<>|]/g, '').trim();
  const fname = safe + ' – ' + LABEL[it.type] + ' – ' + time.replace(':', '.') + ' – ' + String(it.id).slice(0, 6) + '.jpg';
  const blob = Utilities.newBlob(Utilities.base64Decode(m[1]), 'image/jpeg', fname);
  const file = folder.createFile(blob);
  file.setDescription('Attendance photo · ' + it.name + ' · ' + LABEL[it.type] + ' · ' + date + ' ' + time + ' · ' + (it.device || ''));
  return file.getUrl();
}

// Cogon Attendance Photos / 2026-12 / 2026-12-11   (folder ids are remembered so it stays fast)
function folderFor_(date) {
  const props = PropertiesService.getScriptProperties();
  const key = 'folder_' + date;
  const known = props.getProperty(key);
  if (known) { try { return DriveApp.getFolderById(known); } catch (e) { /* deleted — make again */ } }
  const root = child_(null, PHOTO_FOLDER);
  const month = child_(root, date.slice(0, 7));
  const day = child_(month, date);
  props.setProperty(key, day.getId());
  return day;
}
function child_(parent, name) {
  const it = parent ? parent.getFoldersByName(name) : DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : (parent ? parent.createFolder(name) : DriveApp.createFolder(name));
}

// ---------------- sheet menu ----------------
function onOpen() {
  const ui = SpreadsheetApp.getUi();
  payrollMenu_(ui);
  ui.createMenu('⏱ Attendance')
    .addItem('Import backup file (CSV)…', 'showImport')
    .addItem('Fill DTR again from Logs', 'refillDtr')
    .addItem('Add FLEXI shift rule to this sheet', 'flexiMenu')
    .addToUi();
}

/** Run once from the editor: creates the Logs tab, adds the FLEXI rule, and asks for permission (Drive + Sheets). */
function setup() {
  const ss = SpreadsheetApp.getActive();
  ss.setSpreadsheetTimeZone(TZ);
  logsSheet_(ss);
  child_(null, PHOTO_FOLDER);
  const n = installFlexi_(ss);
  Logger.log('Setup done. FLEXI rule added to ' + n + ' DTR rows.');
}

/**
 * FLEXI shift = no fixed start/end. The person is only judged on TOTAL hours worked (Settings → Paid hours per day).
 * Use it for swaps, skeletal days, or an opener who takes a long break and closes.
 * This updates the DTR "Undertime" formulas and adds a Shift dropdown (column D). Safe to run more than once.
 */
function installFlexi_(ss) {
  const dtr = ss.getSheetByName('DTR'), set = ss.getSheetByName('Settings');
  if (!dtr || !set) return 0;
  const last = dtr.getLastRow();
  if (last < 5) return 0;
  const rng = dtr.getRange(5, 16, last - 4, 1);              // column P = Undertime (min)
  const f = rng.getFormulas();
  const re = /^=IF\(OR\(OR\(\$B(\d+)="",\$U\1<>"PRESENT",LEFT\(UPPER\(\$J\1\),1\)="Y"\),\$H\1="",\$S\1=""\),0,MAX\(0,ROUND\(\(\$S\1-\$H\1\)\*1440,0\)\)\)$/;
  let n = 0;
  const rows = [];
  const out = f.map((r, i) => {
    const m = re.exec(r[0]);
    if (/UPPER\(\$L\d+\)="FLEXI"/.test(r[0])) rows.push(i + 5);
    if (!m) return [r[0]];
    n++; rows.push(i + 5);
    const k = m[1];
    return ['=IF(OR(OR($B' + k + '="",$U' + k + '<>"PRESENT",LEFT(UPPER($J' + k + '),1)="Y"),$H' + k + '=""),0,' +
      'IF(UPPER($L' + k + ')="FLEXI",MAX(0,ROUND((Settings!$B$6-$N' + k + ')*60,0)),' +
      'IF($S' + k + '="",0,MAX(0,ROUND(($S' + k + '-$H' + k + ')*1440,0)))))'];
  });
  if (n) rng.setFormulas(out);
  // Settings: make sure there is a FLEXI shift row with a note
  const names = set.getRange('A17:A26').getValues().map((r) => String(r[0]).trim().toUpperCase());
  let at = names.indexOf('FLEXI');
  if (at < 0) at = names.indexOf('');
  if (at >= 0) {
    set.getRange(17 + at, 1).setValue('FLEXI');
    set.getRange(17 + at, 2, 1, 3).setValues([['', '', '']]);   // no start / end / break → judged on total hours only
  }
  // DTR column D: dropdown of the shift names (you can still type)
  if (rows.length) {
    const rule = SpreadsheetApp.newDataValidation().requireValueInRange(set.getRange('A17:A26'), true).setAllowInvalid(true).build();
    rows.forEach((r) => dtr.getRange(r, 4).setDataValidation(rule));
  }
  return n;
}

/**
 * After you start a NEW cut-off (copy of the file with new dates), or after fixing a name,
 * this writes every Logs entry into the DTR again — still only into EMPTY cells.
 */
function refillDtr() {
  const ss = SpreadsheetApp.getActive();
  const logs = logsSheet_(ss);
  const n = logs.getLastRow();
  if (n < 2) return SpreadsheetApp.getUi().alert('No logs yet.');
  const idx = dtrIndex_(ss);
  const rev = {}; Object.keys(LABEL).forEach((k) => { rev[LABEL[k]] = k; });
  const rows = logs.getRange(2, 1, n - 1, 5).getValues();
  let filled = 0;
  rows.forEach((r) => {
    const type = rev[r[4]]; if (!type) return;
    const date = r[1] instanceof Date ? Utilities.formatDate(r[1], ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd') : String(r[1]);
    const t = r[2] instanceof Date ? r[2] : null;
    let hm;
    if (t) hm = [Number(Utilities.formatDate(t, ss.getSpreadsheetTimeZone(), 'H')), Number(Utilities.formatDate(t, ss.getSpreadsheetTimeZone(), 'm'))];
    else { const mm = /(\d+):(\d+)\s*(AM|PM)/i.exec(String(r[2])); if (!mm) return; hm = [(Number(mm[1]) % 12) + (/pm/i.test(mm[3]) ? 12 : 0), Number(mm[2])]; }
    const row = idx[date + '|' + norm_(r[3])]; if (!row) return;
    const cell = ss.getSheetByName('DTR').getRange(row, DTR_COL[type]);
    if (cell.getValue() === '' || cell.getValue() === null) { cell.setValue((hm[0] * 60 + hm[1]) / 1440).setNumberFormat('h:mm am/pm'); filled++; }
  });
  SpreadsheetApp.getUi().alert(filled + ' time(s) filled into the DTR.');
}

// ---------------- import a backup file from the tablet (no internet on the tablet) ----------------
function showImport() {
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:sans-serif;font-size:14px">' +
    '<p>Choose the <b>attendance.csv</b> from the tablet\'s backup ZIP (unzip it first).</p>' +
    '<input type="file" id="f" accept=".csv,text/csv"><p id="m"></p>' +
    '<p style="color:#666">Photos are inside the ZIP\'s <b>photos</b> folder — upload that folder to Drive yourself if you need them. Records already in Logs are skipped.</p>' +
    '<script>' +
    'document.getElementById("f").onchange=function(e){var r=new FileReader();r.onload=function(){document.getElementById("m").textContent="Importing…";' +
    'google.script.run.withSuccessHandler(function(x){document.getElementById("m").textContent=x;}).withFailureHandler(function(err){document.getElementById("m").textContent="Error: "+err.message;}).importCsv(r.result);};r.readAsText(e.target.files[0]);};' +
    '</script></div>').setWidth(420).setHeight(260);
  SpreadsheetApp.getUi().showModalDialog(html, 'Import tablet backup');
}
function importCsv(text) {
  const rows = Utilities.parseCsv(String(text).replace(/^﻿/, ''));
  const head = rows.shift().map((h) => String(h).trim());
  const col = (n) => head.indexOf(n);
  const items = rows.filter((r) => r[col('id')]).map((r) => ({
    id: r[col('id')], name: r[col('name')], position: r[col('position')], type: r[col('type')], ts: r[col('ts')], device: r[col('device')],
    photo_note: r[col('photo_file')] ? 'in backup ZIP: ' + r[col('photo_file')] : '', clock: 'from backup file',
  }));
  const lock = LockService.getScriptLock(); lock.waitLock(60000);
  try {
    const res = saveItems_(items, { device: '', drift: null });
    const added = res.filter((x) => x.ok && !x.duplicate).length, dup = res.filter((x) => x.duplicate).length, bad = res.filter((x) => !x.ok).length;
    return added + ' added, ' + dup + ' already there' + (bad ? ', ' + bad + ' could not be read' : '') + '.';
  } finally { lock.releaseLock(); }
}

function flexiMenu() {
  const n = installFlexi_(SpreadsheetApp.getActive());
  SpreadsheetApp.getUi().alert(n ? 'FLEXI rule added to ' + n + ' DTR rows. Pick FLEXI in the DTR "Shift" column for flexible days.' : 'FLEXI rule is already in place (or the DTR layout is different).');
}

// =====================================================================================
//  PAYROLL AUTOMATION  (menu: 💰 Payroll)
//  • SSS / PhilHealth / Pag-IBIG computed from the daily rate (type an amount in Employees to override)
//  • Withholding tax (TRAIN table) with a "minimum wage earner" switch per employee
//  • Recurring deduction per employee (cash advance plan, uniform, etc.)
//  • Finalize cut-off → saved to "Payroll History";  13th month computed from the history
//  • Start next cut-off → new dates, clears the typed DTR times (history is kept)
// =====================================================================================
const P_FIRST = 7, P_LAST = 36;            // Payroll rows (one per Employees row 5..34)
const HIST_HEADERS = ['Period start', 'Period end', 'Employee', 'Position', 'Daily rate', 'Days paid', 'Basic pay',
  'Late/UT/OB deduction', 'Gross pay', 'SSS', 'PhilHealth', 'Pag-IBIG', 'Loans', 'Other deductions', 'Withholding tax',
  'Total deductions', 'NET PAY', 'Finalized at'];

function payrollMenu_(ui) {
  ui.createMenu('💰 Payroll')
    .addItem('1. Set up automatic deductions (one time)', 'installPayrollAutomation')
    .addSeparator()
    .addItem('Finalize this cut-off (save to history)', 'finalizeCutoff')
    .addItem('Start next cut-off', 'startNextCutoff')
    .addSeparator()
    .addItem('Update 13th month tab', 'refresh13th')
    .addToUi();
}

/** One-time (safe to run again): adds the contribution settings, Employees columns and Payroll formulas. */
function installPayrollAutomation() {
  const ss = SpreadsheetApp.getActive();
  const set = ss.getSheetByName('Settings'), emp = ss.getSheetByName('Employees'), pay = ss.getSheetByName('Payroll');
  if (!set || !emp || !pay) throw new Error('Settings, Employees and Payroll tabs are needed.');

  // ---- Settings: contribution table (J15:L40) — yellow cells can be edited later ----
  const S = [
    ['GOVERNMENT DEDUCTIONS (employee share) — edit the yellow cells if rates change', '', ''],
    ['Item', 'Value', 'Note'],
    ['Monthly salary = daily rate ×', 26, 'Days used to turn the daily rate into a monthly salary'],
    ['Deduct contributions on', 'SPLIT', 'SPLIT = half each cut-off · 1ST = all on the 1st cut-off · 2ND = all on the 2nd'],
    ['SSS employee share', 0.05, '5% of the Monthly Salary Credit (2025+ rate)'],
    ['SSS minimum MSC', 5000, ''],
    ['SSS maximum MSC', 35000, ''],
    ['PhilHealth employee share', 0.025, 'Half of 5%'],
    ['PhilHealth salary floor', 10000, ''],
    ['PhilHealth salary ceiling', 100000, ''],
    ['Pag-IBIG employee share', 0.02, '1% if monthly salary is ₱1,500 or less'],
    ['Pag-IBIG max salary basis', 10000, 'So the maximum is ₱200 a month'],
    ['WITHHOLDING TAX — monthly table (TRAIN, 2023 onwards)', '', ''],
    ['Monthly taxable over', 'Fixed tax', 'Plus rate on the excess'],
    [0, 0, 0], [20833, 0, 0.15], [33333, 1875, 0.20], [66667, 8541.8, 0.25], [166667, 33541.8, 0.30], [666667, 183541.8, 0.35],
    ['This cut-off is the', '=IF(DAY($B$5)<=15,"1ST","2ND")', 'Automatic from the period END date'],
    ['NEXT CUT-OFF DATES (used by "Start next cut-off")', '', ''],
    ['1st cut-off ends on day', 13, 'Payday 15th'],
    ['2nd cut-off ends … days before month end', 2, 'e.g. 2 → the 28th (30-day month) or 29th (31-day month)'],
  ];
  // keep values you already changed (only fill empty cells)
  const cur = set.getRange(15, 10, S.length, 3).getValues();
  const vals = S.map((row, i) => row.map((v, j) => (cur[i][j] === '' || cur[i][j] === null || i <= 1 || i === 12 || i === 13 || i === 20 || i === 21 && j !== 1) ? v : cur[i][j]));
  set.getRange(15, 10, S.length, 3).setValues(vals);
  set.getRange('J15').setFontWeight('bold'); set.getRange('J27').setFontWeight('bold'); set.getRange('J36').setFontWeight('bold');
  set.getRange('J16:L16').setFontWeight('bold'); set.getRange('J28:L28').setFontWeight('bold');
  set.getRange('K17:K26').setBackground('#fff2cc').setFontColor('#1f4e9c');
  set.getRange('J29:L34').setBackground('#fff2cc').setFontColor('#1f4e9c');
  set.getRange('K37:K38').setBackground('#fff2cc').setFontColor('#1f4e9c');
  set.getRange('K19').setNumberFormat('0.0%'); set.getRange('K22').setNumberFormat('0.0%'); set.getRange('K25').setNumberFormat('0.0%'); set.getRange('L29:L34').setNumberFormat('0%');
  set.setColumnWidth(10, 300); set.setColumnWidth(11, 90); set.setColumnWidth(12, 420);

  // ---- Employees: F–H become "override" (blank = automatic); new columns L–N ----
  emp.getRange('F4:H4').setValues([['SSS (₱) — blank = auto', 'PhilHealth (₱) — blank = auto', 'Pag-IBIG (₱) — blank = auto']]);
  emp.getRange('L4:N4').setValues([['Gov\'t deductions? (N = none)', 'Minimum wage earner? (Y = no tax)', 'Other deduction every cut-off (₱)']])
    .setFontWeight('bold').setWrap(true);
  // existing zeros in F–H were placeholders → make them automatic
  const ov = emp.getRange(5, 6, 30, 3).getValues();
  emp.getRange(5, 6, 30, 3).setValues(ov.map((r) => r.map((v) => (v === 0 ? '' : v))));
  emp.getRange('L5:N34').setBackground('#fff2cc').setFontColor('#1f4e9c');

  // ---- Payroll: helper columns AK–AQ and new formulas for SSS / PhilHealth / Pag-IBIG / total ----
  pay.getRange('AK6:AQ6').setValues([['Monthly salary', 'SSS (auto)', 'PhilHealth (auto)', 'Pag-IBIG (auto)', 'Other deduction (every cut-off)', 'Withholding tax', 'Contribution share this cut-off']])
    .setFontWeight('bold').setWrap(true);
  const f = [];
  for (let r = P_FIRST; r <= P_LAST; r++) {
    const e = r - 2, B = '$B' + r;
    const share = 'IF(Settings!$K$18="SPLIT",0.5,IF(UPPER(Settings!$K$18)=Settings!$K$35,1,0))';
    const govOff = 'UPPER(LEFT(Employees!$L' + e + '&""))="N"';
    f.push([
      '=IF(' + B + '="","",$D' + r + '*Settings!$K$17)',                                                                  // AK monthly
      '=IF(OR(' + B + '="",' + govOff + '),0,ROUND(Settings!$K$19*MIN(Settings!$K$21,MAX(Settings!$K$20,FLOOR($AK' + r + '+250,500)))*$AQ' + r + ',2))', // AL SSS
      '=IF(OR(' + B + '="",' + govOff + '),0,ROUND(Settings!$K$22*MIN(Settings!$K$24,MAX(Settings!$K$23,$AK' + r + '))*$AQ' + r + ',2))',   // AM PhilHealth
      '=IF(OR(' + B + '="",' + govOff + '),0,ROUND(IF($AK' + r + '<=1500,0.01,Settings!$K$25)*MIN(Settings!$K$26,$AK' + r + ')*$AQ' + r + ',2))', // AN Pag-IBIG
      '=IF(' + B + '="",0,N(Employees!$N' + e + '))',                                                                     // AO other
      '=IF(OR(' + B + '="",UPPER(LEFT(Employees!$M' + e + '&""))="Y"),0,ROUND(MAX(0,VLOOKUP(MAX(0,($R' + r + '-$S' + r + '-$T' + r + '-$U' + r + ')*2),Settings!$J$29:$L$34,2,TRUE)+(MAX(0,($R' + r + '-$S' + r + '-$T' + r + '-$U' + r + ')*2)-VLOOKUP(MAX(0,($R' + r + '-$S' + r + '-$T' + r + '-$U' + r + ')*2),Settings!$J$29:$L$34,1,TRUE))*VLOOKUP(MAX(0,($R' + r + '-$S' + r + '-$T' + r + '-$U' + r + ')*2),Settings!$J$29:$L$34,3,TRUE))/2,2))', // AP tax
      '=' + share,                                                                                                        // AQ share
    ]);
  }
  pay.getRange(P_FIRST, 37, f.length, 7).setFormulas(f);
  const sut = [], x = [];
  for (let r = P_FIRST; r <= P_LAST; r++) {
    const e = r - 2, B = '$B' + r;
    sut.push([
      '=IF(' + B + '="","",IF(Employees!$F' + e + '="",$AL' + r + ',N(Employees!$F' + e + ')))',
      '=IF(' + B + '="","",IF(Employees!$G' + e + '="",$AM' + r + ',N(Employees!$G' + e + ')))',
      '=IF(' + B + '="","",IF(Employees!$H' + e + '="",$AN' + r + ',N(Employees!$H' + e + ')))',
    ]);
    x.push(['=IF(' + B + '="","",$S' + r + '+$T' + r + '+$U' + r + '+$V' + r + '+N($W' + r + ')+$AO' + r + '+$AP' + r + ')']);
  }
  pay.getRange(P_FIRST, 19, sut.length, 3).setFormulas(sut);   // S, T, U
  pay.getRange(P_FIRST, 24, x.length, 1).setFormulas(x);       // X total deductions
  pay.getRange('AK7:AP36').setNumberFormat('#,##0.00');
  pay.getRange('AQ7:AQ36').setNumberFormat('0%');

  // ---- Payslip: "Cash Adv. / Other" line now also shows tax + recurring deduction ----
  const slip = ss.getSheetByName('Payslip');
  let fixed = 0;
  if (slip) {
    const rng = slip.getDataRange(), v = rng.getValues(), fm = rng.getFormulas();
    for (let i = 0; i < v.length; i++) for (let j = 0; j < v[i].length; j++) {
      if (String(v[i][j]).trim() === 'Cash Adv. / Other') {
        slip.getRange(i + 1, j + 1).setValue('Tax / Cash Adv. / Other');
        const target = slip.getRange(i + 1, j + 3);   // value sits two columns to the right (E → G)
        const m = /INDEX\(Payroll!\$W\$7:\$W\$36,(\d+)\)/.exec(fm[i][j + 2] || '');
        if (m) { target.setFormula('=IFERROR(N(INDEX(Payroll!$W$7:$W$36,' + m[1] + '))+INDEX(Payroll!$AO$7:$AO$36,' + m[1] + ')+INDEX(Payroll!$AP$7:$AP$36,' + m[1] + '),"")'); fixed++; }
      }
    }
  }
  historySheet_(ss); thirteenthSheet_(ss);
  const msg = 'Done ✓\n\n• SSS, PhilHealth and Pag-IBIG are now automatic (Employees F–H: leave blank = auto, or type an amount to override).\n' +
    '• Employees L: type N for anyone with no government deductions. M: type Y for minimum wage earners (no tax). N: a fixed deduction every cut-off.\n' +
    '• Rates are in Settings J15 onwards.\n• Payslips updated: ' + fixed + '.';
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
  return fixed;
}

function historySheet_(ss) {
  let h = ss.getSheetByName('Payroll History');
  if (!h) {
    h = ss.insertSheet('Payroll History');
    h.getRange(1, 1, 1, HIST_HEADERS.length).setValues([HIST_HEADERS]).setFontWeight('bold').setBackground('#7a1f1f').setFontColor('#ffffff');
    h.setFrozenRows(1);
  }
  return h;
}

/** Saves this cut-off's payroll (as fixed numbers) into "Payroll History". Running it again for the same period replaces it. */
function finalizeCutoff() {
  const ss = SpreadsheetApp.getActive(), ui = SpreadsheetApp.getUi();
  const set = ss.getSheetByName('Settings'), pay = ss.getSheetByName('Payroll');
  const start = set.getRange('B4').getValue(), end = set.getRange('B5').getValue();
  const tz = ss.getSpreadsheetTimeZone(), key = (d) => Utilities.formatDate(new Date(d), tz, 'yyyy-MM-dd');
  const h = historySheet_(ss);
  const n = h.getLastRow();
  const existing = n > 1 ? h.getRange(2, 1, n - 1, 2).getValues() : [];
  const dup = existing.some((r) => key(r[0]) === key(start) && key(r[1]) === key(end));
  if (dup && ui.alert('This cut-off is already in the history.', 'Replace it with the current numbers?', ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  if (dup) for (let i = existing.length - 1; i >= 0; i--) if (key(existing[i][0]) === key(start) && key(existing[i][1]) === key(end)) h.deleteRow(i + 2);
  const rows = pay.getRange(P_FIRST, 1, P_LAST - P_FIRST + 1, 43).getValues();
  const now = new Date();
  const out = rows.filter((r) => String(r[1]).trim()).map((r) => [start, end, r[1], r[2], r[3], Number(r[4]) + Number(r[5]) + Number(r[6]) + Number(r[7] || 0),
    r[12], r[16], r[17], r[18], r[19], r[20], r[21], Number(r[22] || 0) + Number(r[40] || 0), r[41], r[23], r[24], now]);
  if (out.length) h.getRange(h.getLastRow() + 1, 1, out.length, HIST_HEADERS.length).setValues(out);
  refresh13th(true);
  ui.alert('Saved ✓', out.length + ' employees saved for ' + key(start) + ' to ' + key(end) + '.\nPrint the payslips now if you haven\'t, then use "Start next cut-off".', ui.ButtonSet.OK);
}

/** Moves Settings to the next period, clears the times typed in the DTR, then refills from Logs. */
function startNextCutoff() {
  const ss = SpreadsheetApp.getActive(), ui = SpreadsheetApp.getUi();
  const set = ss.getSheetByName('Settings'), dtr = ss.getSheetByName('DTR'), pay = ss.getSheetByName('Payroll');
  const end = new Date(set.getRange('B5').getValue());
  const tz = ss.getSpreadsheetTimeZone(), key = (d) => Utilities.formatDate(new Date(d), tz, 'yyyy-MM-dd');
  const h = historySheet_(ss), n = h.getLastRow();
  const saved = n > 1 && h.getRange(2, 2, n - 1, 1).getValues().some((r) => key(r[0]) === key(end));
  if (!saved && ui.alert('This cut-off is not finalized yet.', 'Start the next one anyway? (the current DTR times will be cleared)', ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  const next = nextPeriod_(key(end), Number(set.getRange('K37').getValue()) || 13, Number(set.getRange('K38').getValue()) || 2);
  if (ui.alert('Start next cut-off?', 'New period: ' + next.start + ' to ' + next.end + '\n\nThe DTR times will be cleared and refilled from Logs. Continue?', ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  // written as =DATE(...) so the date is exact whatever the time zone of the script
  const asDate = (k) => '=DATE(' + k.slice(0, 4) + ',' + Number(k.slice(5, 7)) + ',' + Number(k.slice(8, 10)) + ')';
  set.getRange('B4').setFormula(asDate(next.start)); set.getRange('B5').setFormula(asDate(next.end));
  SpreadsheetApp.flush();
  // clear only what was typed: Status, Shift, times, OT, Excused, Remarks — on staff rows (column B has a name)
  const last = dtr.getLastRow();
  const names = dtr.getRange(5, 2, last - 4, 1).getValues();
  names.forEach((r, i) => { if (String(r[0]).trim()) dtr.getRange(i + 5, 3, 1, 9).clearContent(); });
  pay.getRange('H7:H36').clearContent(); pay.getRange('W7:W36').clearContent();
  SpreadsheetApp.flush();
  try { refillDtr(); } catch (e) { /* no logs yet */ }
}
/** '2026-12-13' → { start: '2026-12-14', end: '2026-12-29' } using the shop's rule (13th, and N days before month end) */
function nextPeriod_(prevEndKey, firstEndDay, daysBeforeEnd) {
  const [y0, m0, d0] = prevEndKey.split('-').map(Number);
  const ymd = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.toISOString().slice(0, 10); };
  const start = ymd(y0, m0, d0 + 1);
  const [ys, ms] = start.split('-').map(Number);
  const cands = [];
  for (let k = 0; k <= 1; k++) {
    const dim = new Date(Date.UTC(ys, ms - 1 + k + 1, 0)).getUTCDate();
    cands.push(ymd(ys, ms + k, Math.min(firstEndDay, dim)), ymd(ys, ms + k, dim - daysBeforeEnd));
  }
  return { start: start, end: cands.filter((d) => d >= start).sort()[0] };
}
// ---------------- 13th month (from Payroll History) ----------------
function thirteenthSheet_(ss) {
  let t = ss.getSheetByName('13th Month');
  if (!t) {
    t = ss.insertSheet('13th Month');
    t.getRange('A1').setValue('13TH MONTH PAY').setFontWeight('bold');
    t.getRange('A2:B2').setValues([['Year', new Date().getFullYear()]]); t.getRange('B2').setBackground('#fff2cc').setFontColor('#1f4e9c');
    t.getRange('A3').setValue('= (Basic pay − late/undertime deductions) of all FINALIZED cut-offs in the year ÷ 12. Overtime and holiday premiums are not included.');
    t.getRange('A5:E5').setValues([['Employee', 'Position', 'Cut-offs counted', 'Total basic pay (net of late/UT)', '13th month pay']]).setFontWeight('bold').setBackground('#7a1f1f').setFontColor('#ffffff');
    t.setFrozenRows(5); t.setColumnWidth(1, 220); t.setColumnWidth(4, 220); t.setColumnWidth(5, 140);
  }
  return t;
}
function refresh13th(quiet) {
  const ss = SpreadsheetApp.getActive(), t = thirteenthSheet_(ss), emp = ss.getSheetByName('Employees');
  const names = emp.getRange(5, 2, 30, 2).getValues().filter((r) => String(r[0]).trim());
  const rows = names.map((r, i) => {
    const row = 6 + i, nm = '$A' + row;
    return [r[0], r[1],
      '=COUNTIFS(\'Payroll History\'!$C:$C,' + nm + ',\'Payroll History\'!$B:$B,">="&DATE($B$2,1,1),\'Payroll History\'!$B:$B,"<="&DATE($B$2,12,31))',
      '=SUMIFS(\'Payroll History\'!$G:$G,\'Payroll History\'!$C:$C,' + nm + ',\'Payroll History\'!$B:$B,">="&DATE($B$2,1,1),\'Payroll History\'!$B:$B,"<="&DATE($B$2,12,31))-SUMIFS(\'Payroll History\'!$H:$H,\'Payroll History\'!$C:$C,' + nm + ',\'Payroll History\'!$B:$B,">="&DATE($B$2,1,1),\'Payroll History\'!$B:$B,"<="&DATE($B$2,12,31))',
      '=ROUND($D' + row + '/12,2)'];
  });
  t.getRange(6, 1, 60, 5).clearContent();
  if (rows.length) {
    t.getRange(6, 1, rows.length, 2).setValues(rows.map((r) => r.slice(0, 2)));
    t.getRange(6, 3, rows.length, 3).setFormulas(rows.map((r) => r.slice(2)));
    t.getRange(6, 4, rows.length, 2).setNumberFormat('#,##0.00');
  }
  if (!quiet) SpreadsheetApp.getUi().alert('13th month updated for ' + rows.length + ' employees.');
}
