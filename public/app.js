'use strict';

/* Signing page. Everything about the PDF happens in this browser: showing it, marking where to
   sign, drawing the signature and placing it. A document sent for signing is encrypted here
   first; the server (/api/docs) only keeps the encrypted file until it is signed and collected.
   The key travels in the link's #fragment, which browsers never send to a server.

   The signature spots ride inside the PDF's own metadata (MARK_KEY), as fractions of the page
   as it is displayed (after rotation). */

// pdf.js 3.11.174 and pdf-lib 1.17.1 are kept in vendor/, so nothing loads from another site.
const PDFJS_DIR = new URL('/vendor/pdfjs/', location.origin).href;
const MARK_KEY = 'SignHereSpots';
const API = '/api/docs';
const SENT_KEY = 'sign.sent.v1';            // this browser's list of documents it sent for signing
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const LINK_RE = /^#d=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

// The site is in Hebrew at / and in English at /en/. Each text sits beside its translation.
const EN = document.documentElement.lang === 'en';
const t = (he, en) => (EN ? en : he);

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
  out: null,       // {bytes, name} the signed file, ready to save
  link: null,      // {id, key, token} when the document was opened from a signing link
  collect: null,   // the sent-list entry when the sender is looking at the signed copy
  saved: false,    // the sender already downloaded that copy in this view
};

