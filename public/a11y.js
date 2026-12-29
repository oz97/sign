'use strict';
// The accessibility menu, shared by every page of the site. It changes only how the site
// looks on this device. The choices are kept in this browser and are sent nowhere.
(function () {
  const KEY = 'sign.a11y.v1';
  const root = document.documentElement;
  const EN = root.lang === 'en', t = (he, en) => (EN ? en : he);   // each text sits beside its translation
  const SIZES = [t('רגיל', 'Normal'), t('גדול', 'Large'), t('גדול מאוד', 'Very large')];
  const OPTIONS = [
    { id: 'contrast', text: t('ניגודיות גבוהה (רקע כהה)', 'High contrast (dark background)') },
    { id: 'gray', text: t('גווני אפור', 'Shades of grey') },
    { id: 'links', text: t('הדגשת קישורים', 'Highlight links') },
    { id: 'space', text: t('ריווח טקסט', 'Text spacing') },
    { id: 'keep', text: t('הודעות נשארות עד שסוגרים אותן', 'Keep messages until closed') },
  ];

  function clean(raw) {
    const p = { size: 0 };
    for (const o of OPTIONS) p[o.id] = false;
    if (raw && typeof raw === 'object') {
      if (raw.size === 1 || raw.size === 2) p.size = raw.size;
      for (const o of OPTIONS) p[o.id] = raw[o.id] === true;
    }
    return p;
  }
  function load() {
    try { return clean(JSON.parse(localStorage.getItem(KEY) || 'null')); }
    catch (e) { return clean(null); }
  }
  // A browser that keeps no data still gets the choice, for as long as the page is open.
  function save() {
    try {
      if (prefs.size || OPTIONS.some(o => prefs[o.id])) localStorage.setItem(KEY, JSON.stringify(prefs));
      else localStorage.removeItem(KEY);
    } catch (e) { /* nothing to do */ }
  }
  function apply() {
    root.classList.toggle('a11y-t1', prefs.size === 1);
    root.classList.toggle('a11y-t2', prefs.size === 2);
    for (const o of OPTIONS) root.classList.toggle('a11y-' + o.id, prefs[o.id]);
  }

  let prefs = load();
  apply();   // runs in the page's head, so the page is drawn once, already as chosen

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function icon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const head = document.createElementNS(NS, 'circle');
    head.setAttribute('cx', '12'); head.setAttribute('cy', '4.5'); head.setAttribute('r', '2.2');
    const body = document.createElementNS(NS, 'path');
    body.setAttribute('d', 'M3.5 8.2c2.8.9 5.6 1.3 8.5 1.3s5.7-.4 8.5-1.3l.5 1.9c-2 .7-4 1.1-6 1.3v3.3l2.6 6.4-1.9.8L12.4 15h-.8l-3.3 6.9-1.9-.8L9 14.7v-3.3c-2-.2-4-.6-6-1.3z');
    svg.append(head, body);
    return svg;
  }

  function build() {
    const row = document.querySelector('header.top .row');
    if (!row) return;
    let tools = row.querySelector('.tools');
    if (!tools) { tools = el('div', 'tools'); row.append(tools); }

    const wrap = el('div', 'a11y');
    const btn = el('button', 'btn small a11y-btn');
    btn.type = 'button'; btn.id = 'a11yBtn';
    btn.setAttribute('aria-label', t('תפריט נגישות', 'Accessibility menu'));
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', 'a11yPanel');
    btn.append(icon(), el('span', 'txt', t('נגישות', 'Accessibility')));

    const panel = el('div', 'a11y-panel');
    panel.id = 'a11yPanel'; panel.hidden = true;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-labelledby', 'a11yTitle');
    const title = el('p', 'a11y-title', t('הגדרות נגישות', 'Accessibility settings')); title.id = 'a11yTitle';

    const sizeLabel = el('p', 'a11y-label', t('גודל טקסט', 'Text size')); sizeLabel.id = 'a11ySizeLabel';
    const sizes = el('div', 'a11y-sizes');
    sizes.setAttribute('role', 'group');
    sizes.setAttribute('aria-labelledby', 'a11ySizeLabel');
    const sizeButtons = SIZES.map((text, i) => {
      const b = el('button', 'btn small', text);
      b.type = 'button';
      b.addEventListener('click', () => { prefs.size = i; changed(t('גודל הטקסט: ', 'Text size: ') + text + '.'); });
      sizes.append(b);
      return b;
    });

    const optionButtons = OPTIONS.map(o => {
      const b = el('button', 'btn small a11y-opt', o.text);
      b.type = 'button';
      b.addEventListener('click', () => { prefs[o.id] = !prefs[o.id]; changed(''); });
      return b;
    });

    const reset = el('button', 'btn small', t('איפוס ההגדרות', 'Reset settings'));
    reset.type = 'button';
    reset.addEventListener('click', () => { prefs = clean(null); changed(t('הגדרות הנגישות אופסו.', 'Accessibility settings were reset.')); });
    const statement = el('a', '', t('הצהרת נגישות', 'Accessibility statement'));
    statement.href = EN ? '/en/accessibility' : '/accessibility';
    const shut = el('button', 'btn small', t('סגירת התפריט', 'Close menu'));
    shut.type = 'button';
    shut.addEventListener('click', () => close(true));
    const status = el('p', 'sr-only');
    status.setAttribute('role', 'status');

    panel.append(title, sizeLabel, sizes, ...optionButtons, reset, statement, shut, status);
    wrap.append(btn, panel);
    tools.prepend(wrap);

    function refresh() {
      sizeButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(prefs.size === i)));
      optionButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(prefs[OPTIONS[i].id])));
    }
    function changed(message) {
      save(); apply(); refresh(); fit();
      status.textContent = '';
      if (message) setTimeout(() => { status.textContent = message; }, 60);
    }
    // Under a header that stays in view the menu scrolls inside itself, so its end is always reachable.
    function fit() {
      const header = wrap.closest('header');
      const pinned = getComputedStyle(header).position === 'sticky';
      panel.style.maxHeight = pinned ? Math.max(160, innerHeight - header.getBoundingClientRect().bottom - 8) + 'px' : '';
    }
    function isOpen() { return !panel.hidden; }
    function open() {
      // While a document is open, leaving the page would lose it: the statement opens beside it.
      const work = document.getElementById('work');
      if (work && !work.hidden) {
        statement.target = '_blank'; statement.rel = 'noopener';
        statement.setAttribute('aria-label', statement.textContent + t(' (נפתח בלשונית חדשה)', ' (opens in a new tab)'));
      } else {
        statement.removeAttribute('target'); statement.removeAttribute('rel'); statement.removeAttribute('aria-label');
      }
      panel.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      fit();
    }
    function close(focusBack) {
      if (!isOpen()) return;
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      if (focusBack) btn.focus();
    }

    btn.addEventListener('click', () => { if (isOpen()) close(false); else open(); });
    wrap.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !isOpen()) return;
      e.stopPropagation();
      close(true);
    });
    // Keyboard focus that moves on leaves no open menu behind it, covering the page.
    wrap.addEventListener('focusout', e => {
      if (isOpen() && e.relatedTarget && !wrap.contains(e.relatedTarget)) close(false);
    });
    // A click anywhere else closes the menu. On the document itself that click does only
    // that, so closing the menu never adds a signature spot by accident.
    // (Pressing on the page can move keyboard focus first, which already closes the menu, so
    // whether it was open is noted when the press begins.)
    let openAtPress = false;
    document.addEventListener('pointerdown', () => { openAtPress = isOpen(); }, true);
    document.addEventListener('click', e => {
      const wasOpen = isOpen() || openAtPress;
      openAtPress = false;
      if (!wasOpen || wrap.contains(e.target)) return;
      close(false);
      if (e.target.closest && e.target.closest('#pages')) { e.stopPropagation(); e.preventDefault(); }
    }, true);
    window.addEventListener('resize', () => { if (isOpen()) fit(); });
    // A change made in another tab of the site shows here too.
    window.addEventListener('storage', e => {
      if (e.key !== KEY && e.key !== null) return;
      prefs = load(); apply(); refresh();
    });
    refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
