'use strict';

/* Signing page. Everything about the PDF happens in this browser: showing it, marking where to
   sign, drawing the signature and placing it. A document sent for signing is encrypted here
   first; the server (/api/docs) only keeps the encrypted file until it is signed and collected.
   The key travels in the link's #fragment, which browsers never send to a server.

   The signature spots and the fields to fill in ride inside the PDF's own metadata (MARK_KEY), as
   fractions of the page as it is displayed (after rotation). What the signer filled in is drawn on
   the page and also kept there as text (FILL_KEY), so it can be read aloud. */

// pdf.js 3.11.174 and pdf-lib 1.17.1 are kept in vendor/, so nothing loads from another site.
// The site's address, and the first one it had. Both use the same server, so a link works at either.
const MAIN = 'https://easysignlink.com', AT_OLD = location.hostname === 'sign.oz96155.workers.dev';
const PDFJS_DIR = new URL('/vendor/pdfjs/', location.origin).href;
const MARK_KEY = 'SignHereSpots', FILL_KEY = 'SignHereFilled';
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
  spots: [],       // [{p, x, y, w, h, k, l, o}] page index + fractions of the displayed page, what goes
                   // there (see KINDS), its label and whether it may stay empty. The signer's side adds
                   // v, the value, and img, the value as a picture. n: whose it is, with several signers.
  who: [],         // the names of the signers when there are several; empty for one signer
  cur: 0,          // whose spots the sender is adding now
  part: null,      // on the signer's side, which of several signers this is
  filled: [],      // [{p, k, l, v}] what was filled in a finished document, for screen readers
  ready: false,    // true once the signer has filled in the fields
  mode: 'home',    // home | scan | prepare | sign | done | view
  locked: false,   // true when the spots came with the file (the signer cannot move them)
  sig: null,       // {url, w, h} the drawn signature as a PNG data URL
  out: null,       // {bytes, name} the signed file, ready to save
  link: null,      // {id, key, token, opened} when the document was opened from a signing link
  collect: null,   // the sent-list entry when the sender is looking at the signed copy
  seal: '',        // for a signed document: 'ok' when it carries the site's seal, 'bad' when the seal was wrong
  note: '',        // a message from the sender to the signer, inside the encrypted file
  days: 7,         // how long the link will work, as the sender chose
  saved: false,    // the finished file was already downloaded or shared in this view
  me: false,       // whoever opened the document signs it, here, and nothing is sent
  kept: [],        // the names of several signers, put aside while one person is chosen
  pass: '',        // a password the sender chose before the link is made
  told: false,     // the sender was already told how to add another signature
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

const SHEETS = ['padSheet', 'sendSheet', 'passSheet', 'addSheet', 'fillSheet', 'whoSheet', 'cornerSheet', 'moreSheet', 'noSheet', 'codeSheet', 'leaveSheet'];

// While a dialog or the "working" screen is up, the rest of the page takes no keyboard or
// screen-reader focus.
function shield() {
  const working = !$('busy').hidden;
  const dialog = SHEETS.some(id => !$(id).hidden);
  for (const id of ['top', 'main', 'dock', 'siteFooter']) $(id).inert = working || dialog;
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
  staleToast();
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
  const top = SHEETS.some(id => !$(id).hidden) ? 0 : $('top').getBoundingClientRect().bottom;
  box.style.setProperty('--from', Math.max(14, Math.min(top + 10, innerHeight / 2)) + 'px');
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
// What it said belongs to the screen before. Someone who chose to close messages by hand still does.
function staleToast() { if (!$('toast').hidden && !$('toast').querySelector('button')) hideToast(); }
function hideToast() {
  clearTimeout(toastTimer);
  const box = $('toast'), inside = box.contains(document.activeElement);
  box.hidden = true;
  if (!inside) return;
  const dialog = document.querySelector('.sheet:not([hidden]) .panel');
  moveFocus(dialog || (S.mode === 'home' ? placeTitle() : firstAction()));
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

// What can be put on a page. w: starting width, min: smallest width (fractions of the page width).
// one: the signer writes it once and it appears in every field of the kind.
const KINDS = {
  sign: { name: t('חתימה', 'Signature'), box: t('חתימה כאן', 'Sign here'), w: 0.34, min: 0.08 },
  date: { name: t('תאריך', 'Date'), w: 0.19, min: 0.08, one: true },
  name: { name: t('שם מלא', 'Full name'), w: 0.28, min: 0.08, one: true },
  id: { name: t('מספר זהות', 'ID number'), w: 0.19, min: 0.08, one: true },
  text: { name: t('טקסט', 'Text'), w: 0.34, min: 0.08 },
  check: { name: t('סימון V', 'Tick box'), w: 0.042, min: 0.025 },
};
const FIELD_H = 0.042;                      // a field's starting height, as a fraction of the page width
const kindOf = s => KINDS[s.k] || KINDS.sign;
const isSign = s => s.k === 'sign';
const labelOf = s => s.l || kindOf(s).name;
const mine = s => S.part === null || s.n === S.part;      // one of several signers deals only with their own
const signSpots = () => S.spots.filter(s => isSign(s) && mine(s));
const fieldSpots = () => S.spots.filter(s => !isSign(s) && mine(s));
const MAX_SIGNERS = 6;
const unsigned = () => S.who.filter((_, n) => !S.spots.some(s => isSign(s) && s.n === n));   // signers with no place to sign yet

function cleanSpots(list, pageCount) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list.slice(0, 200)) {
    if (!s || typeof s !== 'object') continue;
    const p = s.p, x = +s.x, y = +s.y, w = +s.w, h = +s.h;
    if (!Number.isInteger(p) || p < 0 || p >= pageCount) continue;
    if (![x, y, w, h].every(Number.isFinite)) continue;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 1.001 || y + h > 1.001) continue;
    // Links made before there were fields carry no kind: those are signatures.
    const k = typeof s.k === 'string' && Object.hasOwn(KINDS, s.k) ? s.k : 'sign';
    const l = (k === 'text' || k === 'check') && typeof s.l === 'string' ? s.l.slice(0, 80) : '';
    out.push({ p, x, y, w, h, k, l, o: s.o === 1, n: Number.isInteger(s.n) && s.n > 0 && s.n < MAX_SIGNERS ? s.n : 0 });
  }
  return out;
}

function readNote(lib, key) {
  try {
    const info = infoDict(lib, false);
    const v = info && info.lookup(PDFLib.PDFName.of(key));
    return v && typeof v.decodeText === 'function' ? JSON.parse(v.decodeText()) : null;
  } catch (e) {
    return null;
  }
}
function readSpots(lib) {
  const data = readNote(lib, MARK_KEY);
  return cleanSpots(data && data.spots, lib.getPageCount());
}
function readWho(lib) {
  const data = readNote(lib, MARK_KEY), who = data && Array.isArray(data.who) ? data.who : [];
  return who.length > 1 && who.length <= MAX_SIGNERS ? who.map(name => String(name).slice(0, 40)) : [];
}
const MAX_NOTE = 500, MAX_REASON = 500;
const cleanText = (text, most) => (typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim().slice(0, most) : '');
function readMessage(lib) {
  const data = readNote(lib, MARK_KEY);
  return cleanText(data && data.note, MAX_NOTE);
}
function readFilled(lib) {
  const data = readNote(lib, FILL_KEY);
  if (!data || !Array.isArray(data.fields)) return [];
  return data.fields.slice(0, 400).filter(f => f && Number.isInteger(f.p) && typeof f.v === 'string' && typeof f.k === 'string')
    .map(f => ({ p: f.p, k: f.k, l: typeof f.l === 'string' ? f.l.slice(0, 80) : '', v: f.v.slice(0, 500) }));
}

function writeSpots(lib, spots) {
  const info = infoDict(lib, true);
  const key = PDFLib.PDFName.of(MARK_KEY);
  if (spots && spots.length) {
    const data = { v: 1, g: EN ? 'en' : 'he', ...(S.who.length && { who: S.who }), ...(S.note && { note: S.note }), spots: spots.map(s => ({ p: s.p, x: round4(s.x), y: round4(s.y), w: round4(s.w), h: round4(s.h), k: s.k, ...(s.l && { l: s.l }), ...(s.o && { o: 1 }), ...(S.who.length && s.n && { n: s.n }) })) };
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
      : t('לא הצלחתי לפתוח את הקובץ. צריך לבחור קובץ PDF תקין, או תמונה.', 'The file could not be opened. Choose a valid PDF file, or a photo.'));
  } finally {
    busy('');
    $('file').value = '';
  }
}

// Puts a PDF on screen. from.link: it came from a signing link. from.collect: it is the signed
// copy the sender is collecting, so it is shown as finished.
async function showDocument(bytes, name, from) {
  let spots = [], filled = [], who = [], note = '', converted = false;
  try {
    const lib = await PDFLib.PDFDocument.load(bytes, { updateMetadata: false });
    spots = readSpots(lib);
    if (from.watch || (from.link && from.link.part != null)) who = readWho(lib);
    if (from.watch || from.link) note = readMessage(lib);
    if (from.collect) filled = readFilled(lib);
  } catch (e) {
    bytes = await rasterize(bytes);
    converted = true;
  }
  const doc = await pdfjsLib.getDocument(docParams(bytes)).promise;
  if (S.doc) S.doc.destroy();
  Object.assign(S, { bytes, name, doc, spots, filled, who, cur: 0, part: who.length && from.link ? from.link.part : null, ready: false, locked: spots.length > 0, sig: null, out: null,
    link: from.link || null, collect: from.collect || null, watch: from.watch || null, seal: from.seal || '', note, days: USUAL_DAYS, saved: false, me: false, kept: [], pass: '', told: false });
  if (S.collect) { S.mode = 'done'; S.out = { bytes, name }; }
  else if (S.watch) S.mode = 'view';
  else S.mode = S.locked || S.link ? 'sign' : 'prepare';
  if (!from.photos) dropPhotos();
  $('home').hidden = $('my').hidden = $('scan').hidden = true; $('work').hidden = false; $('restart').hidden = false;
  document.title = TITLE;
  holdBack();
  await buildPages(doc);
  drawSpots();
  // From a link the first step is to read, so the document starts at its top.
  if (S.mode === 'sign' && S.spots.length && !S.link) scrollToSpot(signSpots()[0] || S.spots.find(mine) || S.spots[0]); else window.scrollTo(0, 0);
  moveFocus($('hint'));
  if (converted) toast(t('המסמך מוגן מפני עריכה, ולכן הדפים הומרו לתמונות.', 'This document is protected against editing, so its pages were turned into images.'));
}

/* Without a document open the page is one of two places: the home page, which explains and starts a document,
   and "My documents" (#my), where the sent ones are looked after. */