/* ---------- small UI helpers ---------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
// Screen readers hear what changed through one always-present, visually hidden line.
function say(text) {
  const live = $('live');
  live.textContent = '';
  setTimeout(() => { live.textContent = text; }, 60);
}

const SHEETS = ['padSheet', 'sendSheet', 'passSheet'];

// While a dialog or the "working" screen is up, the rest of the page takes no keyboard or
// screen-reader focus.
function shield() {
  const working = !$('busy').hidden;
  const dialog = SHEETS.some(id => !$(id).hidden);
  for (const id of ['top', 'main', 'bar', 'siteFooter']) $(id).inert = working || dialog;
  for (const id of SHEETS) $(id).inert = working;
}

// Keyboard focus after the screen changes. While the page is working nothing can take focus,
// so the move waits until the work is over.
let focusNext = null, busyFrom = null;
function moveFocus(target) { focusNext = target; settleFocus(); }
function settleFocus() {
  if (!$('busy').hidden || !focusNext) return;
  const t = typeof focusNext === 'function' ? focusNext() : focusNext;
  focusNext = null;
  if (t && t.isConnected) focusOn(t);
}
// Focus without a jump of the page, unless the element is off screen: then it is brought into view.
function focusOn(node) {
  node.focus({ preventScroll: true });
  const r = node.getBoundingClientRect();
  if (r.top < 0 || r.bottom > innerHeight) node.scrollIntoView({ block: 'nearest' });
}
function firstAction() { return $('bar').querySelector('button:not(:disabled)') || $('hint'); }

function busy(text) {
  const b = $('busy');
  if (text && b.hidden) busyFrom = document.activeElement;
  b.textContent = text || ''; b.hidden = !text;
  shield();
  if (text) { say(text); return; }
  if (focusNext) settleFocus();
  else if (busyFrom && busyFrom.isConnected && !busyFrom.closest('[inert]')) focusOn(busyFrom);
  busyFrom = null;
}

// Dialogs: focus goes in when one opens and back to where it was when it closes.
let sheetFrom = null;
function openSheet(id, target) {
  sheetFrom = document.activeElement;
  $(id).hidden = false;
  shield();
  moveFocus(target || $(id).querySelector('.panel'));
}
function closeSheet(id, focusTo) {
  $(id).hidden = true;
  shield();
  moveFocus(focusTo || (() => (sheetFrom && sheetFrom.isConnected && !sheetFrom.disabled ? sheetFrom : firstAction())));
}

let toastTimer = 0;
function toast(text) {
  const box = $('toast');
  clearTimeout(toastTimer);
  box.textContent = '';
  box.append(el('span', '', text));
  box.hidden = false;
  say(text);
  // Chosen in the accessibility menu: a message stays on screen until it is closed.
  if (document.documentElement.classList.contains('a11y-keep')) {
    const shut = el('button', 'btn small', t('סגירת ההודעה', 'Close message'));
    shut.type = 'button';
    shut.addEventListener('click', hideToast);
    box.append(shut);
  } else toastTimer = setTimeout(hideToast, 6000);
}
function hideToast() {
  clearTimeout(toastTimer);
  const box = $('toast'), inside = box.contains(document.activeElement);
  box.hidden = true;
  if (!inside) return;
  const dialog = document.querySelector('.sheet:not([hidden]) .panel');
  moveFocus(dialog || (S.mode === 'home' ? $('homeTitle') : firstAction()));
}
function baseName(name) {
  return (name || t('מסמך', 'Document')).replace(/\.pdf$/i, '').replace(/ - (לחתימה|חתום|signed)$/, '');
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

function libsReady() {
  if (typeof pdfjsLib !== 'undefined' && typeof PDFLib !== 'undefined') return true;
  toast(t('הדף לא נטען במלואו. בודקים את החיבור לאינטרנט ומרעננים.', 'The page did not load fully. Check your internet connection and refresh.'));
  return false;
}

async function openFile(file) {
  if (!file || !libsReady()) return;
  busy(t('טוען את המסמך…', 'Loading the document…'));
  try {
    await showDocument(new Uint8Array(await file.arrayBuffer()), file.name, {});
  } catch (e) {
    console.error(e);
    toast(e && e.name === 'PasswordException'
      ? t('המסמך נעול בסיסמה. צריך להסיר את הסיסמה לפני החתימה.', 'This document is locked with a password. Remove the password before signing.')
      : t('לא הצלחתי לפתוח את הקובץ. צריך לבחור קובץ PDF תקין.', 'The file could not be opened. Choose a valid PDF file.'));
  } finally {
    busy('');
    $('file').value = '';
  }
}

// Puts a PDF on screen. from.link: it came from a signing link. from.collect: it is the signed
// copy the sender is collecting, so it is shown as finished.
async function showDocument(bytes, name, from) {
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
  Object.assign(S, { bytes, name, doc, spots, locked: spots.length > 0, sig: null, out: null,
    link: from.link || null, collect: from.collect || null, saved: false });
  if (S.collect) { S.mode = 'done'; S.out = { bytes, name }; }
  else S.mode = S.locked || S.link ? 'sign' : 'prepare';
  $('home').hidden = true; $('work').hidden = false; $('restart').hidden = false;
  await buildPages(doc);
  drawSpots();
  if (S.mode === 'sign' && S.spots.length) scrollToSpot(S.spots[0]); else window.scrollTo(0, 0);
  moveFocus($('hint'));
  if (converted) toast(t('המסמך מוגן מפני עריכה, ולכן הדפים הומרו לתמונות.', 'This document is protected against editing, so its pages were turned into images.'));
}

// Back to the start screen, optionally with a message (for a link that cannot be opened).
function restart(notice) {
  if (S.doc) S.doc.destroy();
  if (pageWatcher) pageWatcher.disconnect();
  Object.assign(S, { bytes: null, name: '', doc: null, spots: [], mode: 'home', locked: false, sig: null, out: null,
    link: null, collect: null, saved: false });
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  const box = $('notice');
  box.textContent = typeof notice === 'string' ? notice : '';
  box.hidden = !box.textContent;
  $('pages').textContent = '';
  $('work').hidden = true; $('home').hidden = false; $('restart').hidden = true;
  updateChrome();
  renderSent();
  window.scrollTo(0, 0);
  moveFocus(box.hidden ? $('homeTitle') : box);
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
    const canvas = el('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    const text = el('div', 'sr-only');
    text.append(el('h2', '', t('עמוד ', 'Page ') + i + t(' מתוך ', ' of ') + doc.numPages));
    wrap.append(canvas, text, el('div', 'layer'));
    wrap._page = page; wrap._vp = vp;
    host.append(wrap);
    pageWatcher.observe(wrap);
    readPageText(page, text);
  }
}

// A PDF lists the pieces of a line from left to right as they are drawn. In a Hebrew or Arabic
// line that is the reverse of reading order, so the pieces are turned around, and runs of
// left-to-right pieces (English words, numbers) are turned back.
function readingOrder(items) {
  const rtl = i => i.dir === 'rtl' && /[\u0590-\u08ff]/.test(i.str);
  if (!items.some(rtl)) return items.map(i => i.str).join('');
  const strong = i => !rtl(i) && /[0-9A-Za-z\u00c0-\u024f]/.test(i.str);
  const out = items.slice().reverse();
  for (let a = 0; a < out.length; a++) {
    if (!strong(out[a])) continue;
    let b = a;
    for (let k = a + 1; k < out.length && !rtl(out[k]); k++) if (strong(out[k])) b = k;
    if (b > a) out.splice(a, b - a + 1, ...out.slice(a, b + 1).reverse());
    a = b;
  }
  return out.map(i => i.str).join('');
}

// The pages are drawn as pictures. Their text is added next to them, invisibly, so a screen
// reader can read the document that is about to be signed.
async function readPageText(page, host) {
  let lines = [];
  try {
    const content = await page.getTextContent();
    let line = [];
    for (const item of content.items) {
      if (typeof item.str !== 'string') continue;
      if (item.str) line.push(item);
      if (item.hasEOL) { lines.push(line); line = []; }
    }
    lines.push(line);
    lines = lines.map(readingOrder).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  } catch (e) {
    lines = [];
  }
  if (!host.isConnected) return;
  if (!lines.length) { host.append(el('p', '', t('בעמוד הזה אין טקסט שאפשר להקריא. ייתכן שהוא סרוק או שהוא תמונה.', 'This page has no text that can be read aloud. It may be a scan or an image.'))); return; }
  for (const l of lines.slice(0, 400)) {
    const p = el('p', '', l);
    p.dir = 'auto';
    host.append(p);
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

// focusIndex: the spot that should hold keyboard focus afterwards. Without it, focus stays on
// the spot it was on before the redraw.
function drawSpots(focusIndex) {
  const active = document.activeElement && document.activeElement.closest && document.activeElement.closest('.spot');
  let keep = focusIndex != null ? focusIndex : (active ? +active.dataset.i : -1);
  document.querySelectorAll('.layer').forEach(l => { l.textContent = ''; });
  if (S.mode === 'prepare' || S.mode === 'sign') {
    const n = S.spots.length;
    S.spots.forEach((s, i) => {
      const wrap = pageWrap(s.p);
      if (!wrap) return;
      const box = el('div', 'spot');
      box.dataset.i = String(i);
      box.tabIndex = 0;
      place(box, s);
      const where = t('חתימה כאן: מקום ', 'Sign here: spot ') + (i + 1) + t(' מתוך ', ' of ') + n + t(', בעמוד ', ', on page ') + (s.p + 1) + '. ';
      if (S.mode === 'sign' && S.sig) {
        box.classList.add('signed');
        const img = new Image();
        img.alt = ''; img.src = S.sig.url;
        box.append(img);
      } else {
        box.append(el('span', '', t('חתימה כאן', 'Sign here')));
      }
      if (S.mode === 'prepare') {
        box.setAttribute('role', 'application');
        box.setAttribute('aria-label', where + t('מקשי החצים מזיזים אותו, Shift עם החצים משנה את גודלו, ומקש Delete מסיר אותו.', 'The arrow keys move it, Shift with the arrow keys resizes it, and Delete removes it.'));
        const remove = () => { S.spots.splice(S.spots.indexOf(s), 1); say(t('מקום החתימה הוסר.', 'Signature spot removed.')); drawSpots(i); };
        const del = el('button', 'del', '×');
        del.type = 'button'; del.setAttribute('aria-label', t('הסרת מקום חתימה ', 'Remove signature spot ') + (i + 1));
        del.addEventListener('pointerdown', e => e.stopPropagation());
        del.addEventListener('click', e => { e.stopPropagation(); remove(); });
        const grip = el('div', 'grip');
        grip.setAttribute('aria-hidden', 'true');
        box.append(del, grip);
        bindDrag(box, grip, s, wrap);
        box.addEventListener('keydown', e => {
          if (e.target !== box) return;
          const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
          if (step) {
            e.preventDefault();
            const dx = step[0] * 0.01, dy = step[1] * 0.01;
            if (e.shiftKey) { s.w = clamp(s.w + dx, 0.08, 1 - s.x); s.h = clamp(s.h + dy, 0.02, 1 - s.y); }
            else { s.x = clamp(s.x + dx, 0, 1 - s.w); s.y = clamp(s.y + dy, 0, 1 - s.h); }
            place(box, s);
            tellSpot(s, e.shiftKey);
          } else if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            remove();
          }
        });
      } else {
        box.setAttribute('role', 'button');
        box.setAttribute('aria-label', where + (S.sig ? t('החתימה שלך כבר מופיעה כאן. Enter פותח את חלון החתימה כדי לחתום מחדש.', 'Your signature is already here. Press Enter to open the signing window and sign again.') : t('Enter פותח את חלון החתימה.', 'Press Enter to open the signing window.')));
        box.addEventListener('click', openPad);
        box.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPad(); }
        });
      }
      wrap.querySelector('.layer').append(box);
    });
  }
  updateChrome();
  if (keep >= 0) {
    keep = Math.min(keep, S.spots.length - 1);
    moveFocus(() => document.querySelector('.spot[data-i="' + keep + '"]') || $('addSpot'));
  }
}

// After the keys stop, says where the spot is now.
let tellTimer = 0;
function tellSpot(s, resized) {
  clearTimeout(tellTimer);
  tellTimer = setTimeout(() => {
    const pc = v => Math.round(v * 100) + t(' אחוזים', ' percent');
    say(resized
      ? t('רוחב ', 'Width ') + pc(s.w) + t(' מהעמוד, גובה ', ' of the page, height ') + pc(s.h) + '.'
      : pc(s.x) + t(' מהקצה השמאלי של העמוד, ', ' from the left edge of the page, ') + pc(s.y) + t(' מראשו.', ' from the top.'));
  }, 500);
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

// Adds a spot centred on a point of a page and returns its number.
function addSpot(wrap, clientX, clientY) {
  const r = wrap.getBoundingClientRect();
  const w = 0.34, h = Math.min(0.2, w * (r.width / r.height) / 2.8);
  S.spots.push({
    p: +wrap.dataset.p,
    x: clamp((clientX - r.left) / r.width - w / 2, 0, 1 - w),
    y: clamp((clientY - r.top) / r.height - h / 2, 0, 1 - h),
    w, h,
  });
  return S.spots.length - 1;
}

// A tap on an empty part of a page adds a signature spot there.
$('pages').addEventListener('click', e => {
  if (S.mode !== 'prepare' || e.target.closest('.spot')) return;
  const wrap = e.target.closest('.page');
  if (!wrap) return;
  addSpot(wrap, e.clientX, e.clientY);
  drawSpots();
});

// The same without a pointer: the button puts a spot in the middle of the page that is on
// screen, and the arrow keys take it from there.
function addSpotFromButton() {
  if (S.mode !== 'prepare') return;
  const top = Math.max(0, $('top').getBoundingClientRect().bottom);
  const bottom = $('bar').hidden ? innerHeight : Math.min(innerHeight, $('bar').getBoundingClientRect().top);
  const middle = (top + bottom) / 2;
  let best = null, most = 0, near = null, gap = Infinity;
  for (const wrap of document.querySelectorAll('.page')) {
    const r = wrap.getBoundingClientRect();
    const seen = Math.min(r.bottom, bottom) - Math.max(r.top, top);
    if (seen > most) { most = seen; best = wrap; }
    const away = Math.max(r.top - middle, middle - r.bottom, 0);
    if (away < gap) { gap = away; near = wrap; }
  }
  // With no page on screen (a small screen whose header fills it), the nearest page gets the
  // spot, and the keyboard focus that follows brings it into view.
  let y = middle;
  if (best) {
    const r = best.getBoundingClientRect();
    y = (Math.max(r.top, top) + Math.min(r.bottom, bottom)) / 2;
  } else if (near) {
    best = near;
    const r = best.getBoundingClientRect();
    y = Math.min(Math.max(middle, r.top + r.height * .15), r.bottom - r.height * .15);
  } else return;
  const r = best.getBoundingClientRect();
  const i = addSpot(best, r.left + r.width / 2, y);
  say(t('נוסף מקום חתימה בעמוד ', 'Signature spot added on page ') + (+best.dataset.p + 1) + t('. מקשי החצים מזיזים אותו.', '. The arrow keys move it.'));
  drawSpots(i);
}

/* ---------- header hint and bottom bar for each step ---------- */

