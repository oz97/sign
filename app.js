'use strict';

/* The whole tool runs in the browser. A PDF that was marked for signing carries the
   signature spots inside its own metadata (MARK_KEY), so one fixed link serves every document.
   Spots are stored as fractions of the page as it is displayed (after rotation). */

// pdf.js 3.11.174 and pdf-lib 1.17.1 are kept in vendor/, so nothing loads from another site.
const PDFJS_DIR = new URL('vendor/pdfjs/', document.baseURI).href;
const MARK_KEY = 'SignHereSpots';

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
const round4 = v => Math.round(v * 1e4) / 1e4;

const S = {
  bytes: null,     // the PDF being worked on
  name: '',        // its file name
  doc: null,       // pdf.js document on screen
  spots: [],       // [{p, x, y, w, h}] page index + fractions of the displayed page
  mode: 'home',    // home | prepare | sign | done
  locked: false,   // true when the spots came with the file (the signer cannot move them)
  sig: null,       // {url, w, h} the drawn signature as a PNG data URL
  out: null,       // {bytes, name, kind} the file ready to send
};

/* ---------- small UI helpers ---------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function busy(text) { $('busy').textContent = text || ''; $('busy').hidden = !text; }
let toastTimer = 0;
function toast(text) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}
function baseName(name) {
  return (name || 'מסמך').replace(/\.pdf$/i, '').replace(/ - (לחתימה|חתום)$/, '');
}

/* ---------- reading and writing the signature spots inside the PDF ---------- */

function infoDict(lib, create) {
  const ctx = lib.context;
  let info = ctx.trailerInfo.Info ? ctx.lookup(ctx.trailerInfo.Info) : undefined;
  if (!(info instanceof PDFLib.PDFDict)) {
    if (!create) return null;
    info = ctx.obj({});
    ctx.trailerInfo.Info = ctx.register(info);
  }
  return info;
}

function cleanSpots(list, pageCount) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list.slice(0, 50)) {
    if (!s || typeof s !== 'object') continue;
    const p = s.p, x = +s.x, y = +s.y, w = +s.w, h = +s.h;
    if (!Number.isInteger(p) || p < 0 || p >= pageCount) continue;
    if (![x, y, w, h].every(Number.isFinite)) continue;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 1.001 || y + h > 1.001) continue;
    out.push({ p, x, y, w, h });
  }
  return out;
}

function readSpots(lib) {
  try {
    const info = infoDict(lib, false);
    const v = info && info.lookup(PDFLib.PDFName.of(MARK_KEY));
    if (!v || typeof v.decodeText !== 'function') return [];
    const data = JSON.parse(v.decodeText());
    return cleanSpots(data && data.spots, lib.getPageCount());
  } catch (e) {
    return [];
  }
}

function writeSpots(lib, spots) {
  const info = infoDict(lib, true);
  const key = PDFLib.PDFName.of(MARK_KEY);
  if (spots && spots.length) {
    const data = { v: 1, spots: spots.map(s => ({ p: s.p, x: round4(s.x), y: round4(s.y), w: round4(s.w), h: round4(s.h) })) };
    info.set(key, PDFLib.PDFHexString.fromText(JSON.stringify(data)));
  } else {
    info.delete(key);
  }
}

/* ---------- opening a document ---------- */

function docParams(bytes) {
  return {
    data: bytes.slice(),   // pdf.js takes ownership of the buffer it is given
    isEvalSupported: false, // closes CVE-2024-4367: a crafted PDF font could run script in this pdf.js version
    cMapUrl: PDFJS_DIR + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: PDFJS_DIR + 'standard_fonts/',
  };
}