let here = 'home';
const TITLE = document.title;
const placeTitle = () => (here === 'my' ? $('sentTitle') : $('homeTitle'));
function showPlace(to) {
  here = to;
  $('home').hidden = to !== 'home'; $('my').hidden = to !== 'my';
  for (const [id, at] of [['goHome', 'home'], ['goMy', 'my']]) { if (at === to) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current'); }
  document.title = to === 'my' ? t('המסמכים שלי - חתימה על מסמך', 'My documents - Sign a document') : TITLE;
}
// The two places are offered only without a document open, and a first visit has only one.
function showPlaces() { $('places').hidden = S.mode !== 'home' || (here === 'home' && !loadSent().length); $('footMy').hidden = S.mode !== 'home'; }
/* An open document gets a step of its own in the browser's history, so Back returns here instead of leaving the
   site with the work. open: the step of an open document. spare: one that was left, and is used again. */
function holdBack(again) {
  if (S.link) return;      // a signing link has its own address, and route() takes care of it
  const now = history.state || {};
  if (again || !(now.open || now.spare)) history.pushState({ open: 1 }, '', location.href);
  else if (!now.open) history.replaceState({ open: 1 }, '', location.href);
}
window.addEventListener('popstate', () => {
  if (S.mode === 'home' || S.link || location.hash.startsWith('#d=') || (history.state && history.state.open)) return;
  const sheet = SHEETS.some(id => !$(id).hidden);
  if (sheet || !$('busy').hidden) {      // Back closes a window, the way Escape does
    holdBack(true);
    if (sheet) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    return;
  }
  if (losing()) holdBack(true);
  leave();
});
function goTo(to) {
  const hash = to === 'my' ? '#my' : '';
  if (location.hash !== hash) history.pushState(null, '', location.pathname + location.search + hash);
  showPlace(to);
  updateChrome(); renderSent();
  window.scrollTo(0, 0);
  moveFocus(placeTitle());
}

// Back to where there is no document open, optionally with a message (for a link that cannot be opened).
// A document that came from "My documents" goes back there.
function restart(notice) {
  const to = typeof notice !== 'string' && (S.collect || S.watch || ownLink()) ? 'my' : 'home';
  if (S.doc) S.doc.destroy();
  if (pageWatcher) pageWatcher.disconnect();
  Object.assign(S, { bytes: null, name: '', doc: null, spots: [], filled: [], who: [], cur: 0, part: null, ready: false, mode: 'home', locked: false, sig: null, out: null,
    link: null, collect: null, watch: null, seal: '', note: '', days: USUAL_DAYS, saved: false, me: false, kept: [], pass: '', told: false });
  history.replaceState(history.state && (history.state.open || history.state.spare) ? { spare: 1 } : null, '', location.pathname + location.search + (to === 'my' ? '#my' : ''));
  const box = $('notice');
  box.textContent = typeof notice === 'string' ? notice : '';
  box.hidden = !box.textContent;
  $('pages').textContent = '';
  dropPhotos();
  $('work').hidden = $('scan').hidden = true; $('restart').hidden = true;
  showPlace(to);
  updateChrome();
  renderSent();
  window.scrollTo(0, 0);
  moveFocus(box.hidden ? placeTitle() : box);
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
    readPageText(page, text).then(() => tellFilled(i - 1, text));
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
  if (!lines.length) { host.append(el('p', 'no-text', t('בעמוד הזה אין טקסט שאפשר להקריא. ייתכן שהוא סרוק או שהוא תמונה.', 'This page has no text that can be read aloud. It may be a scan or an image.'))); return; }
  for (const l of lines.slice(0, 400)) {
    const p = el('p', '', l);
    p.dir = 'auto';
    host.append(p);
  }
}

// What was filled in is drawn as pictures, so in a finished document it is added here as text.
function tellFilled(p, host) {
  if (S.mode !== 'done' || !host.isConnected) return;
  // The certificate is a picture too, but all of its text follows.
  const none = host.querySelector('.no-text');
  if (none && S.filled.some(f => f.p === p && f.k === 'cert')) none.remove();
  for (const f of S.filled.filter(f => f.p === p)) {
    const line = el('p', '', labelOf(f) + ': ' + (f.k === 'check' ? t('סומן', 'ticked') : f.v));
    line.dir = 'auto';
    host.append(line);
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
  if (S.mode === 'prepare' || S.mode === 'sign' || S.mode === 'view') {
    const own = S.spots.filter(mine), n = own.length;
    S.spots.forEach((s, i) => {
      const wrap = pageWrap(s.p);
      if (!wrap) return;
      const box = el('div', 'spot');
      if (S.mode === 'view') {
        // The sender looks at a document that waits: the places are shown, and nothing can be moved or filled in.
        const of = labelOf(s) + (S.who.length ? ' · ' + (S.who[s.n] || '') : '');
        box.classList.toggle('field-spot', !isSign(s)); box.classList.toggle('tiny', s.k === 'check');
        if (S.who.length) box.classList.add('by' + s.n);
        place(box, s);
        box.setAttribute('role', 'img'); box.setAttribute('aria-label', of + t(', בעמוד ', ', on page ') + (s.p + 1));
        const text = el('span', '', s.k === 'check' ? 'V' : of); text.dir = 'auto';
        box.append(text);
        wrap.querySelector('.layer').append(box);
        return;
      }
      if (!mine(s)) {
        // Another signer's place: shown, so the document makes sense, but there is nothing to do there.
        const of = labelOf(s) + ' · ' + (S.who[s.n] || '');
        box.classList.add('other'); box.classList.toggle('field-spot', !isSign(s));
        place(box, s);
        box.setAttribute('role', 'img'); box.setAttribute('aria-label', t('מקום של מישהו אחר: ', 'Someone else’s place: ') + of + t(', בעמוד ', ', on page ') + (s.p + 1));
        const text = el('span', '', of); text.dir = 'auto';
        if (s.k !== 'check') box.append(text);
        wrap.querySelector('.layer').append(box);
        return;
      }
      box.dataset.i = String(i);
      if (S.mode === 'prepare' && S.who.length) box.classList.add('by' + s.n);
      box.tabIndex = 0;
      place(box, s);
      const field = !isSign(s);
      box.classList.toggle('field-spot', field);
      if (s.k === 'check') box.classList.add('tiny');
      const where = (S.mode === 'prepare' && S.who.length ? S.who[s.n] + '. ' : '') + (field ? labelOf(s) + (s.l ? ' (' + kindOf(s).name + ')' : '') + t(': מקום ', ': spot ') : t('חתימה כאן: מקום ', 'Sign here: spot ')) + (own.indexOf(s) + 1) + t(' מתוך ', ' of ') + n + t(', בעמוד ', ', on page ') + (s.p + 1) + '. ';
      const shown = S.mode === 'sign' && (field ? S.ready && s.img : S.sig);
      if (shown) {
        box.classList.add('signed');
        const img = new Image();
        img.alt = ''; img.src = shown.url;
        box.append(img);
      } else {
        const text = el('span', '', s.k === 'check' ? 'V' : s.l || kindOf(s).box || kindOf(s).name);
        text.dir = 'auto';
        box.append(text);
      }
      if (S.mode === 'prepare') {
        box.setAttribute('role', 'application');
        box.setAttribute('aria-label', where + t('מקשי החצים מזיזים אותו, Shift עם החצים משנה את גודלו, ומקש Delete מסיר אותו.', 'The arrow keys move it, Shift with the arrow keys resizes it, and Delete removes it.') + (canName(s) ? t(' Enter משנה את התווית.', ' Enter changes its label.') : ''));
        const remove = () => { S.spots.splice(S.spots.indexOf(s), 1); say(field ? t('השדה הוסר.', 'Field removed.') : t('מקום החתימה הוסר.', 'Signature spot removed.')); drawSpots(i); };
        const del = el('button', 'del', '×');
        del.type = 'button'; del.setAttribute('aria-label', (field ? t('הסרת שדה ', 'Remove field ') + labelOf(s) + ' ' : t('הסרת מקום חתימה ', 'Remove signature spot ')) + (i + 1));
        del.addEventListener('pointerdown', e => e.stopPropagation());
        del.addEventListener('click', e => { e.stopPropagation(); remove(); });
        const grip = el('div', 'grip');
        grip.setAttribute('aria-hidden', 'true');
        box.append(del, grip);
        if (S.who.length) {
          // The name on the box, which also hands the place over to the next signer.
          const next = (s.n + 1) % S.who.length, tag = el('button', 'tag');
          const name = el('span', '', S.who[s.n]); name.dir = 'auto';
          tag.append(name);
          tag.type = 'button'; tag.setAttribute('aria-label', labelOf(s) + ' ' + (i + 1) + t(': שייך ל: ', ': belongs to ') + S.who[s.n] + t('. לחיצה מעבירה ל: ', '. Press to give it to ') + S.who[next]);
          tag.addEventListener('pointerdown', e => e.stopPropagation());
          tag.addEventListener('click', e => {
            e.stopPropagation();
            s.n = next;
            drawSpots();
            moveFocus(() => document.querySelector('.spot[data-i="' + i + '"] .tag'));
            say(t('המקום עבר ל: ', 'Now belongs to ') + S.who[next]);
          });
          box.append(tag);
        }
        bindDrag(box, grip, s, wrap);
        if (canName(s)) box.addEventListener('click', () => { if (!box._moved) nameField(s); });
        box.addEventListener('keydown', e => {
          if (e.target !== box) return;
          const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
          if (step) {
            e.preventDefault();
            const dx = step[0] * 0.01, dy = step[1] * 0.01;
            if (e.shiftKey) { s.w = clamp(s.w + dx, kindOf(s).min, 1 - s.x); s.h = clamp(s.h + dy, MIN_H, 1 - s.y); }
            else { s.x = clamp(s.x + dx, 0, 1 - s.w); s.y = clamp(s.y + dy, 0, 1 - s.h); }
            place(box, s);
            if (s.loose) { s.loose = false; updateChrome(); }
            tellSpot(s, e.shiftKey);
          } else if (e.key === 'Enter' && canName(s)) {
            e.preventDefault();
            nameField(s);
          } else if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault();
            remove();
          }
        });
      } else {
        box.setAttribute('role', 'button');
        const open = field ? () => openFill(s) : S.ready || !fieldSpots().length ? openPad : () => openFill();
        if (field) box.setAttribute('aria-label', where + (S.ready ? (s.k === 'check' ? (s.v ? t('סומן. ', 'Ticked. ') : t('לא סומן. ', 'Not ticked. ')) : s.v ? t('כתוב כאן: ', 'It says: ') + showValue(s) + '. ' : t('ריק. ', 'Empty. ')) : '') + t('Enter פותח את הפרטים למילוי.', 'Press Enter to open the details to fill in.'));
        else box.setAttribute('aria-label', where + (S.sig ? t('החתימה שלך כבר מופיעה כאן. Enter פותח את חלון החתימה כדי לחתום מחדש.', 'Your signature is already here. Press Enter to open the signing window and sign again.') : t('Enter פותח את חלון החתימה.', 'Press Enter to open the signing window.')));
        box.addEventListener('click', open);
        box.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
        });
      }
      wrap.querySelector('.layer').append(box);
    });
  }
  updateChrome();
  if (keep >= 0) {
    keep = Math.min(keep, S.spots.length - 1);
    moveFocus(() => document.querySelector('.spot[data-i="' + keep + '"]') || $('tools').querySelector('button'));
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

const MIN_H = 0.015;
function bindDrag(box, grip, s, wrap) {
  let start = null;
  const down = (e, resize) => {
    e.preventDefault(); e.stopPropagation();
    box._moved = resize;
    const r = wrap.getBoundingClientRect();
    start = { px: e.clientX, py: e.clientY, x: s.x, y: s.y, w: s.w, h: s.h, rw: r.width, rh: r.height, resize };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = e => {
    if (!start) return;
    if (Math.hypot(e.clientX - start.px, e.clientY - start.py) > 4) { box._moved = true; if (s.loose) start.settled = true; s.loose = false; }
    const dx = (e.clientX - start.px) / start.rw, dy = (e.clientY - start.py) / start.rh;
    if (start.resize) {
      s.w = clamp(start.w + dx, kindOf(s).min, 1 - s.x);
      s.h = clamp(start.h + dy, MIN_H, 1 - s.y);
    } else {
      s.x = clamp(start.x + dx, 0, 1 - s.w);
      s.y = clamp(start.y + dy, 0, 1 - s.h);
    }
    place(box, s);
  };
  const up = () => { const settled = start && start.settled; start = null; if (settled) updateChrome(); };
  box.addEventListener('pointerdown', e => down(e, false));
  grip.addEventListener('pointerdown', e => down(e, true));
  for (const t of [box, grip]) {
    t.addEventListener('pointermove', move);
    t.addEventListener('pointerup', up);
    t.addEventListener('pointercancel', up);
  }
}

// Adds a spot centred on a point of a page and returns its number.
function addSpot(wrap, clientX, clientY, more) {
  const r = wrap.getBoundingClientRect();
  const k = (more && more.k) || 'sign', w = KINDS[k].w;
  const h = Math.min(0.2, (k === 'sign' ? w / 2.8 : FIELD_H) * (r.width / r.height));
  S.spots.push({
    p: +wrap.dataset.p,
    x: clamp((clientX - r.left) / r.width - w / 2, 0, 1 - w),
    y: clamp((clientY - r.top) / r.height - h / 2, 0, 1 - h),
    w, h, k, l: '', o: false, n: S.who.length ? S.cur : 0, ...more,
  });
  return S.spots.length - 1;
}

// A tap on a page puts the signature there: a new spot when there is none yet, or one that was added
// from a button and not placed. Once there is a placed one, a tap adds nothing: people tap a page for other reasons too.
$('pages').addEventListener('click', e => {
  if (S.mode !== 'prepare' || e.target.closest('.spot')) return;
  const wrap = e.target.closest('.page');
  if (!wrap) return;
  staleToast();
  const own = S.spots.filter(s => isSign(s) && (!S.who.length || s.n === S.cur)), loose = own.filter(s => s.loose).pop();
  if (loose) {
    const r = wrap.getBoundingClientRect();
    loose.p = +wrap.dataset.p; loose.loose = false;
    loose.x = clamp((e.clientX - r.left) / r.width - loose.w / 2, 0, 1 - loose.w);
    loose.y = clamp((e.clientY - r.top) / r.height - loose.h / 2, 0, 1 - loose.h);
    say(t('מקום החתימה הועבר לכאן.', 'The signature spot moved here.'));
  } else if (!own.length) addSpot(wrap, e.clientX, e.clientY);
  else {
    if (!S.told) toast(t('כדי להוסיף עוד חתימה בוחרים "חתימה" בסרגל שלמטה.', 'To add another signature, choose “Signature” in the bar below.'));
    S.told = true;
    return;
  }
  drawSpots();
});

// A spot from the button starts in the middle of the screen, so the next one would cover it: it goes
// to the nearest free place below or above, far enough for the round handles of both when there is room.
function clearOfOthers(i) {
  const s = S.spots[i], from = s.y, others = S.spots.filter(o => o !== s && o.p === s.p);
  const free = (y, gap) => y >= 0 && y + s.h <= 1 && !others.some(o => s.x < o.x + o.w && o.x < s.x + s.w && y < o.y + o.h + gap && o.y < y + s.h + gap);
  for (const gap of [Math.max(0.02, 46 / pageWrap(s.p).clientHeight), 0.01]) {
    for (let far = 0; far < 1; far += 0.01) {
      for (const y of [from + far, from - far]) if (free(y, gap)) { s.y = y; return; }
    }
  }
}

// The same without a pointer: the button puts a spot in the middle of the page that is on
// screen, and the arrow keys take it from there.
function addSpotFromButton(more) {
  const i = S.mode === 'prepare' ? spotInView(more) : -1;
  if (i >= 0) showNew(i);
}
function spotInView(more) {
  const top = Math.max(0, $('top').getBoundingClientRect().bottom);
  const bottom = $('dock').hidden ? innerHeight : Math.min(innerHeight, $('dock').getBoundingClientRect().top);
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
  } else return -1;
  const r = best.getBoundingClientRect();
  const i = addSpot(best, r.left + r.width / 2, y, more);
  if (isSign(S.spots[i])) S.spots[i].loose = true;      // not in its place yet
  clearOfOthers(i);
  return i;
}
function showNew(i) {
  const s = S.spots[i];
  say((isSign(s) ? t('נוסף מקום חתימה בעמוד ', 'Signature spot added on page ') : t('נוסף שדה ', 'Added field ') + labelOf(s) + t(' בעמוד ', ' on page ')) + (s.p + 1) + (S.who.length ? t(', עבור ', ', for ') + S.who[s.n] : '') + t('. מקשי החצים מזיזים אותו.', '. The arrow keys move it.'));
  drawSpots(i);
}

/* ---------- choosing what to add ---------- */

const canName = s => s.k === 'text' || s.k === 'check';
let naming = null;      // the field being named: a spot already on the page, or {k} for a new one
let toolUsed = null;    // the button of the field bar that focus goes back to

// at: where on a page it was dropped. Without it, the field goes to the middle of the screen.
function chooseKind(tool, at) {
  const k = tool.dataset.k;
  toolUsed = tool;
  if (canName({ k })) nameField({ k, l: '', o: k === 'check', at }); else putNew({ k }, at);
}
function putNew(more, at) {
  if (!at) { addSpotFromButton(more); return; }
  const wrap = pageWrap(at.p), r = wrap.getBoundingClientRect();
  showNew(addSpot(wrap, r.left + at.x * r.width, r.top + at.y * r.height, more));
}

// The field bar: a tap adds the field, and it can also be dragged from the bar to its place.
function bindTool(tool) {
  let from = null, ghost = null, dragged = false;
  const stop = () => { if (ghost) ghost.remove(); from = ghost = null; };
  tool.addEventListener('pointerdown', e => {
    dragged = false;
    if (e.button !== 0 || !e.isPrimary) return;
    from = { x: e.clientX, y: e.clientY };
    tool.setPointerCapture(e.pointerId);   // from the start: a quick move leaves the button at once
  });
  tool.addEventListener('pointermove', e => {
    if (!from) return;
    if (!ghost) {
      if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < 8) return;
      dragged = true;
      const kind = KINDS[tool.dataset.k], w = kind.w * document.querySelector('.page').clientWidth;
      ghost = el('div', 'spot ghost', tool.dataset.k === 'check' ? 'V' : kind.box || kind.name);
      ghost.setAttribute('aria-hidden', 'true');
      ghost.style.width = w + 'px';
      ghost.style.height = (tool.dataset.k === 'sign' ? w / 2.8 : FIELD_H * document.querySelector('.page').clientWidth) + 'px';
      document.body.append(ghost);
    }
    ghost.style.left = e.clientX + 'px'; ghost.style.top = e.clientY + 'px';
  });
  tool.addEventListener('pointerup', e => {
    const wrap = ghost && document.elementFromPoint(e.clientX, e.clientY)?.closest('.page');
    stop();
    if (!wrap) return;
    const r = wrap.getBoundingClientRect();
    chooseKind(tool, { p: +wrap.dataset.p, x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
  });
  tool.addEventListener('pointercancel', stop);
  // The click that ends a drag adds nothing. One from the keyboard always counts.
  tool.addEventListener('click', e => { if (!dragged || e.detail === 0) chooseKind(tool); });
}

// A text or a tick box needs words: the signer fills in a form, away from the page around it.
function nameField(s) {
  naming = s;
  $('addTitle').textContent = kindOf(s).name;
  $('fieldLabelText').textContent = s.k === 'check' ? t('ליד מה מסמנים V? לדוגמה: קראתי את התנאים', 'What is being ticked? For example: I have read the terms') : t('מה צריך לכתוב כאן? לדוגמה: כתובת', 'What should be written here? For example: Address');
  $('fieldLabel').value = s.l; $('fieldMust').checked = !s.o;
  $('fieldMustText').textContent = s.k === 'check' ? t('חובה לסמן', 'Must be ticked') : t('חובה למלא', 'Must be filled in');
  labelError('');
  openSheet('addSheet', $('fieldLabel'));
}
function labelError(text) {
  $('fieldError').textContent = text; $('fieldError').hidden = !text;
  $('fieldLabel').setAttribute('aria-invalid', String(!!text));
}
function saveField() {
  const l = $('fieldLabel').value.trim().replace(/\s+/g, ' ');
  if (!l) { labelError(t('צריך לכתוב כאן משהו, כדי שמי שממלא יידע מה לעשות.', 'Write something here, so the person filling it in knows what to do.')); $('fieldLabel').focus(); return; }
  const s = naming, at = S.spots.indexOf(s), o = !$('fieldMust').checked;
  naming = null;
  $('addSheet').hidden = true; shield();
  if (at < 0) { putNew({ k: s.k, l, o }, s.at); return; }
  s.l = l; s.o = o;
  drawSpots(at);
}
function closeAdd() {
  const at = S.spots.indexOf(naming);
  naming = null;
  closeSheet('addSheet', () => document.querySelector('.spot[data-i="' + at + '"]') || toolUsed);
}

/* ---------- several signers ---------- */

// The row above the field bar: whose places are being marked now.
function drawWho() {
  const row = $('who');
  row.hidden = S.mode !== 'prepare' || !S.who.length;
  $('tools').className = S.who.length ? 'by' + S.cur : '';      // the tools take the colour of the signer they add for
  if (row.hidden) return;
  const held = row.contains(document.activeElement) ? document.activeElement.dataset.n : null;
  const old = row.querySelector('.chips'), scrolled = old ? old.scrollLeft : 0;
  row.textContent = '';
  const label = el('p', '', t('מסמנים עכשיו עבור', 'Marking for'));
  label.id = 'whoLabel';
  const group = el('div', 'chips');
  group.setAttribute('role', 'group'); group.setAttribute('aria-labelledby', 'whoLabel');
  S.who.forEach((name, n) => {
    const b = el('button', 'btn small chip by' + n), text = el('span', '', name);
    text.dir = 'auto';
    b.type = 'button'; b.dataset.n = String(n); b.append(text);
    b.setAttribute('aria-pressed', String(n === S.cur));
    b.addEventListener('click', () => { S.cur = n; updateChrome(); });
    group.append(b);
  });
  row.append(label, group);
  row.querySelector('.chips').scrollLeft = scrolled; showChosen(); if (sizes) sizes.observe(row.querySelector('.chips [aria-pressed="true"]'));
  if (held != null) moveFocus(() => row.querySelector('[data-n="' + held + '"]') || row.querySelector('button'));
}

const sizes = window.ResizeObserver ? new ResizeObserver(() => clearOfBar()) : null;
/* On a phone the names are one row that scrolls sideways. The chosen one stays in view. */
function showChosen() {
  const on = document.querySelector('.chips [aria-pressed="true"]');
  if (!on) return;
  const chips = on.parentElement, box = chips.getBoundingClientRect(), r = on.getBoundingClientRect();
  if (r.left < box.left) chips.scrollLeft -= box.left - r.left + 6;
  else if (r.right > box.right) chips.scrollLeft += r.right - box.right + 6;
}

let whoRows = [];      // [{was, input, row}] was: the signer's number before the change, or -1
function openWho() {
  $('whoList').textContent = ''; whoRows = [];
  whoError('');
  (S.who.length ? S.who : ['', '']).forEach((name, n) => whoRow(name, S.who.length ? n : -1));
  openSheet('whoSheet', whoRows[0].input);
}
function whoRow(name, was) {
  const row = el('div', 'fill-row who-row'), label = el('label'), line = el('div', 'field-row'), input = el('input', 'field'), out = el('button', 'btn', t('הסרה', 'Remove'));
  const one = { was, input, row, label, out };
  input.type = 'text'; input.maxLength = 40; input.dir = 'auto'; input.autocomplete = 'off'; input.spellcheck = false; input.value = name;
  input.setAttribute('aria-describedby', 'whoError');
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveWho(); } });
  out.type = 'button';
  out.addEventListener('click', () => {
    const at = whoRows.indexOf(one);
    whoRows.splice(at, 1); row.remove(); numberWho();
    whoRows[Math.min(at, whoRows.length - 1)].input.focus();
  });
  line.append(input, out); row.append(label, line);
  $('whoList').append(row);
  whoRows.push(one);
  numberWho();
  return one;
}
function numberWho() {
  whoRows.forEach((one, i) => {
    one.input.id = 'who' + i; one.label.htmlFor = 'who' + i;
    one.label.textContent = t('שם ', 'Name ') + (i + 1);
    one.out.setAttribute('aria-label', t('הסרת שם ', 'Remove name ') + (i + 1));
    one.out.hidden = whoRows.length < 2 || (!S.who.length && whoRows.length < 3);
  });
  $('whoAdd').hidden = whoRows.length >= MAX_SIGNERS;
}
function whoError(text, input) {
  $('whoError').textContent = text; $('whoError').hidden = !text;
  for (const one of whoRows) one.input.setAttribute('aria-invalid', String(one.input === input));
  if (input) { input.focus(); say(text); }
}
function saveWho() {
  const names = whoRows.map(one => one.input.value.trim().replace(/\s+/g, ' '));
  const empty = names.indexOf(''), twice = names.findIndex((name, i) => names.indexOf(name) !== i);
  if (empty >= 0) { whoError(t('צריך לכתוב כאן שם, או להסיר את השורה.', 'Write a name here, or remove the row.'), whoRows[empty].input); return; }
  if (twice >= 0) { whoError(t('השם הזה כבר מופיע. מוסיפים שם משפחה או כינוי, כדי שיהיה ברור מי זה מי.', 'This name is already listed. Add a last name or a nickname, so it is clear who is who.'), whoRows[twice].input); return; }
  const first = !S.who.length, now = names.length > 1 ? names : [];
  S.me = false; S.kept = [];
  // Everyone keeps their places; the places of a name that was removed go with it.
  if (!first) {
    const place = new Map(whoRows.map((one, i) => [one.was, i])), before = S.spots.length;
    S.spots = S.spots.filter(s => place.has(s.n));
    for (const s of S.spots) s.n = place.get(s.n);
    if (S.spots.length < before) toast(t('המקומות של מי שהוסר נמחקו מהמסמך.', 'The places of the person you removed were taken off the document.'));
  }
  S.who = now;
  $('whoSheet').hidden = true; shield();
  placeMissing();
  drawSpots();
  moveFocus(() => $('who').querySelector('[aria-pressed="true"]') || chosenWho());
}
function closeWho() { closeSheet('whoSheet', chosenWho); }

/* Who signs: one person, several people, or whoever opened the document. */
const whoKind = () => (S.who.length ? 'many' : S.me ? 'me' : 'one');
const chosenWho = () => $('choice').querySelector('[aria-pressed="true"]');
function chooseWho(kind) {
  if (kind === whoKind() && kind !== 'many') return;
  if (kind === 'many') {
    if (!S.kept.length) { openWho(); return; }
    S.who = S.kept; S.kept = []; S.me = false;
    placeMissing();
  } else {
    // The names are put aside, not dropped, and every box someone placed stays. Only a box that was
    // added for a name and never touched goes away.
    if (S.who.length) { S.kept = S.who; S.who = []; S.cur = 0; S.spots = S.spots.filter(s => !(s.given && s.loose)); }
    S.me = kind === 'me';
  }
  drawSpots();
}
// Everyone gets a place to sign at once; what is left is to drag each one to where it belongs.
function placeMissing() {
  for (const name of unsigned()) { S.cur = S.who.indexOf(name); spotInView({ given: true }); }
  const next = S.spots.find(s => s.given && s.loose);
  S.cur = next ? next.n : 0;
}

/* ---------- filling in the fields ---------- */

function today() {
  const d = new Date(), two = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
}
// A date as it is written in the document. In English the month is a word, because the order of day
// and month differs between countries.
function showValue(s) {
  const m = s.k === 'date' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.v || '');
  if (!m) return s.v || '';
  return EN ? +m[3] + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m[2] - 1] + ' ' + m[1] : m[3] + '.' + m[2] + '.' + m[1];
}

let fillRows = [];      // [{spots, input, error}] one row for each thing to fill in

