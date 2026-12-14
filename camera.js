// Live camera capture with a Timemark-style stamp burned into the photo.
// By design there is NO gallery / file upload: only a photo taken right now can be used. (Copied from the main system.)
const W = 480, H = 640; // portrait 3:4, about 40–70 KB as JPEG
const ACCENT = { in: '#1f9d55', break_out: '#d69e2e', break_in: '#d69e2e', out: '#c53030' };
const LABEL = { in: 'TIME IN', break_out: 'BREAK OUT', break_in: 'BREAK IN', out: 'TIME OUT' };

// The camera is kept "warm" for a short while after each photo, so the next person in line
// doesn't wait for it to start again (important when many staff clock in at the same minute).
const warm = { stream: null, facing: null, timer: null };
function release(ms) {
  clearTimeout(warm.timer);
  warm.timer = setTimeout(() => { warm.stream?.getTracks().forEach((t) => t.stop()); warm.stream = null; }, ms);
}
function el(html) { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }

/**
 * Opens a full-screen camera. Resolves with a JPEG data URL, or null if cancelled.
 * stamp: { name, type, company, place }   facingKey: localStorage key to remember the chosen camera
 */
/** Resolves with { photo: <JPEG data URL>, at: <ISO time the photo was taken> }, or null if cancelled. */
export function takeStampedPhoto({ stamp, facing = 'user', facingKey = 'cam_facing', hint = 'Show your face and uniform', keepWarmMs = 90000 }) {
  return new Promise((resolve) => {
    try { facing = localStorage.getItem(facingKey) || facing; } catch { /* ignore */ }
    let stream = null, done = false;
    const ov = el(`<div class="cam-ov" role="dialog" aria-label="Take attendance photo">
      <div class="cam-top"><b>${LABEL[stamp.type] || 'PHOTO'}</b><span class="cam-name">${escapeHtml(stamp.name || '')}</span></div>
      <div class="cam-stage"><video playsinline muted autoplay></video><img alt="" hidden><div class="cam-guide"></div><div class="cam-msg">Starting camera…</div></div>
      <div class="cam-hint">${escapeHtml(hint)}</div>
      <div class="cam-bar">
        <button class="cam-side" data-a="cancel">Not you?<br>Cancel</button>
        <button class="cam-shutter" data-a="shoot" aria-label="Take photo" disabled></button>
        <button class="cam-side" data-a="flip">↺ Flip</button>
      </div>
      <div class="cam-confirm" hidden>
        <div class="cc-q">Is this you? · Ikaw ba ito?</div>
        <div class="cc-name">${escapeHtml(stamp.name || '')}</div>
        <div class="cc-type">${LABEL[stamp.type] || ''}</div>
      </div>
      <div class="cam-bar" hidden data-review>
        <button class="cam-side cc-cancel" data-a="cancel">✕ Cancel</button>
        <button class="cam-side" data-a="retake">↺ Retake</button>
        <button class="cam-use" data-a="use">✓ Confirm</button>
      </div></div>`);
    document.body.appendChild(ov);
    const video = ov.querySelector('video'), img = ov.querySelector('img'), msg = ov.querySelector('.cam-msg');
    const shutter = ov.querySelector('[data-a="shoot"]');
    let shot = null;

    let shotAt = null;
    // keep the stream alive for the next person; it is switched off after keepWarmMs of no use
    const stop = () => { if (stream) { warm.stream = stream; warm.facing = facing; release(keepWarmMs); } stream = null; };
    const finish = (val) => { if (done) return; done = true; stop(); video.srcObject = null; ov.remove(); document.removeEventListener('keydown', onKey); resolve(val); };
    const onKey = (e) => { if (e.key === 'Escape') finish(null); };
    document.addEventListener('keydown', onKey);

    async function start() {
      stop(); shutter.disabled = true; msg.hidden = false; msg.textContent = 'Starting camera…';
      if (!navigator.mediaDevices?.getUserMedia) { msg.textContent = 'This device or browser has no camera access.'; return; }
      try {
        clearTimeout(warm.timer);
        const live = warm.stream && warm.facing === facing && warm.stream.getVideoTracks().some((t) => t.readyState === 'live');
        if (!live) { warm.stream?.getTracks().forEach((t) => t.stop()); warm.stream = null; }
        stream = live ? warm.stream : await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 960 }, height: { ideal: 1280 } }, audio: false });
        warm.stream = null;
        if (done) return stop();
        video.srcObject = stream;
        video.classList.toggle('mirror', facing === 'user');
        await video.play();
        msg.hidden = true; shutter.disabled = false;
      } catch (e) {
        msg.textContent = e.name === 'NotAllowedError'
          ? 'Camera is blocked. Allow the camera for this site (tap the lock icon in the address bar → Permissions), then try again.'
          : `Camera not available (${e.name || e.message}).`;
      }
    }

    function capture() {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw || !vh) return;
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const g = c.getContext('2d');
      // cover-crop the frame into 3:4 portrait; mirror selfies so it matches what they saw
      const scale = Math.max(W / vw, H / vh), dw = vw * scale, dh = vh * scale;
      g.save();
      if (facing === 'user') { g.translate(W, 0); g.scale(-1, 1); }
      g.drawImage(video, (W - dw) / 2, (H - dh) / 2, dw, dh);
      g.restore();
      shotAt = new Date();
      drawStamp(g, stamp, shotAt);
      shot = c.toDataURL('image/jpeg', 0.72);
      img.src = shot; img.hidden = false; video.hidden = true;
      ov.querySelector('.cam-bar:not([data-review])').hidden = true;
      ov.querySelector('[data-review]').hidden = false;
      ov.querySelector('.cam-confirm').hidden = false; ov.querySelector('.cam-hint').hidden = true; ov.querySelector('.cam-top').hidden = true; ov.classList.add('reviewing');
      stop();
    }

    ov.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'cancel') finish(null);
      if (a === 'shoot') capture();
      if (a === 'flip') { stream?.getTracks().forEach((t) => t.stop()); stream = null; facing = facing === 'user' ? 'environment' : 'user'; try { localStorage.setItem(facingKey, facing); } catch { /* ignore */ } start(); }
      if (a === 'retake') { shot = null; img.hidden = true; video.hidden = false; ov.querySelector('.cam-bar:not([data-review])').hidden = false; ov.querySelector('[data-review]').hidden = true;
        ov.querySelector('.cam-confirm').hidden = true; ov.querySelector('.cam-hint').hidden = false; ov.querySelector('.cam-top').hidden = false; ov.classList.remove('reviewing'); start(); }
      if (a === 'use' && shot) finish({ photo: shot, at: shotAt.toISOString() });
    });
    start();
  });
}