// For a protected or damaged PDF that cannot be edited: turn every page into an image.
async function rasterize(bytes) {
  const src = await pdfjsLib.getDocument(docParams(bytes)).promise;
  try {
    const out = await PDFLib.PDFDocument.create();
    for (let i = 1; i <= src.numPages; i++) {
      const page = await src.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(2, Math.sqrt(4e6 / (base.width * base.height)));
      const vp = page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const jpg = await out.embedJpg(c.toDataURL('image/jpeg', 0.85));
      out.addPage([base.width, base.height]).drawImage(jpg, { x: 0, y: 0, width: base.width, height: base.height });
      c.width = c.height = 0;
    }
    return await out.save();
  } finally {
    src.destroy();
  }
}

async function openFile(file) {
  if (!file) return;
  if (typeof pdfjsLib === 'undefined' || typeof PDFLib === 'undefined') {
    toast('הדף לא נטען במלואו. בודקים את החיבור לאינטרנט ומרעננים.');
    return;
  }
  busy('טוען את המסמך…');
  try {
    let bytes = new Uint8Array(await file.arrayBuffer());
    let spots = [], converted = false;
    try {
      const lib = await PDFLib.PDFDocument.load(bytes, { updateMetadata: false });
      spots = readSpots(lib);
    } catch (e) {
      bytes = await rasterize(bytes);
      converted = true;
    }
    const doc = await pdfjsLib.getDocument(docParams(bytes)).promise;
    if (S.doc) S.doc.destroy();
    Object.assign(S, { bytes, name: file.name, doc, spots, locked: spots.length > 0, sig: null, out: null });
    S.mode = S.locked ? 'sign' : 'prepare';
    $('home').hidden = true; $('work').hidden = false; $('restart').hidden = false;
    await buildPages(doc);
    drawSpots();
    if (S.locked) scrollToSpot(S.spots[0]); else window.scrollTo(0, 0);
    if (converted) toast('המסמך מוגן מפני עריכה, ולכן הדפים הומרו לתמונות.');
  } catch (e) {
    console.error(e);
    toast(e && e.name === 'PasswordException'
      ? 'המסמך נעול בסיסמה. צריך להסיר את הסיסמה לפני החתימה.'
      : 'לא הצלחתי לפתוח את הקובץ. צריך לבחור קובץ PDF תקין.');
  } finally {
    busy('');
    $('file').value = '';
  }
}

function restart() {
  if (S.doc) S.doc.destroy();
  if (pageWatcher) pageWatcher.disconnect();
  Object.assign(S, { bytes: null, name: '', doc: null, spots: [], mode: 'home', locked: false, sig: null, out: null });
  $('pages').textContent = '';
  $('work').hidden = true; $('home').hidden = false; $('restart').hidden = true;
  updateChrome();
  window.scrollTo(0, 0);
}

/* ---------- showing the pages ---------- */

let pageWatcher = null;

async function buildPages(doc) {
  const host = $('pages');
  host.textContent = '';
  if (pageWatcher) pageWatcher.disconnect();
  pageWatcher = new IntersectionObserver(entries => {
    for (const e of entries) (e.isIntersecting ? paint : unpaint)(e.target);
  }, { rootMargin: '800px 0px' });
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const wrap = el('div', 'page');
    wrap.dataset.p = String(i - 1);
    wrap.style.aspectRatio = vp.width + ' / ' + vp.height;
    wrap.append(el('canvas'), el('div', 'layer'));
    wrap._page = page; wrap._vp = vp;
    host.append(wrap);
    pageWatcher.observe(wrap);
  }
}

async function paint(wrap) {
  if (wrap._painted || wrap._task || !wrap.clientWidth) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const base = wrap._vp;
  const scale = Math.min(wrap.clientWidth * dpr / base.width, Math.sqrt(5e6 / (base.width * base.height)));
  const vp = wrap._page.getViewport({ scale });
  const canvas = wrap.querySelector('canvas');
  canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
  const task = wrap._page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
  wrap._task = task;
  try { await task.promise; wrap._painted = true; }
  catch (e) { /* cancelled */ }
  finally { if (wrap._task === task) wrap._task = null; }
}

