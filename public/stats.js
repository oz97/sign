'use strict';
/* Visit counting with Google Analytics, only after the visitor agrees.
   Google's code never runs in a page of this site. It runs in a hidden frame (stats-frame.js) served
   from stats.easysignlink.com, which the browser treats as another site: it cannot read this page, its address or its
   storage. The frame is told only which page was visited and where the visit came from. A page opened
   by a signing link is not counted there at all, and its address is not passed on. The server's own
   anonymous counters (src/counters.js) are something else and need no cookies. */
(function () {
  const ID = 'G-8NCC8GD7GH';      // the Google Analytics measurement ID, G-XXXXXXXXXX. While empty, nothing is counted or asked.
  const KEY = 'sign.cookies.v1', YEAR = 365 * 24 * 3600 * 1000;
  const local = location.hostname === 'localhost';
  if (!/^G-[A-Z0-9]{4,}$/.test(ID) || !(local || location.hostname === 'easysignlink.com')) return;

  const FRAME = (local ? 'http://www.localhost:' + location.port : 'https://stats.easysignlink.com') + '/stats';
  const EN = document.documentElement.lang === 'en', t = (he, en) => (EN ? en : he);
  const root = document.documentElement;
  const byLink = location.hash.startsWith('#d=');      // came to sign a document
  const title = document.title, from = document.referrer;
  let answer = load(), frame = null, box = null, opener = null;

  // {ok, at}: the visitor's answer. It is asked again after a year.
  function load() {
    try {
      const a = JSON.parse(localStorage.getItem(KEY) || 'null');
      return a && typeof a.ok === 'boolean' && Date.now() - a.at < YEAR && a.at <= Date.now() ? a : null;
    } catch (e) { return null; }
  }
  function keep(ok) {
    answer = { ok, at: Date.now() };
    try { localStorage.setItem(KEY, JSON.stringify(answer)); } catch (e) { /* the answer holds for this page */ }
  }

  function send(what) {
    if (frame) frame.remove();
    frame = document.createElement('iframe');
    frame.hidden = true; frame.title = t('מדידת כניסות', 'Visit counting');
    frame.setAttribute('aria-hidden', 'true'); frame.tabIndex = -1;
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    frame.name = JSON.stringify(what);
    frame.src = FRAME;
    document.body.append(frame);
  }
  function count() {
    // Of the address, only the page and the campaign it was reached by. Of the referring site, only its page.
    const q = new URLSearchParams();
    for (const [k, v] of new URLSearchParams(location.search)) if (/^utm_[a-z_]+$/.test(k)) q.set(k, v.slice(0, 100));
    let ref = '';
    try { const u = new URL(from); if (/^https?:$/.test(u.protocol)) ref = u.origin + u.pathname; } catch (e) { /* none */ }
    send({ id: ID, page: location.origin + location.pathname + (q.size ? '?' + q : ''), title, ref });
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function ask(by) {
    if (box) { box.focus(); return; }
    opener = by || null;
    box = el('div', 'cookies'); box.id = 'cookies'; box.tabIndex = -1;
    box.setAttribute('role', 'region'); box.setAttribute('aria-labelledby', 'cookiesTitle');
    const head = el('p', 'cookies-title', t('עוגיות למדידת כניסות', 'Cookies for counting visits')), text = el('p', '', t(
      'נשמח לספור כניסות לאתר בעזרת Google Analytics, ששומר עוגיות בדפדפן. מסמכים וקישורים לחתימה לא מגיעים אליו. ',
      'We would like to count visits with Google Analytics, which keeps cookies in your browser. Documents and signing links never reach it. '));
    head.id = 'cookiesTitle';
    const more = el('a', '', t('פרטים על העוגיות', 'About the cookies'));
    more.href = (EN ? '/en' : '') + '/privacy#cookies';
    text.append(more);
    const row = el('div', 'actions'), yes = el('button', 'btn small', t('לאשר עוגיות', 'Allow cookies')), no = el('button', 'btn small', t('בלי עוגיות', 'No cookies'));
    yes.type = no.type = 'button';
    yes.addEventListener('click', () => choose(true)); no.addEventListener('click', () => choose(false));
    row.append(yes, no);
    box.append(head);
    if (by) box.append(el('p', '', t('הבחירה עכשיו: ', 'Your choice now: ') + (answer && answer.ok ? t('עוגיות מאושרות.', 'cookies allowed.') : t('בלי עוגיות.', 'no cookies.'))));
    box.append(text, row);
    const skip = document.querySelector('.skip');
    skip ? skip.after(box) : document.body.prepend(box);
    fit(); addEventListener('resize', fit);
    if (watch) watch.observe(box);
    if (by) { box.focus({ preventScroll: true }); box.scrollIntoView({ block: 'nearest' }); }
  }
  const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fit()) : null;
  // It stays at the bottom of the window. When it would take too much of a small window, it goes to the top of the page instead.
  function fit() {
    if (!box) return;
    const high = box.offsetHeight;
    box.classList.toggle('flow', high > innerHeight * (box.classList.contains('flow') ? 0.42 : 0.5));
    root.style.setProperty('--cookies-h', box.classList.contains('flow') ? '0px' : high + 'px');
  }
  function choose(ok) {
    const was = !!(answer && answer.ok), back = opener;
    // An anonymous counter of answers, on the front pages only: the others are not allowed to send anything.
    if ((!answer || was !== ok) && /^\/(en\/)?$/.test(location.pathname)) fetch('/api/count/cookies-' + (ok ? 'yes' : 'no'), { method: 'POST', keepalive: true }).catch(() => {});
    keep(ok);
    if (watch) watch.disconnect();
    removeEventListener('resize', fit);
    box.remove(); box = null; root.style.removeProperty('--cookies-h');
    if (ok && !was && !byLink) count();
    if (!ok) { if (was || back) send({ off: true }); }
    status.textContent = ''; setTimeout(() => { status.textContent = ok ? t('העוגיות אושרו.', 'Cookies allowed.') : t('לא יישמרו עוגיות.', 'No cookies will be kept.'); }, 60);
    const to = back || document.querySelector('main');
    if (to) to.focus({ preventScroll: !back });
  }

  const status = el('p', 'sr-only'); status.setAttribute('role', 'status');
  document.body.append(status);
  const nav = document.querySelector('.legal');
  if (nav) {
    const b = el('button', 'legal-btn', t('הגדרות עוגיות', 'Cookie settings'));
    b.type = 'button'; b.id = 'cookieSettings';
    b.addEventListener('click', () => ask(b));
    nav.append(b);
  }
  if (byLink) return;
  if (answer) { if (answer.ok) count(); }
  else if (navigator.globalPrivacyControl !== true) ask(null);      // a browser set to refuse is not asked
})();