function barButton(text, onClick, primary, disabled) {
  const b = el('button', 'btn' + (primary ? ' primary' : ''), text);
  b.type = 'button'; b.disabled = !!disabled;
  b.addEventListener('click', onClick);
  return b;
}

let lastHint = '';

function clearOfBar() { document.documentElement.style.setProperty('--bar-h', $('bar').offsetHeight + 'px'); }
function updateChrome() {
  const hint = $('hint'), bar = $('bar');
  // the bar is rebuilt below; if the keyboard was on one of its buttons, it stays in the bar
  const held = bar.contains(document.activeElement) ? document.activeElement.textContent : null;
  $('work').className = S.mode;
  bar.textContent = '';
  let text = '';
  const n = S.spots.length;
  if (S.mode === 'prepare') {
    text = n ? t('אפשר לגרור את המסגרת, לשנות את גודלה או להקיש במקום נוסף.', 'Drag the box, resize it, or tap another place to add one more.') : t('מקישים על המסמך במקום שבו צריך לחתום, או לוחצים על "הוספת מקום חתימה".', 'Tap the document where it needs to be signed, or press “Add signature spot”.');
    bar.append(
      barButton(t('יצירת קישור לחתימה', 'Create signing link'), createLink, true, !n),
      barButton(t('לחתום בעצמי', 'Sign it myself'), () => { S.mode = 'sign'; S.sig = null; drawSpots(); openPad(); }, false, !n));
  } else if (S.mode === 'sign') {
    if (!S.sig) {
      text = n > 1 ? t('במסמך ', 'This document has ') + n + t(' מקומות לחתימה. חותמים פעם אחת והחתימה תופיע בכולם.', ' places to sign. You sign once, and your signature appears in all of them.') : t('המסמך מוכן. לוחצים על "חתימה" וחותמים באצבע, בעכבר או בהקלדת השם.', 'The document is ready. Press “Sign”, then sign with your finger, your mouse or by typing your name.');
      bar.append(barButton(t('חתימה', 'Sign'), openPad, true));
      if (!S.locked) bar.append(barButton(t('חזרה לסימון', 'Back to marking'), () => { S.mode = 'prepare'; drawSpots(); }));
    } else {
      text = t('כך החתימה תיראה במסמך. אם זה בסדר, לוחצים על "סיום".', 'This is how your signature will look. If it looks right, press “Finish”.');
      bar.append(barButton(t('סיום', 'Finish'), finishSigning, true), barButton(t('לחתום מחדש', 'Sign again'), openPad));
    }
  } else if (S.mode === 'done') {
    if (S.collect) {
      if (S.collect.done) {
        text = t('העותק שבשרת נמחק. המסמך החתום נמצא רק אצלך.', 'The copy on the server was deleted. The signed document is now only with you.');
        bar.append(barButton(t('הורדה שוב', 'Download again'), downloadOut, true));
      } else if (S.saved) {
        text = t('הקובץ ירד למכשיר? אחרי המחיקה אי אפשר יהיה להוריד אותו שוב מהקישור.', 'Did the file reach your device? Once deleted, it cannot be downloaded from the link again.');
        bar.append(barButton(t('כן, למחוק מהשרת', 'Yes, delete it'), removeCollected, true), barButton(t('הורדה שוב', 'Download again'), downloadOut));
      } else {
        text = t('המסמך נחתם. מורידים אותו למכשיר, ואז מוחקים את העותק שבשרת.', 'The document is signed. Download it to your device, then delete the copy on the server.');
        bar.append(barButton(t('הורדת המסמך החתום', 'Download signed document'), collectOut, true));
      }
    } else {
      text = S.link ? t('המסמך נחתם ונשלח בחזרה לשולח. אפשר גם לשמור עותק.', 'The document is signed and was sent back to the sender. You can also keep a copy.') : t('המסמך החתום מוכן.', 'The signed document is ready.');
      if (canShareOut()) bar.append(barButton(S.link ? t('שיתוף עותק', 'Share a copy') : t('שליחת המסמך החתום', 'Send signed document'), shareOut, true), barButton(t('הורדה', 'Download'), downloadOut));
      else bar.append(barButton(S.link ? t('שמירת עותק', 'Save a copy') : t('הורדת המסמך החתום', 'Download signed document'), downloadOut, true));
    }
  }
  hint.textContent = text; hint.hidden = !text;
  $('addSpot').hidden = S.mode !== 'prepare';
  // The other language is another page. A signer takes the link along; anywhere else with a
  // document open, going there would lose the work, so the button is put away.
  const signing = S.mode === 'sign' && !!S.link;
  $('lang').hidden = S.mode !== 'home' && !signing;
  $('lang').href = (EN ? '/' : '/en/') + (signing ? location.hash : '');
  // With a document open, the information pages open in a new tab so the work here is not lost.
  $('siteFooter').classList.toggle('above-bar', S.mode !== 'home');
  for (const a of $('siteFooter').querySelectorAll('a')) {
    if (S.mode === 'home') { a.removeAttribute('target'); a.removeAttribute('rel'); a.removeAttribute('aria-label'); }
    else { a.target = '_blank'; a.rel = 'noopener'; a.setAttribute('aria-label', a.textContent + t(' (נפתח בלשונית חדשה)', ' (opens in a new tab)')); }
  }
  bar.hidden = !bar.childElementCount;
  clearOfBar();
  if (held != null) {
    const same = [...bar.querySelectorAll('button:not(:disabled)')].find(b => b.textContent === held);
    moveFocus(same || firstAction());
  }
  if (text && text !== lastHint && focusNext !== hint && document.activeElement !== hint) say(text);
  lastHint = text;
}