function unpaint(wrap) {
  if (wrap._task) { wrap._task.cancel(); wrap._task = null; }
  if (wrap._painted) {
    const c = wrap.querySelector('canvas');
    c.width = c.height = 0;
    wrap._painted = false;
  }
}

function pageWrap(p) { return document.querySelector('.page[data-p="' + p + '"]'); }

function scrollToSpot(s) {
  const wrap = s && pageWrap(s.p);
  if (!wrap) return;
  const r = wrap.getBoundingClientRect();
  const y = window.scrollY + r.top + (s.y + s.h / 2) * r.height - window.innerHeight / 2;
  window.scrollTo(0, Math.max(0, y));
}

/* ---------- the signature spots on screen ---------- */

function place(box, s) {
  box.style.left = s.x * 100 + '%'; box.style.top = s.y * 100 + '%';
  box.style.width = s.w * 100 + '%'; box.style.height = s.h * 100 + '%';
}

function drawSpots() {
  document.querySelectorAll('.layer').forEach(l => { l.textContent = ''; });
  if (S.mode === 'prepare' || S.mode === 'sign') {
    for (const s of S.spots) {
      const wrap = pageWrap(s.p);
      if (!wrap) continue;
      const box = el('div', 'spot');
      place(box, s);
      if (S.mode === 'sign' && S.sig) {
        box.classList.add('signed');
        const img = new Image();
        img.alt = 'החתימה'; img.src = S.sig.url;
        box.append(img);
      } else {
        box.append(el('span', '', 'חתימה כאן'));
      }
      if (S.mode === 'prepare') {
        const del = el('button', 'del', '×');
        del.type = 'button'; del.setAttribute('aria-label', 'הסרת מקום החתימה');
        del.addEventListener('pointerdown', e => e.stopPropagation());
        del.addEventListener('click', e => {
          e.stopPropagation();
          S.spots.splice(S.spots.indexOf(s), 1);
          drawSpots();
        });
        const grip = el('div', 'grip');
        box.append(del, grip);
        bindDrag(box, grip, s, wrap);
      } else {
        box.addEventListener('click', openPad);
      }
      wrap.querySelector('.layer').append(box);
    }
  }
  updateChrome();
}