// One form with everything to fill in: on a phone the fields on the page are too small to type in.
function openFill(from) {
  const list = $('fillList'), all = fieldSpots().slice().sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x);
  list.textContent = ''; fillRows = [];
  for (const s of all) {
    const same = kindOf(s).one && fillRows.find(r => r.spots[0].k === s.k);
    if (same) { same.spots.push(s); continue; }
    const id = 'fill' + fillRows.length, check = s.k === 'check', row = el('div', check ? 'fill-row tick' : 'fill-row');
    const input = el('input', check ? '' : 'field'), label = el('label', '', labelOf(s)), error = el('p', 'pass-error');
    input.id = id; label.htmlFor = id; label.dir = 'auto';
    input.type = check ? 'checkbox' : s.k === 'date' ? 'date' : 'text';
    if (check) input.checked = !!s.v;
    else {
      input.value = s.v != null ? s.v : s.k === 'date' ? today() : '';
      input.autocomplete = s.k === 'name' ? 'name' : 'off';
      if (s.k === 'date') { input.min = '1900-01-01'; input.max = '2199-12-31'; }
      else { input.maxLength = s.k === 'text' ? 300 : s.k === 'id' ? 30 : 80; input.dir = 'auto'; input.spellcheck = false; }
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveFill(); } });
    }
    if (s.o) label.append(el('span', 'maybe', t(' (לא חובה)', ' (optional)')));
    input.required = !s.o;
    error.id = id + 'e'; error.hidden = true;
    input.setAttribute('aria-describedby', error.id);
    row.append(...(check ? [input, label] : [label, input]), error);
    list.append(row);
    fillRows.push({ spots: [s], input, error });
  }
  $('fillOk').textContent = S.sig || !signSpots().length ? t('אישור', 'Confirm') : t('המשך לחתימה', 'Continue to sign');
  $('fillStep').hidden = !!S.sig;
  const row = fillRows.find(r => r.spots.includes(from));
  openSheet('fillSheet', row ? row.input : null);
}
const rowValue = r => (r.input.type === 'checkbox' ? (r.input.checked ? 'V' : '') : r.input.value.trim());

async function saveFill() {
  let bad = null;
  await fieldFont();
  const made = new Map();      // the pictures, kept only once everything is in order
  for (const r of fillRows) {
    const s = r.spots[0], wrong = r.input.validity.badInput || r.input.validity.rangeUnderflow || r.input.validity.rangeOverflow;
    const v = rowValue(r);
    if (!wrong) for (const one of r.spots) made.set(one, v ? valuePicture({ ...one, v }) : null);
    const text = wrong ? t('התאריך לא תקין.', 'This date is not valid.')
      : r.spots.some(one => made.get(one) && made.get(one).tiny) ? t('הטקסט ארוך מדי למקום שלו במסמך. צריך לקצר אותו.', 'This is too long for its place in the document. Make it shorter.')
      : v || s.o ? '' : s.k === 'check' ? t('צריך לסמן כדי להמשיך.', 'Tick this to continue.') : t('צריך למלא את זה.', 'This needs to be filled in.');
    r.error.textContent = text; r.error.hidden = !text;
    r.input.setAttribute('aria-invalid', String(!!text));
    if (text && !bad) bad = r;
  }
  if (bad) { bad.input.focus(); say(labelOf(bad.spots[0]) + ': ' + bad.error.textContent); return; }
  for (const r of fillRows) for (const s of r.spots) { s.v = rowValue(r); s.img = made.get(s); }
  S.ready = true;
  $('fillSheet').hidden = true; shield();
  drawSpots();
  const first = signSpots()[0];
  if (S.sig || !first) { scrollToSpot(fillRows[0].spots[0]); moveFocus(firstAction); return; }
  scrollToSpot(first);
  const name = fillRows.find(r => r.spots[0].k === 'name');
  if (name && !$('padName').value) $('padName').value = rowValue(name).slice(0, 60);
  openPad();
  sheetFrom = null;      // the form is closed, so cancelling the signature goes to the buttons
}
// Closing the form keeps what was typed for the next time, unless it is a change to a filled form.
function closeFill() {
  if (!S.ready) for (const r of fillRows) for (const s of r.spots) s.v = rowValue(r);
  closeSheet('fillSheet');
}

const FIELD_FONT = 'Rubik, Arial, sans-serif', FIELD_SCALE = 4;

async function fieldFont() {
  try { await document.fonts.load('400 40px Rubik', 'אa1'); } catch (e) { /* the next font is used */ }
}

// A value as a picture with the shape of its field, so it is never stretched. The writing is as large
// as the field allows, up to 18 points on an A4 page, and goes to more lines before it shrinks. tiny:
// it had to shrink below what can be read. Scans can have pages of any size, so sizes follow the page.
function valuePicture(s, vp = pageWrap(s.p)._vp) {
  const bw = s.w * vp.width, bh = s.h * vp.height, u = Math.min(vp.width, vp.height) / 595;
  let tiny = false;
  const c = document.createElement('canvas');
  const k = Math.min(FIELD_SCALE / u, 3000 / Math.max(bw, bh));
  c.width = Math.max(1, Math.round(bw * k)); c.height = Math.max(1, Math.round(bh * k));
  const ctx = c.getContext('2d');
  ctx.scale(c.width / bw, c.height / bh);
  ctx.fillStyle = ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--pen').trim() || '#10245e';
  if (s.k === 'check') {
    const z = Math.min(bw, bh), x = (bw - z) / 2, y = (bh - z) / 2;
    ctx.lineWidth = z * 0.13; ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(x + z * 0.2, y + z * 0.55); ctx.lineTo(x + z * 0.42, y + z * 0.77); ctx.lineTo(x + z * 0.8, y + z * 0.24); ctx.stroke();
  } else {
    const text = showValue(s), first = /[A-Za-z\u00c0-\u024f\u0370-\u052f\u0590-\u08ff]/.exec(text);
    ctx.direction = first && /[\u0590-\u08ff]/.test(first[0]) ? 'rtl' : 'ltr';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    let size = Math.min(18 * u, bh * 0.7), lines;
    for (;; size -= 0.25 * u) {
      ctx.font = '400 ' + size + 'px ' + FIELD_FONT;
      lines = wrapText(ctx, text, bw * 0.96);
      if (lines.length === 1 ? size <= bh * 0.8 : lines.length * size * 1.2 <= bh) break;
      if (size <= 6 * u) { tiny = true; break; }
    }
    lines.forEach((line, i) => ctx.fillText(line, bw / 2, bh / 2 + (i - (lines.length - 1) / 2) * size * 1.2));
  }
  return { url: c.toDataURL('image/png'), w: c.width, h: c.height, tiny };
}
// Words that do not fit go to the next line; a word wider than the field is cut into pieces.
function wrapText(ctx, text, width) {
  const lines = [];
  let line = '';
  const fits = x => ctx.measureText(x).width <= width;
  for (let word of text.split(' ')) {
    if (fits(line ? line + ' ' + word : word)) { line = line ? line + ' ' + word : word; continue; }
    if (line) lines.push(line);
    while (word && !fits(word)) {
      let n = [...word].length - 1;
      while (n > 1 && !fits([...word].slice(0, n).join(''))) n--;
      if (n < 1) break;
      lines.push([...word].slice(0, n).join('')); word = [...word].slice(n).join('');
    }
    line = word;
  }
  lines.push(line);
  return lines;
}

function startSigning() { if (fieldSpots().length && !S.ready) openFill(); else openPad(); }

/* ---------- header hint and bottom bar for each step ---------- */

function barButton(text, onClick, primary, disabled) {
  const b = el('button', 'btn' + (primary ? ' primary' : ''), text);
  b.type = 'button'; b.disabled = !!disabled;
  b.addEventListener('click', onClick);
  return b;
}

// The steps of the way, with the current one marked. now: its number from 0; past the last one, all are done.
function drawSteps(names, now) {
  const row = $('steps');
  row.textContent = ''; row.hidden = !names.length;
  names.forEach((name, i) => {
    const li = el('li', i < now ? 'past' : i === now ? 'now' : ''), dot = el('span', 'dot', i < now ? '\u2713' : String(i + 1));
    dot.setAttribute('aria-hidden', 'true');
    if (i === now) li.setAttribute('aria-current', 'step');
    li.append(dot, el('span', '', name));
    if (i < now) li.append(el('span', 'sr-only', t(' (הושלם)', ' (done)')));
    row.append(li);
  });
}
const SIGNER_STEPS = [t('קוראים', 'Read'), t('חותמים', 'Sign'), t('שולחים', 'Send')];
const SENDER_STEPS = [t('מסמנים', 'Mark'), t('שולחים', 'Send'), t('מקבלים', 'Receive')];
const OWN_STEPS = [t('מסמנים', 'Mark'), t('חותמים', 'Sign'), t('שומרים', 'Save')];
const signerStep = () => (S.sig ? 2 : S.ready ? 1 : 0);
// Which way this is and where on it: [names, number of the current step].
function wayNow() {
  const done = S.mode === 'done';
  if (S.mode === 'view') return [SENDER_STEPS, 2];
  if (S.mode !== 'prepare' && S.mode !== 'sign' && !done) return [[], 0];
  if (S.link) return [SIGNER_STEPS, done ? 3 : signerStep()];
  if (S.collect) return [SENDER_STEPS, S.collect.done ? 3 : 2];
  if (S.mode === 'prepare' && !S.me) return [SENDER_STEPS, 0];
  return [OWN_STEPS, done ? (S.saved ? 3 : 2) : S.mode === 'sign' ? 1 : 0];
}
// What would be lost by leaving, in words; empty when nothing would.
function losing() {
  if (S.mode === 'scan') return P.pages.length ? t('התמונות לא יישמרו.', 'The photos will not be kept.') : '';
  if (S.mode === 'prepare') return S.spots.length || P.pages.length || S.note || S.pass ? t('מה שסימנת במסמך לא יישמר.', 'What you marked on the document will not be kept.') : '';
  if (S.mode === 'sign' && S.link) return S.sig || S.ready ? t('המסמך עוד לא נשלח. מה שמילאת וחתמת לא יישמר.', 'The document has not been sent. What you filled in and signed will not be kept.') : '';
  if (S.mode === 'sign') return S.sig || S.ready || !S.locked ? t('מה שסימנת וחתמת לא יישמר.', 'What you marked and signed will not be kept.') : '';
  return S.mode === 'done' && !S.link && !S.collect && !S.saved ? t('המסמך החתום עוד לא נשמר במכשיר.', 'The signed document has not been saved to your device.') : '';
}
function leave() {
  const text = losing();
  if (!text) { restart(); return; }
  ask(t('לעזוב את המסמך?', 'Leave this document?'), text, S.link ? t('כן, למסמכים שלי', 'Yes, to my documents') : t('כן, לעבור למסמך אחר', 'Yes, start a new document'), t('להישאר כאן', 'Stay here'), restart);
}
// Asked before something that cannot be undone. The main button is the one that keeps things as they are.
let askRun = null;
function ask(title, text, yes, no, run) {
  $('leaveTitle').textContent = title; $('leaveText').textContent = text;
  $('leaveGo').textContent = yes; $('leaveStay').textContent = no;
  askRun = run;
  openSheet('leaveSheet');
}
// A signing link opened by whoever sent it, on the same device: the way back is to their list.
const ownLink = () => !!S.link && loadSent().some(e => e.id === S.link.id);
// Less important than the main button, so it looks like a link.
function quietButton(text, onClick) { const b = barButton(text, onClick); b.className = 'btn quiet'; return b; }

// What someone who opened a signing link sees: what to do in this step, and one main button.
function signerChrome(bar, n, fields) {
  const several = S.part !== null, pages = [...new Set(signSpots().map(s => s.p + 1))];
  if (S.sig) {
    bar.append(barButton(t('אישור ושליחה', 'Confirm and send'), finishSigning, true), quietButton(t('לחתום מחדש', 'Sign again'), openPad));
    if (fields) bar.append(quietButton(t('שינוי הפרטים', 'Change details'), () => openFill()));
    return t('כך המסמך ייראה. אם הכול נכון, שולחים אותו.', 'This is how the document will look. If everything is right, send it.');
  }
  bar.append(barButton(t('המשך לחתימה', 'Continue to sign'), startSigning, true));
  if (S.ready) bar.append(quietButton(t('שינוי הפרטים', 'Change details'), () => openFill()));
  bar.append(quietButton(t('לא רוצה לחתום', 'I do not want to sign'), openNo));
  if (S.ready) return t('הפרטים נשמרו. נשאר רק לחתום.', 'Your details are in. All that is left is to sign.');
  return (several ? S.who[S.part] + t(', המקומות הצבועים הם שלך. ', ', the coloured places are yours. ') : '')
    + t('קוראים את המסמך וממשיכים לחתימה.', 'Read the document, then continue to sign.')
    + (pages.length === 1 && pages[0] > 1 ? t(' מקום החתימה בעמוד ', ' The place to sign is on page ') + pages[0] + '.'
      : n > 1 ? t(' חותמים פעם אחת, והחתימה תופיע בכל המקומות.', ' You sign once, and it appears in every place.') : '');
}

// The end of the way for a signer: it was sent and nothing is left to do. The document is below it.
function drawSent() {
  const box = $('sentOk');
  box.hidden = !(S.mode === 'done' && S.link);
  if (box.hidden) return;
  const several = S.part !== null;
  $('sentOkTitle').textContent = several ? t('החתימה שלך נשלחה', 'Your signature was sent') : t('המסמך נחתם ונשלח', 'The document is signed and sent');
  $('sentOkText').textContent = (several ? t('אחרי שכולם יחתמו, השולח יקבל את המסמך המלא. ', 'Once everyone has signed, the sender gets the full document. ') : '')
    + t('לא צריך לעשות עוד דבר. אפשר לסגור את הדף, או לשמור עותק.', 'There is nothing more to do. You can close this page, or keep a copy.');
  $('sentOkSeal').hidden = !S.seal;
  $('sentShare').hidden = !canShareOut();
  $('sentMore').textContent = ownLink() ? t('חזרה למסמכים שלי', 'Back to my documents') : t('לשלוח מסמך משלך לחתימה', 'Send a document of your own');
}

let lastHint = '';

function clearOfBar() {
  const root = document.documentElement, bar = $('dock').offsetHeight;
  root.style.setProperty('--bar-h', bar + 'px');
  // large text on a small screen: when the header and the bar leave no room for the document, they stop being pinned over it.
  // They come back at a lower limit, since the change itself makes the bar a little lower.
  root.classList.toggle('crowded', bar > 0 && bar + $('top').offsetHeight > innerHeight * (root.classList.contains('crowded') ? 0.72 : 0.8));
  showChosen();
}
function updateChrome() {
  const hint = $('hint'), bar = $('bar');
  // the bar is rebuilt below; if the keyboard was on one of its buttons, it stays in the bar
  const held = bar.contains(document.activeElement) ? document.activeElement.textContent : null;
  $('work').className = S.mode;
  bar.textContent = '';
  let text = '', note = '';
  const n = signSpots().length, fields = fieldSpots().length;
  if (S.mode === 'scan') {
    text = t('כך הדפים ייראו במסמך. אם דף חתוך לא נכון, מתקנים את הפינות. אם הטקסט לא ברור, כדאי לצלם שוב.', 'This is how the pages will look. If a page is cropped wrongly, fix its corners. If the text is not clear, take the photo again.');
    bar.append(barButton(t('המשך לסימון', 'Continue to marking'), usePhotos, true));
    if (HAS_CAMERA) bar.append(barButton(t('צילום עמוד נוסף', 'Photograph another page'), () => $('camera').click()));
    bar.append(barButton(t('הוספת תמונות', 'Add photos'), () => $('photos').click()));
  } else if (S.mode === 'prepare') {
    const several = S.who.length > 0, missing = unsigned(), lacking = several ? missing.length > 0 : !n;
    const loose = S.spots.filter(s => isSign(s) && s.loose), waiting = S.who.filter((_, i) => loose.some(s => s.n === i));
    text = lacking ? (several ? t('חסר מקום חתימה עבור: ', 'No place to sign yet for: ') + missing.join(', ') + t('. בוחרים את השם ונוגעים במסמך.', '. Choose the name, then tap the document.')
        : fields ? t('חסר עוד מקום לחתימה. נוגעים במסמך במקום שבו צריך לחתום.', 'A place to sign is still missing. Tap the document where it needs to be signed.')
          : t('נוגעים במסמך במקום שבו צריך לחתום, או בוחרים מהסרגל שלמטה.', 'Tap the document where it needs to be signed, or choose from the bar below.'))
      : several && waiting.length ? t('גוררים את החתימה של כל אחד למקום שלה. עוד לא הוזזו: ', 'Drag each signature to its place. Not moved yet: ') + waiting.join(', ') + '.'
        : loose.length ? t('גוררים את המסגרת למקום שלה, או נוגעים במסמך במקום הנכון.', 'Drag the box to its place, or tap the right place on the document.')
          : t('המקום סומן. אפשר להוסיף עוד מהסרגל, או להמשיך.', 'The place is marked. Add more from the bar, or continue.');
    // The button always answers: with nothing to sign yet it says what is missing.
    const go = barButton(S.me ? t('המשך לחתימה', 'Continue to sign') : t('המשך לשליחה', 'Continue to send'), () => {
      if (lacking) toast(several ? t('חסר מקום חתימה עבור: ', 'No place to sign yet for: ') + missing.join(', ') + '.' : t('קודם מסמנים איפה לחתום: נוגעים במסמך, או בוחרים "חתימה" בסרגל.', 'First mark where to sign: tap the document, or choose “Signature” in the bar.'));
      else if (S.me) { S.mode = 'sign'; S.sig = null; S.ready = false; drawSpots(); startSigning(); }
      else createLink();
    }, true);
    if (lacking) go.setAttribute('aria-disabled', 'true');
    bar.append(go);
    if (!S.me) {
      const chosen = S.note || S.pass || S.days !== USUAL_DAYS;
      bar.append(quietButton(chosen ? t('אפשרויות (נבחרו)', 'Options (set)') : t('אפשרויות', 'Options'), openMore));
      bar.lastChild.dataset.more = '1';
    }
    if (P.pages.length && !S.spots.length) bar.append(quietButton(t('חזרה לתמונות', 'Back to the photos'), showPhotos));
  } else if (S.mode === 'view') {
    const parts = S.watch.who ? S.watch.who.map((one, i) => [one.name, !!(S.watch.parts && S.watch.parts[i])]) : [], names = yes => parts.filter(p => p[1] === yes).map(p => p[0]).join(', ');
    text = lastState.get(S.watch.id) === 'expired' ? t('לא כולם חתמו בזמן, והקישורים כבר לא עובדים.', 'Not everyone signed in time, and the links no longer work.')
      : names(true) ? t('כבר חתמו: ', 'Signed so far: ') + names(true) + t('. עוד לא חתמו: ', '. Not yet: ') + names(false) + t('. החתימות יופיעו במסמך אחרי שכולם יחתמו.', '. The signatures appear on the document once everyone has signed.')
        : t('המסמך ממתין לחתימה. כך הוא נראה למי שמקבל את הקישור.', 'The document is waiting for a signature. This is what the person with the link sees.');
    bar.append(barButton(t('חזרה למסמכים שלי', 'Back to my documents'), restart, true));
  } else if (S.mode === 'sign' && S.link) {
    text = signerChrome(bar, n, fields);
    if (S.sig) note = t('המסמך עוד לא נשלח', 'The document has not been sent yet');
  } else if (S.mode === 'sign') {
    if (!S.sig) {
      text = S.ready ? t('הפרטים נשמרו. נשאר רק לחתום.', 'Your details are in. All that is left is to sign.') : n > 1 ? t('חותמים פעם אחת, והחתימה תופיע בכל המקומות.', 'You sign once, and your signature appears in every place.') : t('המסמך מוכן לחתימה.', 'The document is ready to sign.');
      bar.append(barButton(t('המשך לחתימה', 'Continue to sign'), startSigning, true));
      if (fields && S.ready) bar.append(quietButton(t('שינוי הפרטים', 'Change details'), () => openFill()));
      if (!S.locked) bar.append(quietButton(t('חזרה לסימון', 'Back to marking'), () => { S.mode = 'prepare'; drawSpots(); }));
    } else {
      text = t('כך המסמך ייראה. אם הכול נכון, מאשרים.', 'This is how the document will look. If everything is right, confirm.');
      bar.append(barButton(t('אישור', 'Confirm'), finishSigning, true), quietButton(t('לחתום מחדש', 'Sign again'), openPad));
      if (fields) bar.append(quietButton(t('שינוי הפרטים', 'Change details'), () => openFill()));
    }
  } else if (S.mode === 'done') {
    if (S.collect) {
      if (S.seal === 'bad') {
        text = t('שימו לב: האישור של השרת לא מתאים למסמך שהתקבל, ולכן אי אפשר לסמוך עליו. כדאי לבדוק עם מי שחתם.', 'Careful: the server’s certificate does not match the document that arrived, so it cannot be relied on. Check with the person who signed.');
        bar.append(barButton(t('הורדה', 'Download'), downloadOut), barButton(t('מחיקה מהשרת', 'Delete from the server'), removeCollected, false, S.collect.done));
      } else if (S.collect.done) {
        text = t('העותק שבשרת נמחק. המסמך החתום נמצא רק אצלך.', 'The copy on the server was deleted. The signed document is now only with you.');
        bar.append(barButton(t('חזרה למסמכים שלי', 'Back to my documents'), restart, true), quietButton(t('הורדה שוב', 'Download again'), downloadOut));
      } else if (S.saved) {
        text = KEPT_ASK + ' ' + KEPT_WHY;
        bar.append(barButton(t('הורדה שוב', 'Download again'), downloadOut), barButton(KEPT_YES, removeCollected));
      } else {
        text = t('המסמך נחתם. נשאר להוריד אותו למכשיר.', 'The document is signed. All that is left is to download it.') + (S.seal ? t(' בעמוד האחרון יש אישור חתימה.', ' The last page is a signature certificate.') : '');
        bar.append(barButton(t('הורדת המסמך החתום', 'Download signed document'), collectOut, true));
      }
    } else if (!S.link) {      // a signer who came from a link gets drawSent instead
      text = S.saved ? t('המסמך החתום נשמר. לא צריך לעשות עוד דבר.', 'The signed document is saved. There is nothing more to do.') : t('המסמך החתום מוכן. נשאר לשמור אותו.', 'The signed document is ready. All that is left is to save it.');
      bar.append(barButton(t('הורדת המסמך החתום', 'Download signed document'), downloadOut, true));
      if (canShareOut()) bar.append(quietButton(t('שליחה למישהו', 'Send it to someone'), shareOut));
    }
  }
  const signer = S.link && (S.mode === 'sign' || S.mode === 'done'), [way, step] = wayNow();
  bar.classList.toggle('flow', !!way.length); bar.classList.toggle('marking', S.mode === 'prepare');
  bar.classList.toggle('many', !way.length && bar.childElementCount > 2);
  drawSteps(way, step);
  $('choice').hidden = S.mode !== 'prepare';
  for (const b of $('choice').querySelectorAll('[data-who]')) b.setAttribute('aria-pressed', String(b.dataset.who === whoKind()));
  $('choiceWho').hidden = !S.who.length; $('choiceNames').textContent = S.who.join(', ');
  hint.textContent = text; hint.hidden = !text;
  if (note) { const p = el('p', '', note); p.id = 'barNote'; bar.prepend(p); }
  drawSent();
  // A signer has no other document here. Leaving would only lose the one they were sent.
  $('restart').hidden = S.mode === 'home' || (!!signer && !(S.mode === 'sign' && ownLink()));
  $('restart').textContent = signer || S.collect || S.watch ? t('המסמכים שלי', 'My documents') : t('מסמך אחר', 'New document');
  $('fields').hidden = S.mode !== 'prepare';
  showPlaces();
  $('note').hidden = !(S.note && (S.mode === 'view' || (S.mode === 'sign' && S.link))); $('noteText').textContent = $('note').hidden ? '' : S.note;
  $('noteTitle').textContent = S.mode === 'view' ? t('ההודעה שצירפת', 'The message you added') : t('הודעה מהשולח', 'Message from the sender');
  drawWho();
  // The other language is another page. A signer takes the link along; anywhere else with a
  // document open, going there would lose the work, so the button is put away.
  // Once something was filled in or signed it would be lost too.
  const signing = S.mode === 'sign' && !!S.link && !S.sig && !S.ready;
  $('lang').hidden = S.mode !== 'home' && !signing;
  $('lang').href = (EN ? '/' : '/en/') + (signing ? location.hash : here === 'my' ? '#my' : '');
  // With a document open, the information pages open in a new tab so the work here is not lost.
  $('siteFooter').classList.toggle('above-bar', S.mode !== 'home');
  for (const a of $('siteFooter').querySelectorAll('a')) {
    if (S.mode === 'home') { a.removeAttribute('target'); a.removeAttribute('rel'); a.removeAttribute('aria-label'); }
    else { a.target = '_blank'; a.rel = 'noopener'; a.setAttribute('aria-label', a.textContent + t(' (נפתח בלשונית חדשה)', ' (opens in a new tab)')); }
  }
  bar.hidden = $('dock').hidden = !bar.childElementCount;
  clearOfBar();
  if (held != null) {
    const same = [...bar.querySelectorAll('button:not(:disabled)')].find(b => b.textContent === held);
    moveFocus(same || firstAction());
  }
  if (text && text !== lastHint && focusNext !== hint && document.activeElement !== hint) {
    say((step < way.length ? t('שלב ', 'Step ') + (step + 1) + t(' מתוך ', ' of ') + way.length + '. ' : '') + (note ? note + '. ' : '') + text);
  }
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
  return { url: c.toDataURL('image/png'), w, h, name };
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
    if (!name) { toast(t('צריך לכתוב את השם כדי להמשיך.', 'Type your name to continue.')); $('padName').focus(); return; }
    S.sig = typedSignature(name);
    padDone();
    return;
  }
  const c = pad.el, b = pad.box, m = Math.ceil(pad.ctx.lineWidth);
  const x0 = Math.max(0, Math.floor(b.x0 - m)), y0 = Math.max(0, Math.floor(b.y0 - m));
  const x1 = Math.min(c.width, Math.ceil(b.x1 + m)), y1 = Math.min(c.height, Math.ceil(b.y1 + m));
  const w = x1 - x0, h = y1 - y0;
  if (!pad.ink || (w < 24 * pad.dpr && h < 24 * pad.dpr)) { toast(t('צריך לחתום בתוך המסגרת כדי להמשיך.', 'Sign inside the box to continue.')); return; }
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
  scrollToSpot(signSpots()[0]);
  moveFocus(firstAction);
}