/* ---------- drawing the signature ---------- */

const pad = { el: $('padCanvas'), ctx: null, dpr: 1, ink: false, box: null, last: null, mid: null, active: null, typing: false };

function openPad() {
  openSheet('padSheet');
  padMode(pad.typing);
}
function closePad() { closeSheet('padSheet'); }

// Two ways to sign: drawing, or typing the name for anyone who cannot draw.
function padMode(typing) {
  pad.typing = typing;
  $('padDraw').hidden = typing; $('padType').hidden = !typing;
  $('padModeDraw').setAttribute('aria-pressed', String(!typing));
  $('padModeType').setAttribute('aria-pressed', String(typing));
  if (typing) showTyped(); else resetPad();   // measuring the canvas forces layout, so it is ready before the first touch
}

const SIGN_FONT = '"Snell Roundhand", "Segoe Script", "Lucida Handwriting", "Brush Script MT", "Apple Chancery", cursive';

// The typed name as a picture, in the same form as a drawn signature.
function typedSignature(name) {
  const px = 96, font = 'italic 400 ' + px + 'px ' + SIGN_FONT;
  const c = document.createElement('canvas');
  let ctx = c.getContext('2d');
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(name).width + px * 0.8), h = Math.ceil(px * 1.8);
  c.width = w; c.height = h;
  ctx = c.getContext('2d');
  ctx.font = font; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--pen').trim() || '#10245e';
  ctx.fillText(name, w / 2, h / 2);
  return { url: c.toDataURL('image/png'), w, h };
}

function showTyped() {
  const name = $('padName').value.trim(), img = $('padTypedImg');
  img.hidden = !name;
  if (name) img.src = typedSignature(name).url;
}

function padClear() {
  if (!pad.typing) { resetPad(); say(t('החתימה נוקתה.', 'Signature cleared.')); return; }
  $('padName').value = '';
  showTyped();
  $('padName').focus();
}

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
  if (pad.typing) {
    const name = $('padName').value.trim();
    if (!name) { toast(t('צריך לכתוב את השם לפני האישור.', 'Type your name before confirming.')); $('padName').focus(); return; }
    S.sig = typedSignature(name);
    padDone();
    return;
  }
  const c = pad.el, b = pad.box, m = Math.ceil(pad.ctx.lineWidth);
  const x0 = Math.max(0, Math.floor(b.x0 - m)), y0 = Math.max(0, Math.floor(b.y0 - m));
  const x1 = Math.min(c.width, Math.ceil(b.x1 + m)), y1 = Math.min(c.height, Math.ceil(b.y1 + m));
  const w = x1 - x0, h = y1 - y0;
  if (!pad.ink || (w < 24 * pad.dpr && h < 24 * pad.dpr)) { toast(t('צריך לחתום בתוך המסגרת לפני האישור.', 'Sign inside the box before confirming.')); return; }
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  out.getContext('2d').drawImage(c, x0, y0, w, h, 0, 0, w, h);
  S.sig = { url: out.toDataURL('image/png'), w, h };
  padDone();
}