function drawStamp(g, s, now = new Date()) {
  const time = now.toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' });
  const date = now.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const bandH = 168, y0 = H - bandH;
  const grad = g.createLinearGradient(0, y0 - 40, 0, H);
  grad.addColorStop(0, 'rgba(0,0,0,0)'); grad.addColorStop(0.3, 'rgba(0,0,0,.55)'); grad.addColorStop(1, 'rgba(0,0,0,.8)');
  g.fillStyle = grad; g.fillRect(0, y0 - 40, W, bandH + 40);
  g.fillStyle = ACCENT[s.type] || '#9b1c1c'; g.fillRect(18, y0 + 14, 6, 92);
  g.fillStyle = '#fff'; g.textBaseline = 'top';
  g.font = 'bold 54px system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
  g.fillText(time, 36, y0 + 8);
  const tw = g.measureText(time).width;
  g.font = '600 18px system-ui, sans-serif'; g.fillText(date, 36 + tw + 16, y0 + 16);
  g.fillStyle = ACCENT[s.type] || '#9b1c1c';
  g.font = 'bold 18px system-ui, sans-serif'; g.fillText(LABEL[s.type] || '', 36 + tw + 16, y0 + 42);
  g.fillStyle = '#fff'; g.font = 'bold 22px system-ui, sans-serif'; fitText(g, s.name || '', 36, y0 + 72, W - 54);
  g.font = '16px system-ui, sans-serif'; g.fillStyle = 'rgba(255,255,255,.9)';
  fitText(g, `📍 ${s.place || ''}`, 36, y0 + 104, W - 54);
  fitText(g, s.company || '', 36, y0 + 128, W - 54);
  // small corner tag
  g.font = 'bold 13px system-ui, sans-serif';
  const tag = 'ATTENDANCE PHOTO';
  const tw2 = g.measureText(tag).width + 16;
  g.fillStyle = 'rgba(0,0,0,.5)'; g.fillRect(W - tw2 - 12, 12, tw2, 24);
  g.fillStyle = '#fff'; g.fillText(tag, W - tw2 - 4, 17);
}
function fitText(g, text, x, y, max) {
  let t = String(text);
  while (t.length > 3 && g.measureText(t).width > max) t = t.slice(0, -2);
  if (t !== String(text)) t = t.slice(0, -1) + '…';
  g.fillText(t, x, y);
}
function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/** one-time privacy notice (per person, per device); resolves true if accepted */
export function consentNotice({ company, name }) {
  return new Promise((resolve) => {
    const ov = el(`<div class="cam-ov consent" role="dialog">
      <div class="consent-card">
        <h2>📸 Photo notice</h2>
        <p><b>${escapeHtml(name)}</b>, ${escapeHtml(company || 'the shop')} will take your photo each time you time in, go on break, come back, and time out.</p>
        <ul>
          <li>Used only to confirm attendance and uniform.</li>
          <li>Saved on this tablet, then sent to the company's private Google Drive.</li>
          <li>Seen only by the admin and the owner.</li>
        </ul>
        <p class="tl">Kukunan ka ng litrato tuwing papasok, magbe-break, babalik, at uuwi — para lang sa attendance at uniporme. Makikita lang ng admin at may-ari.</p>
        <div class="consent-actions"><button data-a="no">Not now</button><button class="cam-use" data-a="yes">I agree · Sang-ayon ako</button></div>
      </div></div>`);
    document.body.appendChild(ov);
    ov.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a) { ov.remove(); resolve(a === 'yes'); }
    });
  });
}