function bindDrag(box, grip, s, wrap) {
  let start = null;
  const down = (e, resize) => {
    e.preventDefault(); e.stopPropagation();
    const r = wrap.getBoundingClientRect();
    start = { px: e.clientX, py: e.clientY, x: s.x, y: s.y, w: s.w, h: s.h, rw: r.width, rh: r.height, resize };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = e => {
    if (!start) return;
    const dx = (e.clientX - start.px) / start.rw, dy = (e.clientY - start.py) / start.rh;
    if (start.resize) {
      s.w = clamp(start.w + dx, 0.08, 1 - s.x);
      s.h = clamp(start.h + dy, 0.02, 1 - s.y);
    } else {
      s.x = clamp(start.x + dx, 0, 1 - s.w);
      s.y = clamp(start.y + dy, 0, 1 - s.h);
    }
    place(box, s);
  };
  const up = () => { start = null; };
  box.addEventListener('pointerdown', e => down(e, false));
  grip.addEventListener('pointerdown', e => down(e, true));
  for (const t of [box, grip]) {
    t.addEventListener('pointermove', move);
    t.addEventListener('pointerup', up);
    t.addEventListener('pointercancel', up);
  }
}

// A tap on an empty part of a page adds a signature spot there.
$('pages').addEventListener('click', e => {
  if (S.mode !== 'prepare' || e.target.closest('.spot')) return;
  const wrap = e.target.closest('.page');
  if (!wrap) return;
  const r = wrap.getBoundingClientRect();
  const w = 0.34, h = Math.min(0.2, w * (r.width / r.height) / 2.8);
  S.spots.push({
    p: +wrap.dataset.p,
    x: clamp((e.clientX - r.left) / r.width - w / 2, 0, 1 - w),
    y: clamp((e.clientY - r.top) / r.height - h / 2, 0, 1 - h),
    w, h,
  });
  drawSpots();
});

/* ---------- header hint and bottom bar for each step ---------- */

function barButton(text, onClick, primary, disabled) {
  const b = el('button', 'btn' + (primary ? ' primary' : ''), text);
  b.type = 'button'; b.disabled = !!disabled;
  b.addEventListener('click', onClick);
  return b;
}

function updateChrome() {
  const hint = $('hint'), bar = $('bar');
  $('work').className = S.mode;
  bar.textContent = '';
  let text = '';
  const n = S.spots.length;
  if (S.mode === 'prepare') {
    text = n ? 'אפשר לגרור את המסגרת, לשנות את גודלה או להקיש במקום נוסף.' : 'מקישים על המסמך במקום שבו צריך לחתום.';
    bar.append(
      barButton('שליחה לחתימה', prepareToSend, true, !n),
      barButton('לחתום בעצמי', () => { S.mode = 'sign'; S.sig = null; drawSpots(); openPad(); }, false, !n));
  } else if (S.mode === 'sign') {
    if (!S.sig) {
      text = n > 1 ? 'במסמך ' + n + ' מקומות לחתימה. חותמים פעם אחת והחתימה תופיע בכולם.' : 'המסמך מוכן. לוחצים על "חתימה" וחותמים באצבע.';
      bar.append(barButton('חתימה', openPad, true));
      if (!S.locked) bar.append(barButton('חזרה לסימון', () => { S.mode = 'prepare'; drawSpots(); }));
    } else {
      text = 'כך החתימה תיראה במסמך. אם זה בסדר, לוחצים על "סיום".';
      bar.append(barButton('סיום', finishSigning, true), barButton('לחתום מחדש', openPad));
    }
  } else if (S.mode === 'done') {
    text = 'המסמך החתום מוכן.';
    if (canShareOut()) bar.append(barButton('שליחת המסמך החתום', shareOut, true), barButton('הורדה', downloadOut));
    else bar.append(barButton('הורדת המסמך החתום', downloadOut, true));
  }
  hint.textContent = text; hint.hidden = !text;
  bar.hidden = !bar.childElementCount;
}

/* ---------- drawing the signature ---------- */

const pad = { el: $('padCanvas'), ctx: null, dpr: 1, ink: false, box: null, last: null, mid: null, active: null };

function openPad() {
  $('padSheet').hidden = false;
  resetPad();   // measuring the canvas forces layout, so the pad is ready before the first touch
}
function closePad() { $('padSheet').hidden = true; }

function resetPad() {
  const c = pad.el, r = c.getBoundingClientRect();
  pad.dpr = Math.min(window.devicePixelRatio || 1, 3);
  c.width = Math.round(r.width * pad.dpr); c.height = Math.round(r.height * pad.dpr);
  const ctx = pad.ctx = c.getContext('2d');
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--pen').trim() || '#10245e';
  ctx.lineWidth = 2.6 * pad.dpr;
  pad.ink = false; pad.active = null;
  pad.box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
}

function padPoint(e) {
  const r = pad.el.getBoundingClientRect();
  const p = { x: (e.clientX - r.left) * pad.dpr, y: (e.clientY - r.top) * pad.dpr };
  const b = pad.box;
  b.x0 = Math.min(b.x0, p.x); b.y0 = Math.min(b.y0, p.y); b.x1 = Math.max(b.x1, p.x); b.y1 = Math.max(b.y1, p.y);
  return p;
}

pad.el.addEventListener('pointerdown', e => {
  if (pad.active != null) return;
  e.preventDefault();
  pad.el.setPointerCapture(e.pointerId);
  pad.active = e.pointerId;
  const p = padPoint(e), ctx = pad.ctx;
  pad.last = pad.mid = p; pad.ink = true;
  ctx.beginPath(); ctx.arc(p.x, p.y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill();
});
pad.el.addEventListener('pointermove', e => {
  if (pad.active !== e.pointerId) return;
  const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
  const ctx = pad.ctx;
  for (const ev of (list.length ? list : [e])) {
    const p = padPoint(ev);
    const m = { x: (pad.last.x + p.x) / 2, y: (pad.last.y + p.y) / 2 };
    ctx.beginPath(); ctx.moveTo(pad.mid.x, pad.mid.y);
    ctx.quadraticCurveTo(pad.last.x, pad.last.y, m.x, m.y); ctx.stroke();
    pad.mid = m; pad.last = p;
  }
});
function padUp(e) {
  if (pad.active !== e.pointerId) return;
  const ctx = pad.ctx;
  ctx.beginPath(); ctx.moveTo(pad.mid.x, pad.mid.y); ctx.lineTo(pad.last.x, pad.last.y); ctx.stroke();
  pad.active = null;
}
pad.el.addEventListener('pointerup', padUp);
pad.el.addEventListener('pointercancel', padUp);

function padConfirm() {
  const c = pad.el, b = pad.box, m = Math.ceil(pad.ctx.lineWidth);
  const x0 = Math.max(0, Math.floor(b.x0 - m)), y0 = Math.max(0, Math.floor(b.y0 - m));
  const x1 = Math.min(c.width, Math.ceil(b.x1 + m)), y1 = Math.min(c.height, Math.ceil(b.y1 + m));
  const w = x1 - x0, h = y1 - y0;
  if (!pad.ink || (w < 24 * pad.dpr && h < 24 * pad.dpr)) { toast('צריך לחתום בתוך המסגרת לפני האישור.'); return; }
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  out.getContext('2d').drawImage(c, x0, y0, w, h, 0, 0, w, h);
  S.sig = { url: out.toDataURL('image/png'), w, h };
  closePad();
  drawSpots();
  scrollToSpot(S.spots[0]);
}

/* ---------- producing the PDF files ---------- */

async function makePrepared() {
  const lib = await PDFLib.PDFDocument.load(S.bytes);
  writeSpots(lib, S.spots);
  return await lib.save();
}

// Places the signature image in every spot. Spots are fractions of the page as displayed,
// so the page's crop box origin and rotation are undone here.
async function makeSigned() {
  const lib = await PDFLib.PDFDocument.load(S.bytes);
  const png = await lib.embedPng(S.sig.url);
  const pages = lib.getPages();
  for (const s of S.spots) {
    const page = pages[s.p];
    if (!page) continue;
    const box = page.getCropBox();
    let bx0 = box.x, by0 = box.y, W = box.width, H = box.height;
    if (W < 0) { bx0 += W; W = -W; }
    if (H < 0) { by0 += H; H = -H; }
    const R = ((Math.round(page.getRotation().angle / 90) * 90) % 360 + 360) % 360;
    const side = R === 90 || R === 270;
    const dW = side ? H : W, dH = side ? W : H;           // page size as displayed
    const bw = s.w * dW, bh = s.h * dH;                   // spot size, in points
    const k = Math.min(bw / S.sig.w, bh / S.sig.h);       // fit the signature inside the spot
    const iw = S.sig.w * k, ih = S.sig.h * k;
    const du = s.x * dW + (bw - iw) / 2;                  // image bottom-left corner, displayed
    const dv = s.y * dH + (bh - ih) / 2 + ih;             // coordinates from the top-left
    let x, y;
    if (R === 0) { x = bx0 + du; y = by0 + H - dv; }
    else if (R === 90) { x = bx0 + dv; y = by0 + du; }
    else if (R === 180) { x = bx0 + W - du; y = by0 + dv; }
    else { x = bx0 + W - dv; y = by0 + H - du; }
    page.drawImage(png, { x, y, width: iw, height: ih, rotate: PDFLib.degrees(R) });
  }
  writeSpots(lib, null);
  return await lib.save();
}

async function prepareToSend() {
  busy('מכין את המסמך…');
  try {
    S.out = { bytes: await makePrepared(), name: baseName(S.name) + ' - לחתימה.pdf', kind: 'prepared' };
    const local = location.protocol === 'file:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    $('linkText').textContent = pageLink();
    $('linkNote').hidden = !local;
    const share = canShareOut();
    $('sendShare').hidden = !share;
    $('sendDownload').classList.toggle('primary', !share);
    $('sendSheet').hidden = false;
  } catch (e) {
    console.error(e);
    toast('לא הצלחתי להכין את המסמך לשליחה.');
  } finally {
    busy('');
  }
}

async function finishSigning() {
  busy('מכין את המסמך החתום…');
  try {
    const bytes = await makeSigned();
    S.out = { bytes, name: baseName(S.name) + ' - חתום.pdf', kind: 'signed' };
    const doc = await pdfjsLib.getDocument(docParams(bytes)).promise;
    if (S.doc) S.doc.destroy();
    S.doc = doc; S.mode = 'done';
    await buildPages(doc);
    drawSpots();
    scrollToSpot(S.spots[0]);
  } catch (e) {
    console.error(e);
    toast('לא הצלחתי להוסיף את החתימה למסמך.');
  } finally {
    busy('');
  }
}

/* ---------- sending the file ---------- */

function pageLink() { return location.origin + location.pathname; }
function outFile() { return new File([S.out.bytes], S.out.name, { type: 'application/pdf' }); }
function canShareOut() {
  try { return !!(S.out && navigator.canShare && navigator.canShare({ files: [outFile()] })); }
  catch (e) { return false; }
}

async function shareOut() {
  const text = S.out.kind === 'prepared'
    ? 'נא לחתום על המסמך המצורף.\nפותחים את הקישור, בוחרים בו את הקובץ וחותמים:\n' + pageLink()
    : 'המסמך החתום מצורף.';
  try {
    await navigator.share({ files: [outFile()], text });
  } catch (e) {
    if (e && e.name !== 'AbortError') toast('השיתוף לא הצליח. אפשר להוריד את הקובץ ולשלוח אותו ידנית.');
  }
}

function downloadOut() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([S.out.bytes], { type: 'application/pdf' }));
  a.download = S.out.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast('הקובץ "' + S.out.name + '" ירד למכשיר.');
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(pageLink());
    toast('הקישור הועתק.');
  } catch (e) {
    const sel = getSelection(), range = document.createRange();
    range.selectNodeContents($('linkText'));
    sel.removeAllRanges(); sel.addRange(range);
    toast('הקישור מסומן. מעתיקים אותו ידנית.');
  }
}

/* ---------- wiring ---------- */

$('pick').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', e => openFile(e.target.files[0]));
$('restart').addEventListener('click', restart);
$('padOk').addEventListener('click', padConfirm);
$('padClear').addEventListener('click', resetPad);
$('padCancel').addEventListener('click', closePad);
$('sendShare').addEventListener('click', shareOut);
$('sendDownload').addEventListener('click', downloadOut);
$('sendCopy').addEventListener('click', copyLink);
$('sendClose').addEventListener('click', () => { $('sendSheet').hidden = true; });

document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  if (S.mode === 'home' && e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]);
});

// The PDF is parsed in a worker. A worker started from a blob: address inherits this page's
// security policy (one started from its own file does not), so it cannot send data out either.
if (typeof pdfjsLib !== 'undefined') {
  const boot = 'importScripts(' + JSON.stringify(PDFJS_DIR + 'pdf.worker.min.js') + ');';
  pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([boot], { type: 'text/javascript' }));
}
updateChrome();