function padDone() {
  $('padSheet').hidden = true;
  shield();
  drawSpots();
  scrollToSpot(S.spots[0]);
  moveFocus(firstAction);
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

let sendLink = '', sendEntry = null;
const MIN_PASSWORD = 8;

// Encrypts the marked document, stores it on the server and shows the link to send.
function createLink() { return makeLink(''); }

// With a password, a new link is made and the one without is cancelled.
async function makeLink(password) {
  const before = password ? sendEntry : null;
  busy(t('מצפין ומעלה את המסמך…', 'Encrypting and uploading the document…'));
  try {
    const pdf = await makePrepared();
    if (pdf.length > MAX_PDF_BYTES) { toast(t('המסמך גדול מדי לשליחה בקישור (עד 10MB).', 'The document is too large to send as a link (10 MB at most).')); return; }
    const key = crypto.getRandomValues(new Uint8Array(32));
    const owner = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const fileKey = password ? await passwordKey(key, password) : key;
    const access = { 'X-Signer-Token': await signerToken(fileKey), 'X-Owner-Token': owner };
    if (password) access['X-Link-Token'] = await signerToken(key);
    const res = await api('POST', '', null, await seal(fileKey, pdf, baseName(S.name) + '.pdf'), access);
    if (res.status === 429) { toast(t('נשלחו יותר מדי מסמכים בזמן קצר. מנסים שוב בעוד דקה.', 'Too many documents were sent in a short time. Try again in a minute.')); return; }
    if (!res.ok) throw new Error('upload refused: ' + res.status);
    const entry = { id: (await res.json()).id, key: b64u(key), owner, name: baseName(S.name), at: Date.now() };
    // The password itself is not kept. What it was turned into is, to open the signed copy later.
    if (password) entry.fileKey = b64u(fileKey);
    const kept = saveSent([entry].concat(loadSent()));
    sendLink = linkFor(entry); sendEntry = entry;
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    $('linkText').value = sendLink;
    $('linkNote').hidden = !local;
    $('keepNote').hidden = kept;
    $('sendShare').hidden = !navigator.share;
    $('sendCopy').classList.toggle('primary', !navigator.share);
    $('anyone').hidden = !!password; $('passOpen').hidden = !!password; $('passOpen').setAttribute('aria-expanded', 'false');
    $('passBox').hidden = true; $('passNew').value = ''; $('oldNote').hidden = true;
    $('passDone').hidden = !password; $('passShown').textContent = password;
    if (!before) { openSheet('sendSheet'); return; }
    moveFocus($('passDone'));
    busy(t('מבטל את הקישור הקודם…', 'Cancelling the earlier link…'));
    if (await removeFromServer(before)) { dropSent(before.id); say(t('הקישור מוגן עכשיו בסיסמה.', 'The link now has a password.')); }
    else { $('oldNote').hidden = false; say($('oldNote').textContent); }
  } catch (e) {
    console.error(e);
    toast(t('לא הצלחתי ליצור קישור. בודקים את החיבור לאינטרנט ומנסים שוב.', 'The link could not be created. Check your internet connection and try again.'));
  } finally {
    busy('');
  }
}

// Places the signature. For a document from a link, the signed copy also goes back to the server,
// which then removes the unsigned one.
async function finishSigning() {
  busy(S.link ? t('מוסיף את החתימה ושולח בחזרה…', 'Adding your signature and sending it back…') : t('מכין את המסמך החתום…', 'Preparing the signed document…'));
  try {
    const bytes = await makeSigned();
    const name = baseName(S.name) + t(' - חתום.pdf', ' - signed.pdf');
    if (S.link) {
      const res = await api('POST', S.link.id + '/signed', S.link.token, await seal(S.link.key, bytes, name), S.link.extra);
      if (res.status === 410) { restart(t('המסמך הזה כבר נחתם.', 'This document has already been signed.')); return; }
      if (!res.ok) { toast(t('המסמך החתום לא נשלח. בודקים את החיבור ולוחצים שוב על "סיום".', 'The signed document was not sent. Check your connection and press “Finish” again.')); return; }
    }
    S.out = { bytes, name };
    const doc = await pdfjsLib.getDocument(docParams(bytes)).promise;
    if (S.doc) S.doc.destroy();
    S.doc = doc; S.mode = 'done';
    await buildPages(doc);
    drawSpots();
    scrollToSpot(S.spots[0]);
    moveFocus($('hint'));
  } catch (e) {
    console.error(e);
    toast(S.link ? t('לא הצלחתי לשלוח את המסמך החתום. בודקים את החיבור ומנסים שוב.', 'The signed document could not be sent. Check your connection and try again.') : t('לא הצלחתי להוסיף את החתימה למסמך.', 'The signature could not be added to the document.'));
  } finally {
    busy('');
  }
}

/* ---------- saving and sharing ---------- */

function linkFor(entry) { return location.origin + location.pathname + '#d=' + entry.id + '.' + entry.key; }
function outFile() { return new File([S.out.bytes], S.out.name, { type: 'application/pdf' }); }
function canShareOut() {
  try { return !!(S.out && navigator.canShare && navigator.canShare({ files: [outFile()] })); }
  catch (e) { return false; }
}

async function shareOut() {
  try {
    await navigator.share({ files: [outFile()], text: t('המסמך החתום מצורף.', 'The signed document is attached.') });
  } catch (e) {
    if (e && e.name !== 'AbortError') toast(t('השיתוף לא הצליח. אפשר להוריד את הקובץ ולשלוח אותו ידנית.', 'Sharing did not work. You can download the file and send it yourself.'));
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
  toast(t('הקובץ "', 'The file “') + S.out.name + t('" ירד למכשיר.', '” was downloaded.'));
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t('הקישור הועתק.', 'Link copied.'));
  } catch (e) {
    toast(t('ההעתקה לא הצליחה. מסמנים את הקישור ומעתיקים אותו ידנית.', 'Copying did not work. Select the link and copy it yourself.'));
  }
}