/* ---------- producing the PDF files ---------- */

async function makePrepared() {
  const lib = await PDFLib.PDFDocument.load(S.bytes);
  writeSpots(lib, S.spots);
  return await lib.save();
}

// Places the signature, or the value filled in, in every spot. Spots are fractions of the page as displayed,
// so the page's crop box origin and rotation are undone here.
// times: what the server gave for the certificate page. Without it no such page is added.
// job: what to sign: {bytes, name, spots, sig, link} and, for a file with the signatures of several people,
// people: [{name, sig, wrote}]. It gets `filled`, the text of what was filled in.
const ownJob = () => ({ bytes: S.bytes, name: S.name, spots: S.spots.filter(mine), sig: S.sig, secret: !!(S.link && S.link.extra), who: S.who, part: S.part });
async function makeSigned(times, job) {
  const lib = await PDFLib.PDFDocument.load(job.bytes);
  const pictures = new Map();
  const pages = lib.getPages();
  for (const s of job.spots) {
    const page = pages[s.p], img = isSign(s) ? s.sig || job.sig : s.img;
    if (!page || !img) continue;
    if (!pictures.has(img.url)) pictures.set(img.url, await lib.embedPng(img.url));
    const box = page.getCropBox();
    let bx0 = box.x, by0 = box.y, W = box.width, H = box.height;
    if (W < 0) { bx0 += W; W = -W; }
    if (H < 0) { by0 += H; H = -H; }
    const R = ((Math.round(page.getRotation().angle / 90) * 90) % 360 + 360) % 360;
    const side = R === 90 || R === 270;
    const dW = side ? H : W, dH = side ? W : H;           // page size as displayed
    const bw = s.w * dW, bh = s.h * dH;                   // spot size, in points
    const k = Math.min(bw / img.w, bh / img.h);           // fit the picture inside the spot
    const iw = img.w * k, ih = img.h * k;
    const du = s.x * dW + (bw - iw) / 2;                  // image bottom-left corner, displayed
    const dv = s.y * dH + (bh - ih) / 2 + ih;             // coordinates from the top-left
    let x, y;
    if (R === 0) { x = bx0 + du; y = by0 + H - dv; }
    else if (R === 90) { x = bx0 + dv; y = by0 + du; }
    else if (R === 180) { x = bx0 + W - du; y = by0 + dv; }
    else { x = bx0 + W - dv; y = by0 + H - du; }
    page.drawImage(pictures.get(img.url), { x, y, width: iw, height: ih, rotate: PDFLib.degrees(R) });
  }
  const marks = readNote(lib, MARK_KEY);
  writeSpots(lib, null);
  job.filled = readFilled(lib).concat(job.spots.filter(s => !isSign(s) && s.v).map(s => ({ p: s.p, k: s.k, l: s.l, v: showValue(s) })));
  if (times) await addCertificate(lib, job, times, marks && marks.g === 'en' ? true : marks && marks.g === 'he' ? false : EN);
  // r: random, so that the fingerprint of the file says nothing about what was filled in.
  if (job.filled.length) infoDict(lib, true).set(PDFLib.PDFName.of(FILL_KEY), PDFLib.PDFHexString.fromText(JSON.stringify({ v: 1, fields: job.filled, ...(times && { r: b64u(crypto.getRandomValues(new Uint8Array(16))) }) })));
  return await lib.save();
}

// The last page of a signed document: when it was sent, opened and signed, and how to check it. It is
// in the sender's language, and its text is also kept for screen readers (see FILL_KEY).
async function addCertificate(lib, job, times, en) {
  const inLang = (he, english) => (en ? english : he);
  const own = !job.people, several = job.who.length > 1;
  const wrote = (spots, sig) => { const f = spots.find(s => s.k === 'name' && s.v); return f ? f.v : sig && sig.name || ''; };
  const opened = inLang('המסמך נפתח לראשונה', 'First opened'), signed = inLang('המסמך נחתם', 'Signed'), nameRow = inLang('השם שכתב מי שחתם', 'Name written by the signer');
  const rows = [
    [inLang('שם המסמך', 'Document'), baseName(job.name)],
    [inLang('מספר עמודים, בלי העמוד הזה', 'Pages, without this one'), String(lib.getPageCount())],
    ...(own && several ? [[inLang('העותק הזה', 'This copy'), inLang('רק עם החתימה של ', 'Only the signature of ') + job.who[job.part] + inLang('. חתימה ', '. Signature ') + (job.part + 1) + inLang(' מתוך ', ' of ') + job.who.length + '.']] : []),
    ...(own ? [[nameRow, wrote(job.spots, job.sig)]] : [[inLang('כמה אנשים חתמו', 'People who signed'), String(job.people.length)]]),
    [inLang('הקישור נוצר', 'Link created'), Seal.when(times.c, en)],
    ...(own ? [[opened, times.o ? Seal.when(times.o, en) : ''], [signed, Seal.when(times.s, en)]] : []),
    [inLang('הגנה בסיסמה', 'Password protection'), job.secret ? inLang('כן', 'Yes') : inLang('לא', 'No')],
    [inLang('מספר האישור', 'Certificate number'), times.n],
  ].filter(r => r[1]);
  const people = own ? [] : job.people.map((one, i) => ({
    name: one.name, sig: one.sig,
    lines: [[nameRow, one.wrote], [opened, times.p[i][0] ? Seal.when(times.p[i][0], en) : ''], [signed, Seal.when(times.p[i][1], en)]].filter(l => l[1]).map(l => l.join(': ')),
  }));
  const title = inLang('אישור חתימה', 'Signature certificate');
  const how = [inLang('איך בודקים שהמסמך לא השתנה', 'How to check that the document has not changed'),
    inLang('נכנסים לכתובת easysignlink.com/verify ובוחרים שם את הקובץ. כל שינוי בקובץ אחרי החתימה יתגלה, גם שמירה מחדש בתוכנה אחרת או הדפסה לקובץ חדש. לכן שומרים ושולחים את הקובץ כמו שהתקבל.', 'Go to easysignlink.com/en/verify and choose the file there. Any change made after signing will show, including saving it again in another program or printing it to a new file. So keep and send the file exactly as it was received.')];
  const limits = [inLang('מה האישור לא מראה', 'What this certificate does not show'),
    (own ? inLang('האישור מראה מתי המסמך נחתם באתר ומאפשר לבדוק שלא השתנה מאז.', 'It shows when the document was signed on the site and makes it possible to check that it has not changed since.')
      : inLang('האישור מראה מתי כל אחד חתם באתר, ומאפשר לבדוק שהקובץ לא השתנה מאז שהחתימות חוברו בו. החיבור נעשה במכשיר של השולח, והאתר לא בדק שכולם ראו את אותו מסמך. מי שחתם יכול להשוות לעותק שנשמר אצלו. השמות המודגשים נכתבו על ידי השולח.', 'It shows when each person signed on the site and makes it possible to check that the file has not changed since the signatures were put together in it. That was done on the sender’s device, and the site did not check that everyone saw the same document. Anyone who signed can compare it with the copy they kept. The names in bold were written by the sender.'))
    + ' ' + inLang('הוא לא מאמת מי חתם, והאתר לא בדק את השם ואת הפרטים האחרים שמולאו. זו לא חתימה אלקטרונית מאובטחת או מאושרת לפי חוק חתימה אלקטרונית.', 'It does not verify who signed, and the site did not check the name or the other details filled in. It is not a secure or certified electronic signature under Israeli law.')];
  const picture = await certificatePicture({ en, title, rows, people, sig: own ? job.sig : null, how, limits });
  const page = lib.addPage([595, 842]), p = lib.getPageCount() - 1;
  page.drawImage(await lib.embedPng(picture), { x: 0, y: 0, width: 595, height: 842 });
  job.filled.push(...[[title, 'easysignlink.com'], ...rows, ...people.map(one => [one.name, one.lines.join('. ')]), how, limits].map(r => ({ p, k: 'cert', l: r[0], v: r[1] })));
}

const loadPicture = async url => { const img = new Image(); img.src = url; await img.decode(); return img; };

async function certificatePicture({ en, title, rows, people, sig, how, limits }) {
  try { await Promise.all(['400', '500', '700'].map(w => document.fonts.load(w + ' 40px Rubik', 'אa1'))); } catch (e) { /* the next font is used */ }
  const own = sig && await loadPicture(sig.url), theirs = await Promise.all(people.map(one => loadPicture(one.sig.url)));
  // Drawn on a sheet with the shape of A4. When there is more than fits, on a larger one, which makes everything smaller.
  let c, W = 595;
  for (let round = 0; round < 4; round++) {
    c = document.createElement('canvas');
    const used = draw(c, W), H = W * 842 / 595;
    if (used <= H - 24) break;
    W = Math.ceil(W * Math.max(1.03, Math.sqrt((used + 24) / H)));
  }
  return c.toDataURL('image/png');

  function draw(c, W) {
    const k = 2.5 * 595 / W, H = W * 842 / 595, M = 56;
    c.width = Math.round(595 * 2.5); c.height = Math.round(842 * 2.5);
    const ctx = c.getContext('2d');
    ctx.scale(k, k);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    const side = en ? 'left' : 'right', edge = en ? M : W - M;
    const box = (x, y, w, h, r, color) => { ctx.fillStyle = color; ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h); ctx.fill(); };
    // Writes text from the starting side and returns the height it took.
    const write = (text, x, y, width, font, line, color) => {
      ctx.font = font + ' ' + FIELD_FONT; ctx.fillStyle = color; ctx.textBaseline = 'top'; ctx.textAlign = side;
      const first = /[A-Za-z\u00c0-\u024f\u0370-\u052f\u0590-\u08ff]/.exec(text);
      ctx.direction = (first ? /[\u0590-\u08ff]/.test(first[0]) : false) ? 'rtl' : 'ltr';
      const lines = wrapText(ctx, text, width);
      lines.forEach((l, i) => ctx.fillText(l, x, y + i * line));
      return lines.length * line;
    };
    const show = (img, x, y, w, h) => { const f = Math.min(w / img.width, h / img.height), iw = img.width * f; ctx.drawImage(img, en ? x : x - iw, y, iw, img.height * f); };
    const rule = y => { ctx.fillStyle = '#dcdff0'; ctx.fillRect(M, y, W - 2 * M, 0.8); };
    ctx.fillStyle = '#2a3ce6'; ctx.fillRect(0, 0, W, 112);
    write(title, edge, 30, 400, '700 30px', 34, '#fff');
    write('easysignlink.com', edge, 70, 400, '500 13px', 16, '#fff');
    // the site's "sign here" tab, on the far side
    ctx.save();
    ctx.translate(en ? W - M - 60 : M, 28); ctx.scale(1.5, 1.5);
    ctx.fillStyle = '#ff6b47'; ctx.fill(new Path2D('M4 7h22l11 13-11 13H4z'));
    ctx.strokeStyle = '#10184a'; ctx.lineWidth = 2.6; ctx.lineCap = ctx.lineJoin = 'round';
    ctx.stroke(new Path2D('M29 18c-3-6-8-5-8 0s5 5 6 0c-3-5-7-3-9 1-1 4-4 4-4 0-1-3-4-1-5 4'));
    ctx.restore();
    let y = 140;
    const start = en ? edge + 190 : edge - 190, wide = W - 2 * M - 190;
    for (const [label, value] of rows) {
      const a = write(label, edge, y + 1, 180, '400 11.5px', 15, '#4a5278');
      const b = write(value.length > 160 ? value.slice(0, 159) + '…' : value, start, y, wide, '500 13px', 17, '#10184a');
      y += Math.max(a, b) + 9;
      rule(y);
      y += 10;
    }
    if (own) {
      write(en ? 'Signature' : 'החתימה', edge, y + 1, 180, '400 11.5px', 15, '#4a5278');
      show(own, start, y, 200, 62);
      y += 78;
    }
    people.forEach((one, i) => {
      let a = write(one.name, edge, y, 175, '700 13px', 17, '#10184a') + 3, b = 0;
      show(theirs[i], edge, y + a, 150, 36);
      a += 36;
      for (const line of one.lines) b += write(line, start, y + b, wide, '400 11.5px', 16, '#10184a') + 2;
      y += Math.max(a, b) + 9;
      rule(y);
      y += 10;
    });
    if (people.length) y += 6;
    for (const [part, tint] of [[how, '#e8ebff'], [limits, '#f3f4f9']]) {
      const inner = en ? edge + 16 : edge - 16, width = W - 2 * M - 32;
      ctx.font = '400 11.5px ' + FIELD_FONT;
      const h = 46 + wrapText(ctx, part[1], width).length * 16;
      box(M, y, W - 2 * M, h, 12, tint);
      write(part[0], inner, y + 13, width, '700 13px', 16, '#10184a');
      write(part[1], inner, y + 34, width, '400 11.5px', 16, '#10184a');
      y += h + 12;
    }
    return y - 12;
  }
}

let sendLink = '', sendEntry = null;
const MIN_PASSWORD = 8;

// Encrypts the marked document, stores it on the server and shows the link to send.
function createLink() { sendEntry = null; return makeLink(S.pass); }