async function shareLink() {
  try {
    const text = sendEntry && sendEntry.fileKey
      ? t('נא לחתום על המסמך בקישור הזה. את הסיסמה אשלח בנפרד.', 'Please sign the document at this link. I will send you the password separately.')
      : t('נא לחתום על המסמך בקישור הזה:', 'Please sign the document at this link:');
    await navigator.share({ text, url: sendLink });
  } catch (e) {
    if (e && e.name !== 'AbortError') copyText(sendLink);
  }
}

/* ---------- encryption (all of it happens here, in the browser) ---------- */

function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(text) {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// What the signer shows the server to get the file. It is a one-way hash of the link key, so the
// server can check it but cannot turn it back into the key.
async function signerToken(key) {
  const label = new TextEncoder().encode('sign link: signer access v1');
  const data = new Uint8Array(label.length + key.length);
  data.set(label); data.set(key, label.length);
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

// The key of a document with a password. It needs both parts: the password goes through a
// deliberately slow function, so guessing is expensive, and is then mixed with the link's key.
async function passwordKey(key, password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(cleanPassword(password)), 'PBKDF2', false, ['deriveBits']);
  const slow = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: key, iterations: 600000 }, base, 256));
  const label = enc.encode('sign link: password v1');
  const data = new Uint8Array(label.length + slow.length);
  data.set(label); data.set(slow, label.length);
  const mac = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', mac, data));
}
// The same password typed on two devices is the same password (spaces around it, letter forms).
function cleanPassword(text) { return text.normalize('NFC').trim(); }

function aesKey(key) { return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']); }

// Sealed file: 1 version byte, 12 random bytes, then AES-GCM of [4-byte name length, name, PDF].
async function seal(key, pdf, name) {
  const nameBytes = new TextEncoder().encode(name.slice(0, 120));
  const plain = new Uint8Array(4 + nameBytes.length + pdf.length);
  new DataView(plain.buffer).setUint32(0, nameBytes.length);
  plain.set(nameBytes, 4); plain.set(pdf, 4 + nameBytes.length);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(key), plain));
  const out = new Uint8Array(13 + cipher.length);
  out[0] = 1; out.set(iv, 1); out.set(cipher, 13);
  return out;
}

async function unseal(key, data) {
  if (data.length < 13 + 16 + 4 || data[0] !== 1) throw new Error('not a sealed document');
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.subarray(1, 13) }, await aesKey(key), data.subarray(13)));
  const n = new DataView(plain.buffer).getUint32(0);
  if (n > plain.length - 4) throw new Error('damaged document');
  const name = new TextDecoder().decode(plain.subarray(4, 4 + n)).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  return { name: name || t('מסמך.pdf', 'Document.pdf'), bytes: plain.slice(4 + n) };
}

/* ---------- talking to the server ---------- */

function api(method, path, token, body, extra) {
  const headers = Object.assign({}, extra);
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/octet-stream';
  return fetch(API + (path ? '/' + path : ''), { method, headers, body, cache: 'no-store' });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- the sender's list of documents (kept only in this browser) ---------- */

function loadSent() {
  try {
    const list = JSON.parse(localStorage.getItem(SENT_KEY) || '[]');
    return Array.isArray(list)
      ? list.filter(e => e && typeof e.id === 'string' && typeof e.key === 'string' && typeof e.owner === 'string')
      : [];
  } catch (e) {
    return [];
  }
}
function saveSent(list) {
  try { localStorage.setItem(SENT_KEY, JSON.stringify(list.slice(0, 30))); return true; }
  catch (e) { return false; }
}
function updateSent(id, change) {
  const list = loadSent(), entry = list.find(e => e.id === id);
  if (entry) { Object.assign(entry, change); saveSent(list); }
}
function dropSent(id) { saveSent(loadSent().filter(e => e.id !== id)); }

const SENT_LABEL = {
  pending: t('ממתין לחתימה', 'Waiting for signature'), signed: t('נחתם', 'Signed'), done: t('הורד ונמחק מהשרת', 'Downloaded and deleted'), gone: t('לא זמין עוד', 'No longer available'), error: t('אין חיבור לשרת', 'Cannot reach the server'),
  checking: t('בודק…', 'Checking…'),
};
const SETTLE_MS = 3 * 60 * 1000;   // how long a "not found" answer must repeat before it is believed

// The server's storage takes up to a minute or so to show a change everywhere, so right after a
// document is created or signed it can wrongly answer "not found". Removing the entry at that
// moment would throw away the only key to the signed copy, so "not found" is believed only once
// it has been repeated for SETTLE_MS.
async function sentState(entry) {
  if (entry.done) return 'done';
  try {
    const res = await api('GET', entry.id + '/status', entry.owner);
    if (!res.ok) return 'error';
    const state = (await res.json()).state;
    const now = Date.now();
    if (state !== 'gone') {
      if (entry.goneAt) updateSent(entry.id, { goneAt: 0 });
      return state;
    }
    if (now - entry.at < SETTLE_MS) return 'pending';
    if (!entry.goneAt) { entry.goneAt = now; updateSent(entry.id, { goneAt: now }); }
    return now - entry.goneAt < SETTLE_MS ? 'checking' : 'gone';
  } catch (e) {
    return 'error';
  }
}

function rowButton(text, onClick, primary, name) {
  const b = el('button', 'btn small' + (primary ? ' primary' : ''), text);
  b.type = 'button';
  b.setAttribute('aria-label', text + ': ' + name);
  b.addEventListener('click', onClick);
  return b;
}

let sentTimer = 0;

function renderSent() {
  const list = loadSent(), ul = $('sentList');
  $('sent').hidden = !list.length;
  clearTimeout(sentTimer);
  // while a document is waiting, look again every minute as long as this screen is open
  if (list.some(e => !e.done)) {
    sentTimer = setTimeout(() => { if (S.mode === 'home' && !document.hidden) renderSent(); }, 60000);
  }
  const ids = new Set(list.map(e => e.id));
  for (const li of [...ul.children]) {
    if (ids.has(li.dataset.id)) continue;
    if (li.contains(document.activeElement)) moveFocus(() => ul.querySelector('button') || $('pick'));
    li.remove();
  }
  list.forEach((entry, i) => {
    let li = [...ul.children].find(n => n.dataset.id === entry.id);
    if (!li) {
      li = el('li');
      li.dataset.id = entry.id;
      const info = el('div', 'info');
      info.append(el('strong', '', entry.name || t('מסמך', 'Document')), el('span', 'when', new Date(entry.at).toLocaleDateString(t('he-IL', 'en-GB')) + (entry.fileKey ? t(' · מוגן בסיסמה', ' · Password') : '')));
      li.append(info, el('span', 'state', SENT_LABEL.checking), el('div', 'row-actions'));
    }
    if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
    sentState(entry).then(st => showSentState(li, entry, st));
  });
}

function showSentState(li, entry, st) {
  if (li.dataset.state === st || !li.isConnected) return;
  const held = li.contains(document.activeElement);
  const state = li.querySelector('.state'), actions = li.querySelector('.row-actions'), name = entry.name || t('מסמך', 'Document');
  if (li.dataset.state && st === 'signed') say(t('המסמך ', 'The document ') + name + t(' נחתם.', ' has been signed.'));
  li.dataset.state = st;
  state.textContent = SENT_LABEL[st] || st;
  state.dataset.state = st;
  actions.textContent = '';
  if (st === 'signed') actions.append(rowButton(t('פתיחה והורדה', 'Open and download'), () => collect(entry), true, name));
  if (st === 'pending') actions.append(rowButton(t('העתקת הקישור', 'Copy link'), () => copyText(linkFor(entry)), false, name), rowButton(t('ביטול', 'Cancel'), () => cancelSent(entry), false, name));
  if (st === 'done' || st === 'gone') actions.append(rowButton(t('הסרה מהרשימה', 'Remove from list'), () => { dropSent(entry.id); renderSent(); }, false, name));
  if (held) moveFocus(actions.querySelector('button') || $('sentRefresh'));
}

// The sender takes a document back: it is removed from the server and its link stops working.
// Deletes a document from the server; true only when it is known to be gone. Right after a document
// is created the storage can wrongly answer "not found" (see sentState), so for a new one that
// answer is retried and never taken as proof: the entry holds the only code that can delete it.
let removeWaits = [0, 2000, 3000, 5000, 10000, 10000, 15000];
// A signed copy may also be new, whenever its link was made: there the answer counts once it repeats.
async function removeFromServer(entry, signedCopy) {
  const fresh = Date.now() - entry.at < SETTLE_MS;
  try {
    for (const wait of removeWaits) {
      if (wait) await sleep(wait);
      const res = await api('DELETE', entry.id, entry.owner);
      if (res.ok) return true;
      if (res.status !== 404) return false;
      if (!fresh && !signedCopy) return true;
    }
    return !!signedCopy;
  } catch (e) { console.error(e); }
  return false;
}

async function cancelSent(entry) {
  busy(t('מוחק את המסמך מהשרת…', 'Deleting the document from the server…'));
  try {
    if (await removeFromServer(entry)) { dropSent(entry.id); toast(t('המסמך נמחק מהשרת והקישור בוטל.', 'The document was deleted from the server and the link no longer works.')); }
    else toast(t('לא הצלחתי למחוק את המסמך. בודקים את החיבור ומנסים שוב.', 'The document could not be deleted. Check your connection and try again.'));
  } finally {
    busy('');
    renderSent();
  }
}

// The sender opens the signed copy. It stays on the server until the sender saves it.
async function collect(entry) {
  if (!libsReady()) return;
  busy(t('מוריד את המסמך החתום…', 'Downloading the signed document…'));
  try {
    const res = await api('GET', entry.id + '/signed', entry.owner);
    if (!res.ok) { toast(t('המסמך החתום לא נמצא בשרת.', 'The signed document was not found on the server.')); renderSent(); return; }
    const file = await unseal(unb64u(entry.fileKey || entry.key), new Uint8Array(await res.arrayBuffer()));
    await showDocument(file.bytes, file.name, { collect: entry });
  } catch (e) {
    console.error(e);
    toast(t('לא הצלחתי לפתוח את המסמך החתום.', 'The signed document could not be opened.'));
  } finally {
    busy('');
  }
}

// Saves the signed copy on this device. The copy on the server is removed only after the sender
// confirms the file arrived, because the page cannot tell whether a download succeeded.
function collectOut() {
  downloadOut();
  S.saved = true;
  updateChrome();
}

async function removeCollected() {
  const entry = S.collect;
  if (!entry || entry.done) return;
  busy(t('מוחק את העותק מהשרת…', 'Deleting the copy from the server…'));
  try {
    if (!await removeFromServer(entry, true)) throw new Error('not deleted');
    entry.done = true;
    updateSent(entry.id, { done: true });
  } catch (e) {
    toast(t('לא הצלחתי למחוק כרגע. אפשר לנסות שוב, והעותק יימחק מעצמו בתוך שבוע.', 'It could not be deleted right now. You can try again, and the copy will be deleted by itself within a week.'));
  } finally {
    busy('');
    updateChrome();
  }
}

/* ---------- opening a signing link ---------- */

// A new document is not visible to every server at once (on the live site the first read right
// after creating one missed, and the next, 5 seconds later, found it), so a miss is retried for
// about 45 seconds before the link is called dead.
let linkWaits = [0, 2000, 3000, 5000, 10000, 10000, 15000];

async function openLink(id, keyText) {
  $('passSheet').hidden = true; shield();
  if (!libsReady()) return;
  busy(t('פותח את המסמך…', 'Opening the document…'));
  try {
    const key = unb64u(keyText), token = await signerToken(key);
    let res;
    for (let i = 0; i < linkWaits.length; i++) {
      if (i) {
        busy(i < 4 ? t('מחפש את המסמך…', 'Looking for the document…') : t('המסמך עדיין לא נמצא. ייתכן שהקישור כבר לא בתוקף. בודק עוד רגע…', 'The document has not been found yet. The link may no longer be valid. Checking a little longer…'));
        await sleep(linkWaits[i]);
      }
      res = await api('GET', id, token);
      if (res.status !== 404) break;
    }
    if (res.status === 410) {
      const mine = loadSent().find(e => e.id === id && !e.done);
      if (mine) await collect(mine); else restart(t('המסמך הזה כבר נחתם.', 'This document has already been signed.'));
      return;
    }
    if (res.status === 403) { askPassword(id, key, token); return; }
    if (!res.ok) { restart(t('הקישור כבר לא בתוקף. ייתכן שהמסמך נחתם, בוטל, או שעבר יותר משבוע. אם הקישור נוצר ממש עכשיו, מנסים שוב בעוד דקה.', 'This link is no longer valid. The document may have been signed or cancelled, or more than a week has passed. If the link was created just now, try again in a minute.')); return; }
    const file = await unseal(key, new Uint8Array(await res.arrayBuffer()));
    await showDocument(file.bytes, file.name, { link: { id, key, token } });
  } catch (e) {
    console.error(e);
    restart(t('לא הצלחתי לפתוח את המסמך מהקישור. בודקים שהקישור הועתק במלואו ומנסים שוב.', 'The document could not be opened from this link. Check that the whole link was copied and try again.'));
  } finally {
    busy('');
  }
}

// A document with a password: the server hands over the encrypted file only for the right one.
let locked = null;

function askPassword(id, key, linkToken) {
  locked = { id, key, linkToken };
  $('passIn').value = ''; showPassword(false); passwordError('');
  $('passLang').href = (EN ? '/' : '/en/') + location.hash;
  openSheet('passSheet', $('passIn'));
}
function showPassword(on) {
  $('passIn').type = on ? 'text' : 'password';
  $('passShow').setAttribute('aria-pressed', String(on));
}
function passwordError(text) {
  $('passError').textContent = text; $('passError').hidden = !text;
  $('passIn').setAttribute('aria-invalid', String(!!text));
}

async function tryPassword() {
  const doc = locked;
  if (!doc) return;
  if (!cleanPassword($('passIn').value)) { passwordError(t('צריך לכתוב את הסיסמה.', 'Type the password.')); $('passIn').focus(); return; }
  let problem = '';
  passwordError('');
  busy(t('בודק את הסיסמה…', 'Checking the password…'));
  try {
    const fileKey = await passwordKey(doc.key, $('passIn').value), token = await signerToken(fileKey);
    const extra = { 'X-Link-Token': doc.linkToken };
    let res;
    for (const wait of [0, 2000, 4000]) {      // a new document can be missed for a moment (see linkWaits)
      if (wait) await sleep(wait);
      res = await api('GET', doc.id, token, null, extra);
      if (res.status !== 404) break;
    }
    if (res.ok) {
      const file = await unseal(fileKey, new Uint8Array(await res.arrayBuffer()));
      closePassword();
      await showDocument(file.bytes, file.name, { link: { id: doc.id, key: fileKey, token, extra } });
    } else if (res.status === 410) {
      closePassword();
      restart(t('המסמך הזה כבר נחתם.', 'This document has already been signed.'));
    } else if (res.status === 403) problem = t('הסיסמה לא נכונה. בודקים אותה ומנסים שוב.', 'That password is not right. Check it and try again.');
    else if (res.status === 429) problem = t('היו יותר מדי ניסיונות. מנסים שוב בעוד דקה.', 'Too many attempts. Try again in a minute.');
    else problem = t('המסמך לא נמצא. ייתכן שהוא בוטל. אפשר לנסות שוב בעוד דקה.', 'The document was not found. It may have been cancelled. You can try again in a minute.');
  } catch (e) {
    console.error(e);
    problem = t('לא הצלחתי לפתוח את המסמך. בודקים את החיבור ומנסים שוב.', 'The document could not be opened. Check your connection and try again.');
    if (!locked) restart(problem);
  } finally {
    busy('');
    if (problem && locked) { passwordError(problem); $('passIn').select(); $('passIn').focus(); }
  }
}
function closePassword() { locked = null; $('passIn').value = ''; $('passSheet').hidden = true; shield(); }

// The sender adds a password to the link that was just made.
function setPassword() {
  const text = cleanPassword($('passNew').value);
  if (text.length < MIN_PASSWORD) { toast(t('הסיסמה צריכה להיות באורך 8 תווים לפחות.', 'The password needs at least 8 characters.')); $('passNew').focus(); return; }
  makeLink(text);
}

function route() {
  const m = LINK_RE.exec(location.hash);
  if (m) openLink(m[1], m[2]);
  else if (location.hash.startsWith('#d=')) restart(t('הקישור לא שלם. מעתיקים אותו שוב במלואו ומנסים שוב.', 'The link is incomplete. Copy the whole link and try again.'));
  else renderSent();
}

/* ---------- wiring ---------- */

function closeSend() { sendEntry = null; $('passShown').textContent = ''; $('sendSheet').hidden = true; shield(); restart(); }

$('pick').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', e => openFile(e.target.files[0]));
$('restart').addEventListener('click', restart);
$('padOk').addEventListener('click', padConfirm);
$('padClear').addEventListener('click', padClear);
$('padModeDraw').addEventListener('click', () => padMode(false));
$('padModeType').addEventListener('click', () => { padMode(true); $('padName').focus(); });
$('padName').addEventListener('input', showTyped);
$('padName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); padConfirm(); } });
$('addSpot').addEventListener('click', addSpotFromButton);
// The skip link moves focus itself, so the address (which may hold a signing link) is left alone.
document.querySelector('.skip').addEventListener('click', e => { e.preventDefault(); $('main').focus(); });
$('padCancel').addEventListener('click', closePad);
$('sendShare').addEventListener('click', shareLink);
$('sendCopy').addEventListener('click', () => copyText(sendLink));
$('sendClose').addEventListener('click', closeSend);
$('passOpen').addEventListener('click', () => {
  const open = $('passBox').hidden;
  $('passBox').hidden = !open; $('passOpen').setAttribute('aria-expanded', String(open));
  if (open) focusOn($('passNew'));
});
$('passSet').addEventListener('click', setPassword);
$('passNew').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); setPassword(); } });
$('passGo').addEventListener('click', tryPassword);
$('passIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); tryPassword(); } });
$('passShow').addEventListener('click', () => showPassword($('passIn').type === 'password'));
$('passCancel').addEventListener('click', () => { closePassword(); restart(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !$('busy').hidden) return;
  if (!$('toast').hidden && $('toast').querySelector('button')) { hideToast(); return; }
  if (!$('padSheet').hidden) closePad();
  else if (!$('sendSheet').hidden) closeSend();
  else if (!$('passSheet').hidden) { closePassword(); restart(); }
});
$('sentRefresh').addEventListener('click', renderSent);
// The footer keeps clear of the action bar, whatever the bar's height.
if (window.ResizeObserver) new ResizeObserver(clearOfBar).observe($('bar'));
window.addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.mode === 'home') renderSent(); });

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
route();