/* What the sender may add before the link is made: a message to the signer and how long the link works. */
const USUAL_DAYS = 7;
let daysPicked = USUAL_DAYS;
function pickDays(days) {
  daysPicked = days;
  for (const b of $('days').children) b.setAttribute('aria-pressed', String(+b.dataset.days === days));
}
function openMore() { $('moreNote').value = S.note; $('morePass').value = S.pass; morePassError(''); pickDays(S.days); openSheet('moreSheet'); }
function morePassError(text) {
  $('morePassError').textContent = text; $('morePassError').hidden = !text;
  $('morePass').setAttribute('aria-invalid', String(!!text));
}
function saveMore() {
  const pass = cleanPassword($('morePass').value);
  if (pass && pass.length < MIN_PASSWORD) { const text = t('הסיסמה צריכה להיות באורך 8 תווים לפחות, או ריקה אם לא רוצים סיסמה.', 'The password needs at least 8 characters. Leave it empty for no password.'); morePassError(text); $('morePass').focus(); say(text); return; }
  S.pass = pass;
  S.note = cleanText($('moreNote').value, MAX_NOTE); S.days = daysPicked;
  closeMore();
}
function closeMore() {
  updateChrome();      // the button says whether something was chosen
  closeSheet('moreSheet', () => [...$('bar').children].find(b => b.dataset.more) || firstAction());
}
// When a link stops working. Links made before this could be chosen work for a week.
const linkEnd = entry => new Date(entry.until || entry.at + USUAL_DAYS * 24 * 3600 * 1000).toLocaleString(t('he-IL', 'en-GB'), { dateStyle: 'short', timeStyle: 'short' });

const hasPassword = entry => !!(entry.who ? entry.pass : entry.fileKey);

// Fills in the window with the link to send, or with a link for each signer.
function showLinks(entry, password, kept) {
  const several = !!entry.who, locked = hasPassword(entry), local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  sendLink = linkFor(entry); sendEntry = entry;
  $('sendStep').hidden = S.mode === 'home';
  $('sendTitle').textContent = several ? t('הקישורים מוכנים. שולחים לכל אחד את שלו', 'The links are ready. Send each person theirs') : t('הקישור מוכן. איך לשלוח אותו?', 'Your link is ready. How do you want to send it?');
  $('sendText').textContent = several ? t('אפשר לחתום בכל סדר. אחרי שכולם יחתמו, המסמך המלא יחכה לך באתר הזה, ב"המסמכים שלי".', 'They can sign in any order. Once everyone has signed, the full document waits for you on this site, under “My documents”.')
    : t('אחרי החתימה המסמך יחכה לך באתר הזה, ב"המסמכים שלי".', 'Once it is signed, the document waits for you on this site, under “My documents”.');
  $('linkText').value = several ? '' : sendLink; $('linkBox').hidden = several;
  const list = $('linkList');
  list.textContent = ''; list.hidden = !several;
  for (const one of entry.who || []) {
    const li = el('li'), name = el('strong', '', one.name), row = el('div', 'row-actions'), link = linkFor(one, entry.id);
    // One button sends. The other ways are behind "more". What was already sent is marked, so nobody is missed.
    const sent = el('span', 'was-sent'), rest = el('div', 'row-actions rest');
    const mark = text => ok => { if (ok) sent.textContent = text; };
    const copy = first => rowButton(t('העתקת הקישור', 'Copy link'), () => copyText(link).then(mark(t('הועתק', 'Copied'))), first, one.name);
    name.dir = 'auto'; rest.hidden = true;
    const more = rowButton(t('עוד', 'More'), () => { rest.hidden = !rest.hidden; more.setAttribute('aria-expanded', String(!rest.hidden)); }, false, one.name);
    more.setAttribute('aria-expanded', 'false');
    row.append(navigator.share ? rowButton(t('שליחה', 'Send'), () => shareLink(link).then(mark(t('נשלח', 'Sent'))), true, one.name) : copy(true), more);
    if (navigator.share) rest.append(copy(false));
    rest.append(rowButton(t('קוד לסריקה', 'QR code'), () => openCode(entry, one), false, one.name),
      rowButton(t('חתימה במכשיר הזה', 'Sign on this device'), () => { closeSend(); location.hash = '#d=' + entry.id + '.' + one.key; }, false, one.name));
    const who = el('div', 'who-sent');
    who.append(name, sent);
    li.append(who, row, rest);
    list.append(li);
  }
  $('ways').hidden = several; $('sendShare').hidden = !navigator.share;
  $('sendCopy').classList.toggle('primary', !navigator.share);
  $('linkNote').hidden = !local;
  $('keepNote').hidden = kept;
  $('until').textContent = several ? t('הקישורים בתוקף עד ', 'The links work until ') + linkEnd(entry) + t(', וכל אחד מהם מיועד לאדם אחד. ', ', and each one is for one person. ')
    : t('הקישור בתוקף עד ', 'The link works until ') + linkEnd(entry) + '. ';
  $('anyone').hidden = locked;
  // A password can be added only while the document is still open here.
  $('passBox').hidden = locked || S.mode === 'home';
  $('sendMore').hidden = several && $('passBox').hidden;
  $('sendMore').textContent = $('passBox').hidden ? t('הצגת הקישור', 'Show the link') : several ? t('הגנה בסיסמה', 'Protect with a password') : t('הצגת הקישור והגנה בסיסמה', 'Show the link, or add a password');
  openSendMore(false);
  $('passNew').value = ''; $('oldNote').hidden = true;
  $('passDone').hidden = !password; $('passShown').textContent = password;
}

function openSendMore(open) {
  $('sendMoreBox').hidden = !open; $('sendMore').setAttribute('aria-expanded', String(open));
}

/* Signing face to face: the link as a code on this screen, scanned with the other person's phone.
   While it is shown the server is asked often whether the document was signed. */
let code = null;      // {entry, one, back, timer, since}: one is the signer the code is for, back is what to return to

function openCode(entry, one) {
  const fromSend = !$('sendSheet').hidden;
  const back = code ? code.back : { send: fromSend, button: document.activeElement, sheetFrom };
  endCode();
  code = { entry, one, back, since: Date.now(), timer: 0 };
  $('codeBox').textContent = '';
  $('codeBox').append(QR.draw(one ? linkFor(one, entry.id) : linkFor(entry)));
  $('codeFor').hidden = !one; $('codeName').textContent = one ? one.name : '';
  $('codePass').hidden = !hasPassword(entry);
  for (const id of ['codeText', 'codeBox', 'codeCare']) $(id).hidden = false;
  $('codeOpen').hidden = $('codeNext').hidden = true;
  $('codeTitle').textContent = t('סורקים וחותמים', 'Scan and sign');
  codeSays('pending', t('ממתין לחתימה. המסך יתעדכן לבד, לפעמים רק אחרי כדקה.', 'Waiting for the signature. This screen updates by itself, sometimes only after about a minute.'));
  $('sendSheet').hidden = true; $('codeSheet').hidden = false;
  const panel = $('codeSheet').querySelector('.panel');
  panel.scrollTop = 0; panel.setAttribute('aria-describedby', 'codeText');
  shield();
  moveFocus(panel);
  watchCode();
}
// name: whose signature came in, in an element of its own so that two writing directions do not mix.
function codeSays(state, text, name, rest) {
  $('codeState').dataset.state = state; $('codeState').textContent = text;
  if (name) $('codeState').append(el('bdi', '', name), rest);
}
function endCode() { if (code) clearTimeout(code.timer); code = null; }

// Asks again every 3 seconds, and less often when it takes long. Nothing is asked while the page is hidden.
async function watchCode() {
  const now = code;
  if (!now) return;
  clearTimeout(now.timer);
  if (document.hidden) return;
  const st = await sentState(now.entry);
  if (code !== now || showCode(st)) return;
  const waited = Date.now() - now.since;
  clearTimeout(now.timer);
  now.timer = setTimeout(watchCode, waited < 5 * 60000 ? 3000 : waited < 20 * 60000 ? 10000 : 30000);
}

// Shows what came back; true when there is nothing more to wait for.
function showCode(st) {
  const { entry, one } = code, parts = entry.parts || [], all = st === 'signed' || st === 'ready';
  if (st === 'error') { codeSays('error', t('אין חיבור לשרת. מנסה שוב…', 'Cannot reach the server. Trying again…')); return false; }
  const mine = one && st === 'pending' && parts[entry.who.indexOf(one)];
  if (!all && !mine && (st === 'pending' || st === 'checking')) {
    if ($('codeState').dataset.state === 'error') codeSays('pending', t('ממתין לחתימה.', 'Waiting for the signature.'));
    return false;
  }
  const next = mine ? entry.who.find((_, i) => !parts[i]) : null;
  const text = st === 'signed' ? t('המסמך נחתם.', 'The document has been signed.') : st === 'ready' ? t('כולם חתמו על המסמך.', 'Everyone has signed the document.')
    : mine ? t('נוספה חתימה: ', 'New signature: ')
      : st === 'declined' ? t('הגיע סירוב לחתום. הפרטים ב"המסמכים שלי".', 'Someone declined to sign. The details are under “My documents”.')
        : t('הקישור כבר לא בתוקף.', 'This link no longer works.');
  $('codeTitle').textContent = all || mine ? t('נחתם', 'Signed') : t('הקוד כבר לא פעיל', 'This code no longer works');
  for (const id of ['codeText', 'codeBox', 'codeCare', 'codePass']) $(id).hidden = true;
  $('codeOpen').hidden = !all;
  $('codeNext').hidden = !next;
  if (next) { $('codeNext').textContent = t('הקוד של ', 'Code for ') + next.name; code.next = next; }
  $('codeFor').hidden = true;
  if (mine) codeSays('signed', text, one.name, ' (' + parts.filter(Boolean).length + t(' מתוך ', ' of ') + entry.who.length + ')');
  else codeSays(all ? 'signed' : 'over', text);
  code.over = all || (!mine && st !== 'pending');
  const panel = $('codeSheet').querySelector('.panel');
  panel.setAttribute('aria-describedby', 'codeState');
  moveFocus(panel);
  say($('codeState').textContent);
  return true;
}

// Back to where the code was opened from. A finished document has nothing left to send, so then it is the list.
function closeCode() {
  const { back, over } = code;
  endCode();
  $('codeSheet').hidden = true;
  sheetFrom = back.sheetFrom;
  if (back.send && !over) { $('sendSheet').hidden = false; shield(); moveFocus(back.button); return; }
  sendEntry = null; $('passShown').textContent = '';
  shield();
  if (S.mode !== 'home') { restart(); toList(); return; }
  renderSent();
  moveFocus(() => (back.button.isConnected && !back.button.closest('[hidden]') ? back.button : $('sentRefresh')));
}
function openSigned() {
  const { entry } = code;
  code.over = true;
  closeCode();
  (entry.who ? finishShared : collect)(entry);
}

// With a password, a new link is made and the one without is cancelled.
async function makeLink(password) {
  const before = password ? sendEntry : null, several = S.who.length > 1;
  // The signatures of several people are put together here later, so this browser has to remember the document.
  if (several && !saveSent(loadSent())) { toast(t('הדפדפן הזה לא שומר נתונים, ולכן אי אפשר לאסוף בו חתימות של כמה אנשים. אפשר לנסות בחלון רגיל, לא פרטי.', 'This browser does not keep data, so it cannot collect several people’s signatures. Try a regular window, not a private one.')); return; }
  busy(t('מצפין ומעלה את המסמך…', 'Encrypting and uploading the document…'));
  try {
    const pdf = await makePrepared();
    if (pdf.length > MAX_PDF_BYTES) { toast(t('המסמך גדול מדי לשליחה בקישור (עד 10MB).', 'The document is too large to send as a link (10 MB at most).')); return; }
    const keys = (several ? S.who : ['']).map(() => crypto.getRandomValues(new Uint8Array(32))), key = keys[0];
    const owner = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const opening = await Promise.all(keys.map(k => (password ? passwordKey(k, password) : k)));      // what each link opens with
    const tokens = await Promise.all(opening.map(signerToken)), linkTokens = password ? await Promise.all(keys.map(signerToken)) : null, many = several ? 's' : '';
    const access = { ['X-Signer-Token' + many]: tokens.join(), 'X-Owner-Token': owner };
    if (password) access['X-Link-Token' + many] = linkTokens.join();
    // For the anonymous counters only: made from photos, or the same document again, now with a password.
    if (P.pages.length) access['X-Made-From'] = 'photos';
    if (S.note) access['X-Message'] = '1';
    access['X-Days'] = String(S.days);
    if (before) access['X-Replaces'] = '1';
    const fileKey = several ? crypto.getRandomValues(new Uint8Array(32)) : opening[0];
    let file = await sealFile(fileKey, pdf, baseName(S.name) + '.pdf');
    if (several) file = await shareKey(fileKey, opening, file);
    const res = await api('POST', '', null, file, access);
    if (res.status === 429) { toast(t('נשלחו יותר מדי מסמכים בזמן קצר. מנסים שוב בעוד דקה.', 'Too many documents were sent in a short time. Try again in a minute.')); return; }
    if (!res.ok) throw new Error('upload refused: ' + res.status);
    const made = await res.json(), entry = { id: made.id, key: b64u(key), owner, name: baseName(S.name), at: Date.now(), until: made.expires };
    // The password itself is not kept. What it was turned into is, to open the signed copy later.
    if (password || several) entry.fileKey = b64u(fileKey);
    if (several) { entry.who = S.who.map((name, i) => ({ name, key: b64u(keys[i]) })); if (password) entry.pass = 1; }
    const kept = saveSent([entry].concat(loadSent()));
    showLinks(entry, password, kept);
    if (!before) { openSheet('sendSheet'); return; }
    moveFocus($('passDone'));
    busy(t('מבטל את הקישור הקודם…', 'Cancelling the earlier link…'));
    if (await removeFromServer(before, false, true)) { dropSent(before.id); say(t('הקישור מוגן עכשיו בסיסמה.', 'The link now has a password.')); }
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
    let times = null, bytes, seal = '';
    if (S.link) {
      const res = await api('GET', S.link.id + '/times', S.link.token, null, { ...S.link.extra, ...(S.link.opened && { 'X-Opened': S.link.opened }) });
      if (res.ok) times = await res.json();
      else if (res.status !== 404 && res.status !== 410) throw new Error('no times: ' + res.status);
    }
    const job = ownJob(), shared = S.part !== null;
    try { bytes = await makeSigned(times, job); } catch (e) {
      if (!times) throw e;
      // Signing matters more than the certificate: without it the document is still signed and sent.
      console.error(e);
      times = null;
      bytes = await makeSigned(null, job);
    }
    const name = baseName(S.name) + (shared ? ' - ' + S.who[S.part].replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') : '') + t(' - חתום.pdf', ' - signed.pdf');
    if (S.link) {
      // One of several signers sends only the signature and the details; the sender puts them together.
      const sent = shared ? partOf(job) : bytes;
      const res = await api('POST', S.link.id + '/signed', S.link.token, await sealFile(S.link.key, sent, shared ? 'part' : name), { ...S.link.extra, ...(times && { 'X-Times': times.times, 'X-Fingerprint': await Seal.fingerprint(bytes) }) });
      if (res.status === 410) { restart(await declined(res) ? DECLINED : shared ? USED : t('המסמך הזה כבר נחתם.', 'This document has already been signed.')); return; }
      if (!res.ok) { toast(t('המסמך החתום לא נשלח. בודקים את החיבור ולוחצים שוב על "אישור ושליחה".', 'The signed document was not sent. Check your connection and press “Confirm and send” again.')); return; }
      if (times) {
        // The document has been sent by now, so nothing here may look like a failure to send.
        try {
          const whole = await Seal.attach(bytes, (await res.json()).seal || '');
          if (whole) { bytes = whole; seal = 'ok'; }
        } catch (e) { console.error(e); }
      }
    }
    S.out = { bytes, name }; S.seal = seal; S.filled = job.filled;
    if (!S.link) tally('self');
    const doc = await pdfjsLib.getDocument(docParams(bytes)).promise;
    if (S.doc) S.doc.destroy();
    S.doc = doc; S.mode = 'done';
    await buildPages(doc);
    drawSpots();
    if (S.link) { window.scrollTo(0, 0); moveFocus($('sentOkTitle')); }
    else { scrollToSpot(signSpots()[0]); moveFocus($('hint')); }
  } catch (e) {
    console.error(e);
    toast(S.link ? t('לא הצלחתי לשלוח את המסמך החתום. בודקים את החיבור ומנסים שוב.', 'The signed document could not be sent. Check your connection and try again.') : t('לא הצלחתי להוסיף את החתימה למסמך.', 'The signature could not be added to the document.'));
  } finally {
    busy('');
  }
}

/* The signer may say no. The answer goes back encrypted, like a signature, and ends the document for everyone. */
const DECLINED = t('על המסמך הזה כבר אי אפשר לחתום, כי נשלח סירוב לחתום עליו.', 'This document can no longer be signed, because someone declined to sign it.');
const declined = async res => (await res.json()).state === 'declined';
function openNo() {
  $('noText').textContent = t('השולח יראה את הסירוב ברשימת המסמכים שלו, והמסמך יימחק מהשרת. אי אפשר לבטל סירוב אחרי ששולחים אותו.', 'The sender will see this in their list of documents, and the document will be deleted from the server. It cannot be undone once sent.')
    + (S.part !== null ? t(' הסירוב מבטל את המסמך אצל כל החותמים, גם אם חלקם כבר חתמו.', ' It cancels the document for all the signers, even if some have already signed.') : '');
  $('noWhy').value = '';
  openSheet('noSheet');
}
function closeNo() { closeSheet('noSheet'); }
async function sendNo() {
  const link = S.link;
  busy(t('שולח את הסירוב…', 'Sending your answer…'));
  try {
    const why = new TextEncoder().encode(JSON.stringify({ v: 1, why: cleanText($('noWhy').value, MAX_REASON) }));
    const res = await api('POST', link.id + '/decline', link.token, await sealFile(link.key, why, 'answer'), link.extra);
    let end = '';
    if (res.ok) end = t('הסירוב נשלח, והמסמך נמחק מהשרת. השולח יראה את התשובה ברשימת המסמכים שלו.', 'Your answer was sent and the document was deleted from the server. The sender will see it in their list of documents.');
    else if (res.status === 410) end = await declined(res) ? DECLINED : S.part !== null ? USED : t('המסמך הזה כבר נחתם.', 'This document has already been signed.');
    else if (res.status === 404) end = t('הקישור כבר לא בתוקף, ולכן הסירוב לא נשלח.', 'This link is no longer valid, so your answer was not sent.');
    else throw new Error('not taken: ' + res.status);
    $('noSheet').hidden = true; shield();
    restart(end);
  } catch (e) {
    console.error(e);
    toast(t('הסירוב לא נשלח. בודקים את החיבור ומנסים שוב.', 'Your answer was not sent. Check your connection and try again.'));
  } finally {
    busy('');
  }
}
// The sender reads the answer once, and it stays in this browser's list: {by, why}.
async function readNo(entry, by) {
  const res = await api('GET', entry.id + '/decline', entry.owner);
  if (!res.ok) throw new Error('no answer: ' + res.status);
  let why = '';
  try { why = cleanText(JSON.parse(new TextDecoder().decode((await unseal(unb64u(entry.fileKey || entry.key), new Uint8Array(await res.arrayBuffer()))).bytes)).why, MAX_REASON); }
  catch (e) { console.error(e); }      // the answer counts even when its reason cannot be read
  entry.no = { by: entry.who && entry.who[by] ? entry.who[by].name : '', why };
  updateSent(entry.id, { no: entry.no });
}

const USED = t('מהקישור הזה כבר חתמו.', 'This link has already been used to sign.');

// What one of several signers hands in. The values are the words as they were shown to the signer.
// i: the place's number in the document's list, which is the same for everyone.
function partOf(job) {
  const values = job.spots.filter(s => !isSign(s) && s.v).map(s => ({ i: S.spots.indexOf(s), v: showValue(s) }));
  return new TextEncoder().encode(JSON.stringify({ v: 1, sig: { url: job.sig.url, name: job.sig.name || '' }, values }));
}

// Checks a part before it is used, and puts it in its places. Only places of that signer are filled.
async function readPart(data, n, spots, views) {
  const part = JSON.parse(new TextDecoder().decode(data)), sig = part && part.sig;
  if (!sig || typeof sig.url !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(sig.url)) throw new Error('no signature');
  const img = await loadPicture(sig.url);
  const own = { url: sig.url, w: img.width, h: img.height, name: typeof sig.name === 'string' ? sig.name.slice(0, 60) : '' };
  for (const { i, v } of Array.isArray(part.values) ? part.values : []) {
    const s = Number.isInteger(i) && spots[i];
    if (!s || s.n !== n || isSign(s) || typeof v !== 'string' || !v) continue;
    s.v = s.k === 'check' ? 'V' : v.slice(0, 300);
    s.img = valuePicture(s, views[s.p]);
  }
  for (const s of spots) if (isSign(s) && s.n === n) s.sig = own;
  const written = spots.find(s => s.n === n && s.k === 'name' && s.v);
  return { sig: own, wrote: written ? written.v : own.name };
}

// Everyone has signed: the sender's page puts all the signatures into one file, hands it to the server
// for its seal and shows it. From here on it is a signed document like any other.
const TOGETHER = new Error('already put together');      // on an earlier try whose answer was lost
async function joinShared(entry) {
  busy(t('מחבר את החתימות למסמך אחד…', 'Putting the signatures into one document…'));
  let who = '';
  try {
    const key = unb64u(entry.fileKey);
    const get = async path => {
      for (const wait of [0, 2000, 4000]) {      // a new entry can be missed for a moment (see linkWaits)
        if (wait) await sleep(wait);
        const res = await api('GET', entry.id + path, entry.owner);
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
        if (res.status === 410) throw TOGETHER;
        if (res.status !== 404) throw new Error(path + ': ' + res.status);
      }
      throw new Error('missing: ' + path);
    };
    const [sent, ...parts] = await Promise.all(['', ...entry.who.map((_, i) => '/parts/' + i)].map(get));
    const file = await unseal(key, withoutKeys(sent)), lib = await PDFLib.PDFDocument.load(file.bytes, { updateMetadata: false }), spots = readSpots(lib);
    const doc = await pdfjsLib.getDocument(docParams(file.bytes)).promise, views = [];
    for (let i = 1; i <= doc.numPages; i++) views.push((await doc.getPage(i)).getViewport({ scale: 1 }));
    doc.destroy();
    await fieldFont();
    const people = [];
    for (const [n, one] of entry.who.entries()) {
      who = one.name;
      people.push({ name: one.name, ...await readPart((await unseal(key, parts[n])).bytes, n, spots, views) });
    }
    who = '';
    let res = await api('GET', entry.id + '/times', entry.owner), times = res.ok ? await res.json() : null, bytes, seal = '';
    if (res.status === 410) throw TOGETHER;
    if (!res.ok && res.status !== 404) throw new Error('no times: ' + res.status);
    const job = { bytes: file.bytes, name: file.name, spots, people, secret: !!entry.pass, who: entry.who.map(one => one.name), part: null };
    try { bytes = await makeSigned(times, job); } catch (e) {
      if (!times) throw e;
      console.error(e);
      times = null;
      bytes = await makeSigned(null, job);
    }
    const name = baseName(file.name) + t(' - חתום.pdf', ' - signed.pdf');
    res = await api('POST', entry.id + '/signed', entry.owner, await sealFile(key, bytes, name), times && { 'X-Times': times.times, 'X-Fingerprint': await Seal.fingerprint(bytes) });
    if (res.status === 410) throw TOGETHER;
    if (!res.ok) throw new Error('not kept: ' + res.status);
    if (times) {
      const whole = await Seal.attach(bytes, (await res.json()).seal || '');
      if (whole) { bytes = whole; seal = 'ok'; }
    }
    return { bytes, name, seal };
  } catch (e) {
    if (e === TOGETHER) return fetchSigned(entry);
    console.error(e);
    toast(who ? t('החתימה שהתקבלה לא תקינה: ', 'The signature that arrived is not valid: ') + who + t('. צריך לבטל ולשלוח את המסמך מחדש.', '. Cancel the document and send it again.')
      : t('לא הצלחתי לחבר את החתימות. בודקים את החיבור ומנסים שוב בעוד דקה.', 'The signatures could not be put together. Check your connection and try again in a minute.'));
    return null;
  } finally {
    busy('');
  }
}

/* ---------- saving and sharing ---------- */

function linkFor(entry, id = entry.id) { return (AT_OLD ? MAIN : location.origin) + location.pathname + '#d=' + id + '.' + entry.key; }
function outFile() { return new File([S.out.bytes], S.out.name, { type: 'application/pdf' }); }
function canShareOut() {
  try { return !!(S.out && navigator.canShare && navigator.canShare({ files: [outFile()] })); }
  catch (e) { return false; }
}

// Someone who signed their own document has now kept it, which was the last step.
function savedOwn() {
  if (S.mode !== 'done' || S.link || S.collect || S.saved) return;
  S.saved = true; updateChrome();
}
async function shareOut() {
  try {
    await navigator.share({ files: [outFile()], text: t('המסמך החתום מצורף.', 'The signed document is attached.') });
    savedOwn();
  } catch (e) {
    if (e && e.name !== 'AbortError') toast(t('השיתוף לא הצליח. אפשר להוריד את הקובץ ולשלוח אותו ידנית.', 'Sharing did not work. You can download the file and send it yourself.'));
  }
}

function downloadOut() { saveFile(S.out.bytes, S.out.name); savedOwn(); }
function saveFile(bytes, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast(t('הקובץ "', 'The file “') + name + t('" ירד למכשיר.', '” was downloaded.'));
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t('הקישור הועתק.', 'Link copied.'));
    return true;
  } catch (e) {
    if ($('sendSheet').hidden) { toast(t('ההעתקה לא הצליחה. אפשר לנסות שוב, או להשתמש בקוד לסריקה.', 'Copying did not work. Try again, or use the QR code.')); return false; }
    // The link is shown, selected, so that it can be copied by hand.
    $('linkText').value = text; $('linkBox').hidden = false;
    openSendMore(true);
    $('linkText').focus(); $('linkText').select();
    toast(t('ההעתקה לא הצליחה. הקישור מסומן למטה, ואפשר להעתיק אותו ידנית.', 'Copying did not work. The link is selected below, so you can copy it yourself.'));
    return false;
  }
}

async function shareLink(link) {
  try {
    const text = sendEntry && hasPassword(sendEntry)
      ? t('נא לחתום על המסמך בקישור הזה. את הסיסמה אשלח בנפרד.', 'Please sign the document at this link. I will send you the password separately.')
      : t('נא לחתום על המסמך בקישור הזה:', 'Please sign the document at this link:');
    await navigator.share({ text, url: link });
    return true;
  } catch (e) {
    return e && e.name !== 'AbortError' ? copyText(link) : false;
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
async function sealFile(key, pdf, name) {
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

// A file for several signers: version 2, how many, and for each one the file's key locked with what
// that person's link opens with, together with the person's number. Then the sealed file.
const LOCK = 12 + 33 + 16;
async function shareKey(fileKey, opening, file) {
  const out = new Uint8Array(2 + opening.length * LOCK + file.length);
  out[0] = 2; out[1] = opening.length;
  for (const [i, key] of opening.entries()) {
    const iv = crypto.getRandomValues(new Uint8Array(12)), plain = new Uint8Array(33);
    plain[0] = i; plain.set(fileKey, 1);
    out.set(iv, 2 + i * LOCK);
    out.set(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(key), plain)), 2 + i * LOCK + 12);
  }
  out.set(file, 2 + opening.length * LOCK);
  return out;
}
const withoutKeys = data => (data[0] === 2 ? data.subarray(2 + data[1] * LOCK) : data);
// Opens what a link leads to: {bytes, name, key, part}. part is null when there is one signer.
async function openShared(key, data) {
  if (data[0] !== 2) return { ...await unseal(key, data), key, part: null };
  const secret = await aesKey(key);
  for (let i = 0; i < data[1]; i++) {
    const at = 2 + i * LOCK;
    let plain;
    try { plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(at, at + 12) }, secret, data.subarray(at + 12, at + LOCK))); } catch (e) { continue; }
    const fileKey = plain.slice(1);
    return { ...await unseal(fileKey, withoutKeys(data)), key: fileKey, part: plain[0] };
  }
  throw new Error('no key for this link');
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
// Adds one to an anonymous counter on the server. Only that it happened is sent.
function tally(what) { fetch('/api/count/' + what, { method: 'POST', keepalive: true }).catch(() => {}); }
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
// A document that is not finished keeps its place whatever the length: the list holds the only key to it.
function saveSent(list) {
  let over = 0;
  list = list.filter(e => !e.done || ++over <= 30);
  try { localStorage.setItem(SENT_KEY, JSON.stringify(list)); return true; }
  catch (e) { return false; }
}
function updateSent(id, change) {
  const list = loadSent(), entry = list.find(e => e.id === id);
  if (entry) { Object.assign(entry, change); saveSent(list); }
}
function dropSent(id) { saveSent(loadSent().filter(e => e.id !== id)); }

const SENT_LABEL = {
  ready: t('כולם חתמו', 'Everyone signed'), expired: t('לא כולם חתמו בזמן', 'Not everyone signed in time'),
  pending: t('ממתין לחתימה', 'Waiting for signature'), signed: t('נחתם', 'Signed'), done: t('הושלם', 'Completed'), gone: t('לא זמין עוד', 'No longer available'), error: t('אין חיבור לשרת', 'Cannot reach the server'),
  checking: t('בודק…', 'Checking…'), declined: t('סירוב לחתום', 'Declined'),
};
const SETTLE_MS = 3 * 60 * 1000;   // how long a "not found" answer must repeat before it is believed

// The server's storage takes up to a minute or so to show a change everywhere, so right after a
// document is created or signed it can wrongly answer "not found". Removing the entry at that
// moment would throw away the only key to the signed copy, so "not found" is believed only once
// it has been repeated for SETTLE_MS.
async function sentState(entry) {
  if (entry.done) return 'done';
  if (entry.no) return 'declined';
  try {
    const res = await api('GET', entry.id + '/status', entry.owner);
    if (!res.ok) return 'error';
    const { state, parts, by } = await res.json();
    if (Array.isArray(parts)) entry.parts = parts;      // who has signed so far
    const now = Date.now();
    if (state !== 'gone') {
      if (entry.goneAt) updateSent(entry.id, { goneAt: 0 });
      if (state === 'declined') await readNo(entry, by);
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

let sentTimer = 0, sentAll = false;      // sentAll: the whole list is shown, not only its first rows
const lastState = new Map();             // what was last known about each document
const SHOWN_ROWS = 10, WAITS = new Set(['signed', 'ready', 'declined', 'expired']), WAITS_OR_PENDING = new Set([...WAITS, 'pending']);      // WAITS: something for the sender to do
const KEPT_ASK = t('שמרת את הקובץ?', 'Did you save the file?');
const KEPT_WHY = t('אחרי האישור העותק נמחק מהשרת, ואי אפשר להוריד אותו שוב.', 'Once you confirm, the copy on the server is deleted and cannot be downloaded again.');
// Deleting stands apart from downloading and answers only after a moment, so an impatient second press on
// "Download" never lands on it.
let keptAt = 0;
const tooSoon = () => Date.now() - keptAt < 1500;
const KEPT_YES = t('כן, למחוק מהשרת', 'Yes, delete it from the server');

// What waits for the sender comes first, then what waits for a signer, then what is over. Only the view is ordered.
// While the keyboard is inside the list nothing moves.
function arrangeSent() {
  const ul = $('sentList'), list = loadSent(), rank = e => { const st = lastState.get(e.id); return e.done || st === 'gone' ? 2 : WAITS.has(st) ? 0 : 1; };
  const ids = list.map((e, i) => [rank(e), i, e.id]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]), rows = new Map([...ul.children].map(li => [li.dataset.id, li]));
  if (!ul.contains(document.activeElement)) ids.forEach((id, i) => { const li = rows.get(id); if (li && ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null); });
  let over = 0;
  [...ul.children].forEach((li, i) => {
    const extra = i >= SHOWN_ROWS && !WAITS.has(lastState.get(li.dataset.id)) && !li.contains(document.activeElement);
    if (extra) over++;
    li.hidden = extra && !sentAll;
  });
  const waiting = list.filter(e => rank(e) === 0).length;      // next to the name of the place, also on the home page
  $('myCount').hidden = !waiting; $('myCount').textContent = waiting || '';
  $('myCountText').textContent = !waiting ? '' : waiting === 1 ? t(', מסמך אחד מחכה לך', ', 1 document waits for you') : ', ' + waiting + t(' מסמכים מחכים לך', ' documents wait for you');
  $('sentMoreRows').hidden = !over; $('sentMoreRows').setAttribute('aria-expanded', String(sentAll));
  $('sentMoreRows').textContent = sentAll ? t('הצגת פחות', 'Show fewer') : over === 1 ? t('הצגת מסמך נוסף', 'Show 1 more') : t('הצגת עוד ', 'Show ') + over + t(' מסמכים', ' more');
}

function renderSent() {
  const list = loadSent(), ul = $('sentList');
  $('sent').hidden = $('sentRefresh').hidden = !list.length; $('myEmpty').hidden = !!list.length;
  showPlaces();
  clearTimeout(sentTimer);
  // While a document waits for a signature, look again as long as this screen is open: often in the first hour, then every minute.
  const open = list.filter(e => !e.done && !e.no && !/^(signed|ready)$/.test(lastState.get(e.id)));
  if (open.length) {
    sentTimer = setTimeout(() => { if (S.mode === 'home' && !document.hidden) renderSent(); }, open.some(e => Date.now() - e.at < 3600000) ? 15000 : 60000);
  }
  const ids = new Set(list.map(e => e.id));
  for (const li of [...ul.children]) {
    if (ids.has(li.dataset.id)) continue;
    if (li.contains(document.activeElement)) moveFocus(() => ul.querySelector('button') || $('sentNew'));
    li.remove();
  }
  const asked = list.map(entry => {
    let li = [...ul.children].find(n => n.dataset.id === entry.id);
    if (!li) {
      li = el('li');
      li.dataset.id = entry.id;
      const info = el('div', 'info');
      info.append(el('strong', '', entry.name || t('מסמך', 'Document')), el('span', 'when', new Date(entry.at).toLocaleDateString(t('he-IL', 'en-GB')) + (hasPassword(entry) ? t(' · מוגן בסיסמה', ' · Password') : '')));
      info.append(el('span', 'when until'));
      if (entry.who) info.append(el('ul', 'people'));
      li.append(info, el('span', 'state', SENT_LABEL.checking), el('div', 'answer'), el('div', 'row-actions'));
      li.querySelector('.answer').hidden = true;
    }
    if (!li.isConnected) ul.append(li);
    return sentState(entry).then(st => {
      // The server could not be asked, or its answer is not certain yet: what was known stays, with its buttons.
      if ((st === 'error' || st === 'checking') && WAITS_OR_PENDING.has(li.dataset.state)) { const label = li.querySelector('.state'); label.textContent = SENT_LABEL[st]; label.dataset.state = st; li.dataset.stale = '1'; return; }
      lastState.set(entry.id, st); showSentState(li, entry, st);
    });
  });
  arrangeSent();
  Promise.all(asked).then(arrangeSent);
}

function showSentState(li, entry, st) {
  const parts = entry.who && (st === 'pending' || st === 'expired') ? entry.who.map((_, i) => !!(entry.parts && entry.parts[i])) : [];
  const kept = !!entry.saved && (st === 'signed' || st === 'ready');      // downloaded, and still on the server
  if ((!li.dataset.stale && li.dataset.state === st && (li.dataset.parts || '') === parts.join() && (li.dataset.kept || '') === String(kept)) || !li.isConnected) return;
  const before = li.dataset.state; li.dataset.kept = String(kept); delete li.dataset.stale;
  const seen = (li.dataset.parts || '').split(',');
  if (li.dataset.state) for (const [i, yes] of parts.entries()) if (yes && seen[i] === 'false') say(t('נוספה חתימה: ', 'New signature: ') + entry.who[i].name);
  li.dataset.parts = parts.join();
  if (entry.who) {
    const people = li.querySelector('.people');
    people.textContent = '';
    parts.forEach((yes, i) => {
      const one = el('li', yes ? 'yes' : ''), name = el('bdi', '', entry.who[i].name);
      one.append(name, ': ' + (yes ? t('נחתם', 'signed') : t('ממתין לחתימה', 'waiting')));
      people.append(one);
    });
    people.hidden = !parts.length;
  }
  const until = li.querySelector('.until'), answer = li.querySelector('.answer');
  until.textContent = st === 'pending' ? t('הקישור בתוקף עד ', 'The link works until ') + linkEnd(entry) : ''; until.hidden = !until.textContent;
  answer.textContent = ''; answer.hidden = st !== 'declined' && !kept;
  const newly = kept && li.dataset.asked !== '1'; li.dataset.asked = kept ? '1' : '';
  if (kept) { answer.append(el('p', 'ask', KEPT_ASK), el('p', '', KEPT_WHY)); answer.firstChild.tabIndex = -1; }
  if (st === 'declined') {
    const line = (label, text) => { const p = el('p'), said = el('bdi', '', text); p.append(el('strong', '', label), ' ', said); answer.append(p); };
    if (entry.no.by) line(t('הסירוב הגיע מ:', 'Declined by:'), entry.no.by);
    if (entry.no.why) line(t('הסיבה שנכתבה:', 'Reason given:'), entry.no.why); else answer.append(el('p', '', t('לא נכתבה סיבה.', 'No reason was given.')));
  }
  const held = li.contains(document.activeElement);
  const state = li.querySelector('.state'), actions = li.querySelector('.row-actions'), name = entry.name || t('מסמך', 'Document');
  if (before && before !== st && st === 'signed' && !kept) say(t('המסמך ', 'The document ') + name + t(' נחתם.', ' has been signed.'));
  if (li.dataset.state && st === 'declined') say(t('הגיע סירוב לחתום על המסמך ', 'Someone declined to sign the document ') + name);
  li.dataset.state = st;
  if (st === 'ready' && before !== st && !kept) say(t('כולם חתמו על המסמך ', 'Everyone has signed the document ') + name);
  state.textContent = st === 'pending' && entry.who ? parts.filter(Boolean).length + t(' מתוך ', ' of ') + parts.length + t(' חתמו', ' signed') : SENT_LABEL[st] || st;
  state.dataset.state = st;
  actions.textContent = '';
  const view = () => (st === 'ready' ? finishShared : collect)(entry), load = () => downloadSigned(entry, st === 'ready');
  const look = () => viewWaiting(entry);
  if (kept) actions.append(rowButton(t('הורדה שוב', 'Download again'), load, false, name), rowButton(t('צפייה', 'View'), view, false, name), rowButton(KEPT_YES, () => finishKept(entry), false, name));
  else if (st === 'signed' || st === 'ready') actions.append(rowButton(t('הורדה', 'Download'), load, true, name), rowButton(t('צפייה', 'View'), view, false, name));
  if (st === 'expired') actions.append(rowButton(t('צפייה', 'View'), look, false, name), rowButton(t('מחיקה', 'Delete'), () => askCancel(entry), false, name));
  if (st === 'pending') actions.append(rowButton(t('צפייה', 'View'), look, false, name), rowButton(t('שליחה שוב', 'Send again'), () => { showLinks(entry, '', true); openSheet('sendSheet'); }, false, name), rowButton(t('ביטול', 'Cancel'), () => askCancel(entry), false, name));
  if (st === 'declined') actions.append(rowButton(t('הסרה מהרשימה', 'Remove from list'), () => forgetDeclined(entry), false, name));
  if (st === 'done' || st === 'gone') actions.append(rowButton(t('הסרה מהרשימה', 'Remove from list'), () => { dropSent(entry.id); renderSent(); }, false, name));
  if (held) moveFocus((newly && answer.firstChild) || actions.querySelector('button') || $('sentRefresh'));
}

// The sender takes a document back: it is removed from the server and its link stops working.
// Deletes a document from the server; true only when it is known to be gone. Right after a document
// is created the storage can wrongly answer "not found" (see sentState), so for a new one that
// answer is retried and never taken as proof: the entry holds the only code that can delete it.
let removeWaits = [0, 2000, 3000, 5000, 10000, 10000, 15000];
// A signed copy may also be new, whenever its link was made: there the answer counts once it repeats.
// replaced: a new link took its place, so the counters do not take it for a cancelled document.
async function removeFromServer(entry, signedCopy, replaced) {
  const fresh = Date.now() - entry.at < SETTLE_MS;
  try {
    for (const wait of removeWaits) {
      if (wait) await sleep(wait);
      const res = await api('DELETE', entry.id, entry.owner, null, replaced ? { 'X-Replaced': '1' } : null);
      if (res.ok) return true;
      if (res.status !== 404) return false;
      if (!fresh && !signedCopy) return true;
    }
    return !!signedCopy;
  } catch (e) { console.error(e); }
  return false;
}

function askCancel(entry) {
  const some = entry.parts && entry.parts.includes(true), name = entry.name || t('מסמך', 'Document');
  if (lastState.get(entry.id) === 'expired') {
    ask(t('למחוק את המסמך?', 'Delete this document?'), name + t(': המסמך והחתימות שהתקבלו יימחקו מהשרת. אי אפשר לשחזר אותם.', ': the document and the signatures already given will be deleted from the server. They cannot be restored.'), t('כן, למחוק', 'Yes, delete it'), t('להשאיר', 'Keep it'), () => cancelSent(entry));
    return;
  }
  ask(t('לבטל את המסמך?', 'Cancel this document?'), name + t(': הקישור יפסיק לעבוד, והמסמך יימחק מהשרת', ': the link will stop working, and the document will be deleted from the server') + (some ? t(' עם החתימות שכבר התקבלו', ', along with the signatures already given') : '') + t('. אי אפשר לשחזר אותו.', '. It cannot be restored.'),
    t('כן, לבטל', 'Yes, cancel it'), t('להשאיר', 'Keep it'), () => cancelSent(entry));
}
const given = entry => (entry.parts || []).filter(Boolean).length;
async function cancelSent(entry) {
  let gone = false;
  const had = given(entry);
  busy(t('מוחק את המסמך מהשרת…', 'Deleting the document from the server…'));
  try {
    // It may have been signed since the list was drawn. A signature is never thrown away without saying so.
    const now = await sentState(entry);
    if (now === 'signed' || now === 'ready') { toast(t('המסמך נחתם בינתיים, ולכן הוא לא נמחק. הוא מחכה לך ברשימה.', 'The document has been signed in the meantime, so it was not deleted. It waits for you in the list.')); return; }
    if (now === 'declined') return;
    if (given(entry) > had) { busy(''); askCancel(entry); return; }
    if (await removeFromServer(entry)) { gone = true; dropSent(entry.id); toast(t('המסמך נמחק מהשרת והקישור בוטל.', 'The document was deleted from the server and the link no longer works.')); }
    else toast(t('לא הצלחתי למחוק את המסמך. בודקים את החיבור ומנסים שוב.', 'The document could not be deleted. Check your connection and try again.'));
  } finally {
    busy('');
    renderSent();
    if (gone) moveFocus(placeTitle());
  }
}

// The answer of someone who declined is deleted from the server together with its place in the list.
async function forgetDeclined(entry) {
  busy(t('מסיר מהרשימה…', 'Removing from the list…'));
  try {
    if (await removeFromServer(entry)) dropSent(entry.id);
    else toast(t('לא הצלחתי למחוק את הסירוב מהשרת. בודקים את החיבור ומנסים שוב.', 'The answer could not be deleted from the server. Check your connection and try again.'));
  } finally {
    busy('');
    renderSent();
  }
}

/* The signed copy: {bytes, name, seal}, or null after saying what went wrong. It stays on the server until the
   sender confirms it was saved. The last one is remembered while the page is open, so downloading it again is at once. */
let lastSigned = null;      // {id, file}
async function signedCopy(entry, join) {
  if (!libsReady()) return null;
  if (lastSigned && lastSigned.id === entry.id) return lastSigned.file;
  const file = await (join ? joinShared : fetchSigned)(entry);
  if (file) lastSigned = { id: entry.id, file };
  return file;
}
async function fetchSigned(entry) {
  busy(t('מוריד את המסמך החתום…', 'Downloading the signed document…'));
  try {
    let res;
    for (const wait of [0, 2000, 4000]) {      // a new entry can be missed for a moment (see linkWaits)
      if (wait) await sleep(wait);
      res = await api('GET', entry.id + '/signed', entry.owner);
      if (res.status !== 404) break;
    }
    if (!res.ok) { toast(t('המסמך החתום לא נמצא בשרת. אפשר לנסות שוב בעוד דקה.', 'The signed document was not found on the server. Try again in a minute.')); renderSent(); return null; }
    const file = await unseal(unb64u(entry.fileKey || entry.key), new Uint8Array(await res.arrayBuffer()));
    // The seal belongs to exactly this file, or it is worth nothing and is left out.
    const given = res.headers.get('X-Seal');
    let whole = null, seal = '';
    if (given) {
      try { whole = await Seal.attach(file.bytes, given); seal = whole ? 'ok' : 'bad'; } catch (e) { console.error(e); }
    }
    return { bytes: whole || file.bytes, name: file.name, seal };
  } catch (e) {
    console.error(e);
    toast(t('לא הצלחתי לפתוח את המסמך החתום.', 'The signed document could not be opened.'));
    return null;
  } finally {
    busy('');
  }
}

// Opens the signed copy on the page. finishShared is the same for a document everyone has just signed.
async function collect(entry) { await viewSigned(entry, await signedCopy(entry)); }
async function finishShared(entry) { await viewSigned(entry, await signedCopy(entry, true)); }
async function viewSigned(entry, file) {
  if (!file) return;
  busy(t('פותח את המסמך…', 'Opening the document…'));
  try { await showDocument(file.bytes, file.name, { collect: entry, seal: file.seal }); if (entry.saved) { S.saved = true; updateChrome(); } }
  catch (e) { console.error(e); toast(t('לא הצלחתי לפתוח את המסמך החתום.', 'The signed document could not be opened.')); }
  finally { busy(''); }
}

// The sender looks at a document that still waits. The server does not take this for the signer opening it.
async function viewWaiting(entry) {
  if (!libsReady()) return;
  busy(t('פותח את המסמך…', 'Opening the document…'));
  try {
    let res;
    for (const wait of [0, 2000, 4000]) {      // a new entry can be missed for a moment (see linkWaits)
      if (wait) await sleep(wait);
      res = await api('GET', entry.id, entry.owner);
      if (res.status !== 404) break;
    }
    // Signed, declined or taken back since the list was drawn: the list says which.
    if (res.status === 410 || res.status === 404) { toast(t('המסמך כבר לא ממתין לחתימה. הרשימה מתעדכנת.', 'The document is no longer waiting for a signature. The list is being updated.')); renderSent(); return; }
    if (!res.ok) throw new Error('not opened: ' + res.status);
    const data = new Uint8Array(await res.arrayBuffer());
    const file = await unseal(unb64u(entry.fileKey || entry.key), entry.who ? withoutKeys(data) : data);
    await showDocument(file.bytes, file.name, { watch: entry });
  } catch (e) {
    console.error(e);
    toast(t('לא הצלחתי לפתוח את המסמך. בודקים את החיבור ומנסים שוב.', 'The document could not be opened. Check your connection and try again.'));
  } finally {
    busy('');
  }
}

// Straight from the list. A copy whose seal is wrong is shown with the warning, never just saved.
async function downloadSigned(entry, join) {
  const file = await signedCopy(entry, join);
  if (!file) return;
  if (file.seal === 'bad') { await viewSigned(entry, file); return; }
  saveFile(file.bytes, file.name);
  markKept(entry);
  renderSent();
}
function markKept(entry) { keptAt = Date.now(); entry.saved = true; updateSent(entry.id, { saved: true }); }
// The sender has the file: the copy on the server goes, and the document is finished.
async function finishKept(entry) {
  if (tooSoon()) return;
  if (await deleteSigned(entry)) say(t('העותק שבשרת נמחק. המסמך החתום נמצא רק אצלך.', 'The copy on the server was deleted. The signed document is now only with you.'));
  renderSent();
}

// Saves the signed copy on this device. The copy on the server is removed only after the sender
// confirms the file arrived, because the page cannot tell whether a download succeeded.
function collectOut() {
  downloadOut();
  S.saved = true; markKept(S.collect);
  updateChrome();
  moveFocus($('hint'));      // the question, not one of its answers
}

async function removeCollected() {
  if (!S.collect || S.collect.done || tooSoon()) return;
  await deleteSigned(S.collect);
  updateChrome();
}
async function deleteSigned(entry) {
  busy(t('מוחק את העותק מהשרת…', 'Deleting the copy from the server…'));
  try {
    if (!await removeFromServer(entry, true)) throw new Error('not deleted');
    entry.done = true;
    updateSent(entry.id, { done: true });
    lastSigned = null;
    return true;
  } catch (e) {
    toast(t('לא הצלחתי למחוק כרגע. אפשר לנסות שוב, והעותק יימחק מעצמו, לכל היותר שבוע אחרי סוף התוקף של הקישור.', 'It could not be deleted right now. You can try again, and the copy will be deleted by itself, a week after the link’s time limit at most.'));
    return false;
  } finally {
    busy('');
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
    if (res.status === 410 && await declined(res)) { restart(DECLINED); return; }
    if (res.status === 410) {
      const mine = loadSent().find(e => e.id === id && !e.done);
      if (mine && !mine.who) await collect(mine); else restart(mine ? USED : t('המסמך הזה כבר נחתם.', 'This document has already been signed.'));
      return;
    }
    if (res.status === 403) { askPassword(id, key, token); return; }
    if (!res.ok) { restart(t('הקישור כבר לא בתוקף. ייתכן שהמסמך נחתם, בוטל, או שהתוקף נגמר. אם הקישור נוצר ממש עכשיו, מנסים שוב בעוד דקה.', 'This link is no longer valid. The document may have been signed or cancelled, or the link’s time limit has passed. If the link was created just now, try again in a minute.')); return; }
    const file = await openShared(key, new Uint8Array(await res.arrayBuffer()));
    await showDocument(file.bytes, file.name, { link: { id, key: file.key, part: file.part, token, opened: res.headers.get('X-Opened') } });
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
      const file = await openShared(fileKey, new Uint8Array(await res.arrayBuffer()));
      closePassword();
      await showDocument(file.bytes, file.name, { link: { id: doc.id, key: file.key, part: file.part, token, extra, opened: res.headers.get('X-Opened') } });
    } else if (res.status === 410) {
      const no = await declined(res);
      closePassword();
      restart(no ? DECLINED : t('המסמך הזה כבר נחתם.', 'This document has already been signed.'));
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

let routed = false;      // the first look at the address is the page opening: nothing moves then
function route() {
  const m = LINK_RE.exec(location.hash);
  if (m) { dropPhotos(); openLink(m[1], m[2]); }
  else if (location.hash.startsWith('#d=')) restart(t('הקישור לא שלם. מעתיקים אותו שוב במלואו ומנסים שוב.', 'The link is incomplete. Copy the whole link and try again.'));
  else if (S.mode === 'home') { if (!location.hash || location.hash === '#my') { const was = here; showPlace(location.hash ? 'my' : 'home'); if (routed && was !== here) moveFocus(placeTitle()); } updateChrome(); renderSent(); }
  // The browser's Back with a document open: the same question as the button on the page.
  else if ((!location.hash || location.hash === '#my') && $('busy').hidden && !SHEETS.some(id => !$(id).hidden)) leave();
}

/* ---------- a document from photos ---------- */

/* Each photo becomes a page: the sheet is found in the photo, straightened and cleaned (scan.js, in a
   worker), all in this browser. What goes into the PDF is always a new picture drawn here, so the place
   and time a phone writes into its photos never reach the document. */
const MAX_PHOTOS = 20, PHOTO_BYTES = 7.5 * 1024 * 1024;     // room is left for signatures and the certificate
const PHOTO_SIDE = 3000, WHOLE_PHOTO = [[0, 0], [1, 0], [1, 1], [0, 1]];
const HAS_CAMERA = matchMedia('(any-pointer: coarse)').matches;
const isPhoto = f => /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name);

const P = {
  pages: [],       // [{file, corners, near, guess, sure, quarters, blob, url, w, h}] corners as parts of the photo; near: the likely ones, when not sure; fitted: see scan.js
  look: 'color',   // color | grey | photo
  name: null,      // the document's name, once it was typed
  run: 0,          // goes up when the photos are put away, so work that is still going on is dropped
  busy: false,     // the waiting screen is up because of the photos
};
function working(text) { P.busy = !!text; busy(text); }

let scanner = null;      // {worker, jobs, next}
function scanJob(px, found, quarters, look) {
  if (!scanner) {
    // from a blob: address, so that it is under this page's security policy (as with the PDF worker below)
    const boot = 'importScripts(' + JSON.stringify(new URL('/scan.js', location.origin).href) + ');';
    const url = URL.createObjectURL(new Blob([boot], { type: 'text/javascript' }));
    const s = scanner = { worker: new Worker(url), jobs: new Map(), next: 1 };
    s.worker.onmessage = e => {
      const job = s.jobs.get(e.data.id); s.jobs.delete(e.data.id);
      if (job) e.data.error ? job.no(new Error(e.data.error)) : job.yes(e.data);
    };
    s.worker.onerror = e => { e.preventDefault(); stopScanner(new Error('scan worker: ' + e.message)); };
  }
  return new Promise((yes, no) => {
    const id = scanner.next++; scanner.jobs.set(id, { yes, no });
    scanner.worker.postMessage({ id, data: px.data.buffer, w: px.width, h: px.height, found, quarters, look }, [px.data.buffer]);
  });
}
function stopScanner(why) {
  if (!scanner) return;
  const { worker, jobs } = scanner; scanner = null; worker.terminate();
  for (const job of jobs.values()) job.no(why || new Error('stopped'));
}

// The photo, the right way up, on a canvas whose long side is at most `side`.
async function photoCanvas(file, side) {
  const url = URL.createObjectURL(file), img = new Image();
  try {
    img.src = url;
    await img.decode();
    const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } catch (e) {
    e.unreadable = true; throw e;
  } finally { URL.revokeObjectURL(url); }
}
async function photoPixels(file) {
  const c = await photoCanvas(file, PHOTO_SIDE), px = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  c.width = c.height = 0;
  return px;
}
const toJpeg = (c, q) => new Promise((yes, no) => c.toBlob(b => (b ? yes(b) : no(new Error('no picture'))), 'image/jpeg', q));

// Works out one page. corners: null to look for the sheet.
async function workPhoto(page, corners) {
  const run = P.run, px = await photoPixels(page.file);
  if (run !== P.run) return;
  const got = await scanJob(px, corners && { corners, sure: page.sure, near: page.near, fitted: page.fitted }, page.quarters, P.look);
  const c = document.createElement('canvas'); c.width = got.w; c.height = got.h;
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(got.data), got.w, got.h), 0, 0);
  const blob = await toJpeg(c, 0.82); c.width = c.height = 0;
  if (run !== P.run) return;
  if (!corners) { page.sure = got.sure; page.near = got.near; page.fitted = got.fitted; page.guess = got.guess; }
  if (page.url) URL.revokeObjectURL(page.url);
  Object.assign(page, { corners: got.corners, blob, w: got.w, h: got.h, url: URL.createObjectURL(blob) });
}

function photoTrouble(e) {
  console.error(e);
  toast(e && e.unreadable
    ? t('לא הצלחתי לפתוח את התמונה. צריך תמונה מסוג JPG או PNG.', 'The photo could not be opened. Use a JPG or PNG picture.')
    : t('לא הצלחתי לעבד את התמונה. אפשר לנסות שוב, או לצלם מחדש.', 'The photo could not be processed. Try again, or take a new one.'));
}

// from: a file input, or what was dropped on the page.
function takeFiles(from) {
  const files = [...from.files];
  if ('value' in from) from.value = '';
  if (!files.length) return;
  const photos = files.filter(isPhoto);
  if (photos.length === files.length) { addPhotos(photos); return; }
  if (S.mode === 'scan' || files.length > 1) { toast(t('אפשר לבחור קובץ PDF אחד, או תמונות בלבד.', 'Choose one PDF file, or photos only.')); return; }
  openFile(files[0]);
}

async function addPhotos(files) {
  if (!libsReady()) return;
  const run = P.run, room = MAX_PHOTOS - P.pages.length, from = P.pages.length, take = files.slice(0, room);
  let trouble = null;
  if (!room) { toast(t('אפשר להוסיף עד 20 עמודים.', 'You can add up to 20 pages.')); return; }
  working(t('מיישר ומנקה את הצילום…', 'Straightening and cleaning the photo…'));
  for (let i = 0; i < take.length; i++) {
    if (take.length > 1) working(t('מיישר ומנקה: עמוד ', 'Straightening and cleaning: page ') + (i + 1) + t(' מתוך ', ' of ') + take.length + '…');
    const page = { file: take[i], corners: null, near: null, fitted: false, guess: null, sure: true, quarters: 0, blob: null, url: '', w: 0, h: 0 };
    try { await workPhoto(page, null); } catch (e) { if (run !== P.run) return; trouble = e; continue; }
    if (run !== P.run) return;
    P.pages.push(page);
  }
  if (run !== P.run) return;
  if (P.pages.length > from) {
    if (S.mode === 'scan') { drawPhotos(); updateChrome(); focusPhoto(from); }
    else showPhotos();
    const unsure = P.pages.slice(from).filter(p => !p.sure).length;
    say((P.pages.length - from === 1 ? t('נוסף עמוד.', 'One page added.') : t('נוספו ', 'Pages added: ') + (P.pages.length - from) + t(' עמודים.', '.'))
      + (unsure ? t(' בחלק מהעמודים קצות הדף לא זוהו בוודאות, וכדאי לסמן את הפינות.', ' On some pages the edges were not found for certain, so mark the corners.') : ''));
  }
  working('');
  if (trouble) photoTrouble(trouble);
  else if (files.length > take.length) toast(t('אפשר להוסיף עד 20 עמודים, ולכן חלק מהתמונות לא נוספו.', 'You can add up to 20 pages, so some of the photos were left out.'));
}

function showPhotos() {
  if (S.doc) { S.doc.destroy(); S.doc = null; }
  if (pageWatcher) pageWatcher.disconnect();
  $('pages').textContent = '';
  Object.assign(S, { bytes: null, name: '', spots: [], who: [], cur: 0, mode: 'scan' });
  $('home').hidden = $('my').hidden = $('work').hidden = true; $('scan').hidden = $('restart').hidden = false;
  $('scanName').value = P.name === null ? t('מסמך סרוק', 'Scanned document') : P.name;
  document.title = TITLE;
  holdBack();
  drawPhotos();
  updateChrome();
  window.scrollTo(0, 0);
  moveFocus($('hint'));
}
function dropPhotos() {
  P.run++;
  for (const p of P.pages) if (p.url) URL.revokeObjectURL(p.url);
  P.pages = []; P.name = null; P.look = 'color'; corner.page = null;
  $('cornerSheet').hidden = true; $('shots').textContent = '';
  stopScanner(); shield();
  if (P.busy) working('');
}

function drawPhotos() {
  const list = $('shots'), n = P.pages.length;
  list.textContent = '';
  for (const b of $('looks').children) b.setAttribute('aria-pressed', String(b.dataset.look === P.look));
  P.pages.forEach((page, i) => {
    const li = el('li', 'shot'), title = el('h2', '', t('עמוד ', 'Page ') + (i + 1) + (n > 1 ? t(' מתוך ', ' of ') + n : '')), img = el('img'), row = el('div', 'shot-actions');
    title.tabIndex = -1;
    img.src = page.url; img.width = page.w; img.height = page.h;
    img.alt = t('תצוגה של עמוד ', 'Preview of page ') + (i + 1);
    const add = (what, text, act, off) => {
      const b = el('button', 'btn small', text);
      b.type = 'button'; b.disabled = !!off; b.dataset.what = what;
      b.setAttribute('aria-label', text + t(', עמוד ', ', page ') + (i + 1));
      b.addEventListener('click', act); row.append(b);
      return b;
    };
    const fix = add('corners', page.sure ? t('תיקון הפינות', 'Fix corners') : t('סימון הפינות', 'Mark corners'), () => openCorners(page));
    if (!page.sure) fix.classList.add('primary');
    add('turn', t('סיבוב', 'Turn'), () => turnPhoto(page));
    if (n > 1) {
      add('up', t('הזזה לפני', 'Move earlier'), () => movePhoto(i, -1), i === 0);
      add('down', t('הזזה אחרי', 'Move later'), () => movePhoto(i, 1), i === n - 1);
    }
    add('remove', t('הסרה', 'Remove'), () => removePhoto(i));
    li.append(title, img);
    if (!page.sure) li.append(el('p', 'warn', t('קצות הדף לא זוהו בוודאות, ולכן התמונה יושרה כמה שאפשר ולא נחתכה. אם רואים רקע מסביב לדף, מסמנים את הפינות.', 'The edges of the page were not found for certain, so the photo was straightened as far as possible and not cropped. If you can see background around the page, mark the corners.')));
    li.append(row); list.append(li);
  });
}
function focusPhoto(i, what) {
  moveFocus(() => {
    const li = $('shots').children[i];
    if (!li) return null;
    if (what) return li.querySelector('[data-what="' + what + '"]:not(:disabled)') || li.querySelector('h2');
    li.style.scrollMarginTop = $('top').offsetHeight + 12 + 'px';      // the page itself comes into view, not only its title
    li.scrollIntoView({ block: 'start' });
    return li.querySelector('h2');
  });
}
function movePhoto(i, by) {
  const [page] = P.pages.splice(i, 1);
  P.pages.splice(i + by, 0, page);
  drawPhotos();
  focusPhoto(i + by, by < 0 ? 'up' : 'down');
  say(t('עכשיו זה עמוד ', 'Now page ') + (i + by + 1) + t(' מתוך ', ' of ') + P.pages.length);
}
function removePhoto(i) {
  const [page] = P.pages.splice(i, 1);
  URL.revokeObjectURL(page.url);
  if (!P.pages.length) { restart(); return; }
  drawPhotos();
  focusPhoto(Math.min(i, P.pages.length - 1));
  say(t('העמוד הוסר.', 'The page was removed.'));
}

// Works pages out again after a change; puts `undo` back if that fails.
async function redoPhotos(pages, undo, what) {
  const run = P.run;
  working(t('מעדכן את התצוגה…', 'Updating the preview…'));
  try {
    for (let i = 0; i < pages.length; i++) {
      if (pages.length > 1) working(t('מעדכן: עמוד ', 'Updating: page ') + (i + 1) + t(' מתוך ', ' of ') + pages.length + '…');
      await workPhoto(pages[i], pages[i].corners);
      if (run !== P.run) return;
    }
  } catch (e) {
    if (run !== P.run) return;
    undo(); photoTrouble(e);
  }
  drawPhotos();
  if (what) focusPhoto(P.pages.indexOf(pages[0]), what);
  working('');
}
function turnPhoto(page) {
  const was = page.quarters;
  page.quarters = (was + 1) % 4;
  redoPhotos([page], () => { page.quarters = was; }, 'turn');
}
async function setLook(look) {
  if (look === P.look) return;
  const was = P.look, before = P.pages.map(p => ({ blob: p.blob, w: p.w, h: p.h }));
  P.look = look;
  await redoPhotos(P.pages.slice(), () => {
    P.look = was;
    P.pages.forEach((p, i) => { URL.revokeObjectURL(p.url); Object.assign(p, before[i], { url: URL.createObjectURL(before[i].blob) }); });
  });
}

/* the corners of the page, by hand */

const corner = { page: null, at: [], drag: -1 };
const CORNER_NAMES = [t('פינה שמאלית עליונה', 'Top left corner'), t('פינה ימנית עליונה', 'Top right corner'), t('פינה ימנית תחתונה', 'Bottom right corner'), t('פינה שמאלית תחתונה', 'Bottom left corner')];
const cornerButtons = [...document.querySelectorAll('.corner')];

// A corner that was found just beyond the photo is shown at its edge.
const inPhoto = q => q.map(p => p.map(v => Math.min(1, Math.max(0, v))));
async function openCorners(page) {
  const run = P.run;
  working(t('פותח את הצילום…', 'Opening the photo…'));
  try {
    const c = await photoCanvas(page.file, 1600), box = $('cornerPhoto');
    if (run !== P.run) return;
    box.width = c.width; box.height = c.height;
    box.getContext('2d').drawImage(c, 0, 0);
    c.width = c.height = 0;
    // as wide as the dialog, but low enough to leave the buttons on the screen
    $('cornerBox').style.setProperty('--ratio', String(box.width / box.height));
    $('cornerBox').style.aspectRatio = box.width + ' / ' + box.height;
    corner.page = page;
    corner.at = inPhoto(page.sure ? page.corners : page.guess);
    cornerError('');
    openSheet('cornerSheet');
    drawCorners();
  } catch (e) { if (run === P.run) photoTrouble(e); }
  if (run === P.run) working('');
}
function closeCorners(focusTo) {
  const i = P.pages.indexOf(corner.page);
  focusTo = focusTo || (() => { const li = $('shots').children[i]; return li && li.querySelector('[data-what="corners"]'); });
  corner.page = null; corner.drag = -1; $('cornerZoom').hidden = true;
  $('cornerPhoto').width = $('cornerPhoto').height = 0;
  closeSheet('cornerSheet', focusTo);
}
function cornerError(text) { $('cornerError').textContent = text; $('cornerError').hidden = !text; }
function drawCorners() {
  corner.at.forEach((p, i) => { cornerButtons[i].style.left = p[0] * 100 + '%'; cornerButtons[i].style.top = p[1] * 100 + '%'; });
  for (const line of $('cornerLines').children) line.setAttribute('points', corner.at.map(p => p[0] * 100 + ',' + p[1] * 100).join(' '));
}
function setCorner(i, x, y) { corner.at[i] = [clamp(x, 0, 1), clamp(y, 0, 1)]; cornerError(''); drawCorners(); }
function sayCorner(i) {
  const [x, y] = corner.at[i];
  say(CORNER_NAMES[i] + ': ' + Math.round(x * 100) + t('% משמאל, ', '% from the left, ') + Math.round(y * 100) + t('% מלמעלה', '% from the top'));
}
// A finger covers the corner it moves, so what is under it is shown larger, on the other side of the photo.
function zoomCorner(i) {
  const z = $('cornerZoom'), ctx = z.getContext('2d'), photo = $('cornerPhoto'), [x, y] = corner.at[i], side = z.width, piece = Math.max(photo.width, photo.height) / 9;
  z.hidden = false; z.classList.toggle('right', x < 0.5);
  ctx.fillStyle = '#10184a'; ctx.fillRect(0, 0, side, side);
  ctx.drawImage(photo, x * photo.width - piece / 2, y * photo.height - piece / 2, piece, piece, 0, 0, side, side);
  for (const [wide, colour] of [[6, '#fff'], [2.5, '#2a3ce6']]) {
    ctx.lineWidth = wide; ctx.strokeStyle = colour; ctx.beginPath();
    ctx.moveTo(side / 2, 0); ctx.lineTo(side / 2, side); ctx.moveTo(0, side / 2); ctx.lineTo(side, side / 2); ctx.stroke();
  }
}
{
  const box = $('cornerBox');
  const place = e => { const r = box.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  let off = [0, 0], from = null;
  box.addEventListener('pointerdown', e => {
    if (corner.drag >= 0 || (e.pointerType === 'mouse' && e.button)) return;
    const [x, y] = place(e), on = cornerButtons.indexOf(e.target);
    from = on < 0 ? [e.clientX, e.clientY] : null;       // on the photo itself: a tap, unless the finger goes on to scroll
    if (on < 0) return;
    corner.drag = on; off = [corner.at[on][0] - x, corner.at[on][1] - y];
    box.setPointerCapture(e.pointerId);
    zoomCorner(on);
  });
  box.addEventListener('pointermove', e => {
    if (corner.drag < 0) return;
    const [x, y] = place(e);
    setCorner(corner.drag, x + off[0], y + off[1]); zoomCorner(corner.drag);
  });
  const end = e => {
    if (corner.drag >= 0) { sayCorner(corner.drag); corner.drag = -1; $('cornerZoom').hidden = true; }
    else if (e.type === 'pointerup' && from && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 10) {
      const [x, y] = place(e), r = box.getBoundingClientRect();
      const far = corner.at.map(p => Math.hypot((p[0] - x) * r.width, (p[1] - y) * r.height)), i = far.indexOf(Math.min(...far));
      setCorner(i, x, y); sayCorner(i);
    }
    from = null;
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  cornerButtons.forEach((b, i) => b.addEventListener('keydown', e => {
    const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!way) return;
    e.preventDefault();
    const step = e.shiftKey ? 0.03 : 0.004;
    setCorner(i, corner.at[i][0] + way[0] * step, corner.at[i][1] + way[1] * step);
    sayCorner(i);
  }));
}
// Four corners in order around a page that is not folded over itself, and not tiny.
function goodCorners(q) {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) < 0.002) return false;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2 > 0.02;
}
async function saveCorners() {
  const page = corner.page, at = corner.at.map(p => p.map(round4));
  if (!goodCorners(at)) {
    cornerError(t('הפינות לא במקום. כל עיגול צריך להיות בפינה אחרת של הדף, לפי הסדר.', 'The corners are not right. Each circle belongs at a different corner of the page, in order.'));
    return;
  }
  const was = { corners: page.corners, sure: page.sure, fitted: page.fitted };
  // saved as they were: nothing changes
  const same = page.sure && at.flat().every((v, i) => Math.abs(v - inPhoto(page.corners).flat()[i]) < 0.0002);
  if (!same) Object.assign(page, { corners: at, sure: true, fitted: false });
  closeCorners(() => null);
  await redoPhotos([page], () => Object.assign(page, was), 'corners');
}
async function findCorners() {
  const run = P.run, page = corner.page;
  working(t('מחפש את הדף…', 'Looking for the page…'));
  try {
    const got = await scanJob(await photoPixels(page.file), null, 0, null);
    if (run !== P.run || corner.page !== page) return;
    corner.at = inPhoto(got.sure ? got.corners : got.guess);
    cornerError(''); drawCorners();
    toast(got.sure ? t('הפינות סומנו.', 'The corners are marked.') : t('הדף לא זוהה בוודאות. בודקים את הפינות ומתקנים לפי הצורך.', 'The page was not found for certain. Check the corners and fix them if needed.'));
  } catch (e) { if (run === P.run) photoTrouble(e); }
  if (run === P.run) working('');
}

// A page's picture, no larger than its share of the document.
async function fitPhoto(page, most) {
  if (page.blob.size <= most) return page.blob;
  let blob = page.blob;
  for (const [side, q] of [[1, 0.77], [1, 0.72], [1, 0.66], [1, 0.6], [0.85, 0.6], [0.7, 0.6], [0.6, 0.5], [0.45, 0.45]]) {
    const c = await photoCanvas(page.blob, Math.max(page.w, page.h) * side);
    blob = await toJpeg(c, q); c.width = c.height = 0;
    if (blob.size <= most) break;
  }
  return blob;
}
// The photos become a PDF, and from here on it is a document like any other.
async function usePhotos() {
  const run = P.run;
  working(t('מכין את המסמך…', 'Preparing the document…'));
  try {
    const total = P.pages.reduce((n, p) => n + p.blob.size, 0), share = PHOTO_BYTES / P.pages.length;
    const pdf = await PDFLib.PDFDocument.create();
    for (const page of P.pages) {
      const jpg = await pdf.embedJpg(await (total > PHOTO_BYTES ? await fitPhoto(page, share) : page.blob).arrayBuffer());
      const wide = page.w > page.h ? 841.89 : 595.28, high = wide * page.h / page.w;
      pdf.addPage([wide, high]).drawImage(jpg, { x: 0, y: 0, width: wide, height: high });
    }
    const bytes = await pdf.save();
    if (run !== P.run) return;
    const name = (P.name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || t('מסמך סרוק', 'Scanned document');
    await showDocument(bytes, name.replace(/\.pdf$/i, '') + '.pdf', { photos: true });
  } catch (e) {
    if (run !== P.run) return;
    console.error(e);
    toast(t('לא הצלחתי להכין את המסמך. אפשר לנסות שוב.', 'The document could not be prepared. Please try again.'));
  }
  if (run === P.run) working('');
}

/* ---------- wiring ---------- */

function closeSend() {
  sendEntry = null; $('passShown').textContent = '';
  if (S.mode === 'home') { closeSheet('sendSheet'); return; }      // opened from the list of sent documents
  $('sendSheet').hidden = true; shield(); restart(); toList();
}
// After sending: the place where the signed document will come back.
function toList() { if (loadSent().length) goTo('my'); }      // without a list this browser keeps nothing

$('pick').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', e => takeFiles(e.target));
$('photos').addEventListener('change', e => takeFiles(e.target));
$('camera').addEventListener('change', e => takeFiles(e.target));
$('shootFirst').hidden = !HAS_CAMERA;
$('shootFirst').addEventListener('click', () => $('camera').click());
$('scanName').addEventListener('input', e => { P.name = e.target.value; });
for (const b of $('looks').children) b.addEventListener('click', () => setLook(b.dataset.look));
$('cornerOk').addEventListener('click', saveCorners);
$('cornerFind').addEventListener('click', findCorners);
$('cornerAll').addEventListener('click', () => { corner.at = WHOLE_PHOTO.map(p => p.slice()); drawCorners(); say(t('הפינות הוזזו לקצות התמונה.', 'The corners moved to the edges of the photo.')); });
$('cornerCancel').addEventListener('click', () => closeCorners());
$('restart').addEventListener('click', leave);
$('leaveGo').addEventListener('click', () => { closeSheet('leaveSheet'); askRun(); });
$('leaveStay').addEventListener('click', () => closeSheet('leaveSheet'));
for (const b of $('choice').querySelectorAll('[data-who]')) b.addEventListener('click', () => chooseWho(b.dataset.who));
$('choiceEdit').addEventListener('click', openWho);
$('sentSave').addEventListener('click', downloadOut);
$('sentShare').addEventListener('click', shareOut);
$('sentMore').addEventListener('click', restart);
// Signed but not sent: the browser asks before the page is closed.
window.addEventListener('beforeunload', e => { if (losing() && !sendEntry) { e.preventDefault(); e.returnValue = ''; } });
$('padOk').addEventListener('click', padConfirm);
$('padClear').addEventListener('click', padClear);
$('padModeDraw').addEventListener('click', () => padMode(false));
$('padModeType').addEventListener('click', () => { padMode(true); $('padName').focus(); });
$('padName').addEventListener('input', showTyped);
$('padName').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); padConfirm(); } });
for (const tool of $('tools').children) bindTool(tool);
$('fieldCancel').addEventListener('click', closeAdd);
$('whoAdd').addEventListener('click', () => whoRow('', -1).input.focus());
$('whoSave').addEventListener('click', saveWho);
$('whoCancel').addEventListener('click', closeWho);
$('fieldSave').addEventListener('click', saveField);
$('fieldLabel').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveField(); } });
$('fillOk').addEventListener('click', saveFill);
$('fillCancel').addEventListener('click', closeFill);
// The skip link moves focus itself, so the address (which may hold a signing link) is left alone.
document.querySelector('.skip').addEventListener('click', e => { e.preventDefault(); $('main').focus(); });
$('padCancel').addEventListener('click', closePad);
for (const b of $('days').children) b.addEventListener('click', () => pickDays(+b.dataset.days));
$('moreSave').addEventListener('click', saveMore);
$('moreCancel').addEventListener('click', closeMore);
$('noSend').addEventListener('click', sendNo);
$('noCancel').addEventListener('click', closeNo);
$('sendShare').addEventListener('click', () => shareLink(sendLink));
$('sendCopy').addEventListener('click', () => copyText(sendLink));
$('sendClose').addEventListener('click', closeSend);
$('sendCode').addEventListener('click', () => openCode(sendEntry));
$('codeClose').addEventListener('click', closeCode);
$('codeOpen').addEventListener('click', openSigned);
$('codeNext').addEventListener('click', () => openCode(code.entry, code.next));
$('sendMore').addEventListener('click', () => openSendMore($('sendMoreBox').hidden));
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
  else if (!$('cornerSheet').hidden) closeCorners();
  else if (!$('codeSheet').hidden) closeCode();
  else if (!$('sendSheet').hidden) closeSend();
  else if (!$('addSheet').hidden) closeAdd();
  else if (!$('moreSheet').hidden) closeMore();
  else if (!$('leaveSheet').hidden) closeSheet('leaveSheet');
  else if (!$('noSheet').hidden) closeNo();
  else if (!$('whoSheet').hidden) closeWho();
  else if (!$('fillSheet').hidden) closeFill();
  else if (!$('passSheet').hidden) { closePassword(); restart(); }
});
for (const [id, to] of [['goHome', 'home'], ['goMy', 'my'], ['footMy', 'my']]) $(id).addEventListener('click', e => {
  if (S.mode !== 'home' || e.ctrlKey || e.metaKey || e.shiftKey) return;      // a new tab, as the link says
  e.preventDefault(); goTo(to);
});
$('sentRefresh').addEventListener('click', renderSent);
$('sentNew').addEventListener('click', () => $('file').click());
$('sentMoreRows').addEventListener('click', () => { sentAll = !sentAll; arrangeSent(); });
// The footer keeps clear of the action bar, whatever the bar's height.
if (sizes) { sizes.observe($('dock')); sizes.observe($('top')); }
window.addEventListener('resize', clearOfBar);
window.addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => { if (document.hidden) return; if (S.mode === 'home') renderSent(); watchCode(); });

document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  if ((S.mode === 'home' || S.mode === 'scan') && $('busy').hidden && !SHEETS.some(id => !$(id).hidden)) takeFiles(e.dataTransfer);
});

// The PDF is parsed in a worker. A worker started from a blob: address inherits this page's
// security policy (one started from its own file does not), so it cannot send data out either.
if (typeof pdfjsLib !== 'undefined') {
  const boot = 'importScripts(' + JSON.stringify(PDFJS_DIR + 'pdf.worker.min.js') + ');';
  pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([boot], { type: 'text/javascript' }));
}
// The list of sent documents stays in the browser under the address it was made at, so only a visitor
// without one is moved to the new address.
if (AT_OLD && !loadSent().length) location.replace(MAIN + location.pathname + location.hash);
else {
  $('moved').hidden = !AT_OLD;
  if (AT_OLD && !location.hash) history.replaceState(null, '', '#my');      // nothing else is done at the old address
  updateChrome();
  route();
  routed = true;
}
