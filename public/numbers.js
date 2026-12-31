'use strict';
/* The owner's page: draws the anonymous counters (src/counters.js). The key is in the address after #,
   which browsers do not send; it goes only to /api/numbers. */
(function () {
  const $ = id => document.getElementById(id);
  const num = n => n.toLocaleString('he-IL');
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const dayName = (d, full) => new Date(d + 'T12:00:00Z').toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', ...(full && { year: 'numeric' }), timeZone: 'UTC' });
  let run = 0;

  const COUNTRY = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames('he', { type: 'region' }) : null;
  const NAMES = {
    from: { none: 'הקלידו את הכתובת או לחצו על קישור באפליקציה', unknown: 'אתר שלא מסר את שמו', other: 'מקורות נוספים' },
    country: { XX: 'לא ידוע', T1: 'רשת Tor' },
    device: { phone: 'טלפון', tablet: 'טאבלט', computer: 'מחשב' },
    how: { password: 'סיסמה על הקישור', photos: 'מסמך מצילום', message: 'הודעה לחותם', 'days:1': 'תוקף של יום', 'days:3': 'תוקף של 3 ימים', 'days:30': 'תוקף של 30 יום' },
    cookies: { yes: 'אישרו עוגיות', no: 'בחרו בלי עוגיות' },
    page: { '/': 'הדף הראשי', '/verify': 'בדיקת מסמך חתום', '/privacy': 'מדיניות פרטיות', '/terms': 'תנאי שימוש', '/accessibility': 'הצהרת נגישות' },
    people: { 1: 'חותם אחד' },
  };
  function label(what, detail) {
    if (Object.hasOwn(NAMES[what], detail)) return NAMES[what][detail];
    if (what === 'country' && COUNTRY) { try { return COUNTRY.of(detail); } catch (e) { return detail; } }
    if (what === 'people') return detail + ' חותמים';
    if (what === 'from' && detail.startsWith('utm:')) return 'קמפיין: ' + detail.slice(4);
    if (what === 'page' && detail.startsWith('/en/')) return NAMES.page[detail === '/en/' ? '/' : detail.slice(3)] + ' (אנגלית)';
    return detail;
  }

  function bars(box, rows) {
    box.replaceChildren();
    if (!rows.some(r => r[1])) { box.append(el('p', 'none', 'אין עדיין נתונים.')); return; }
    const top = Math.max(...rows.map(r => r[1])), list = el('ul', 'bars');
    for (const [name, n] of rows) {
      const li = el('li'), track = el('span', 'track'), bar = el('i');
      bar.style.width = n ? 'calc((100% - 4.5rem) * ' + n / top + ')' : '0'; if (!n) bar.style.minWidth = '0';
      track.append(bar, el('b', '', num(n)));
      li.append(el('span', 'name', name), track); list.append(li);
    }
    box.append(list);
  }

  // A round number at the top of the chart, with a half that is a whole number too.
  function ceiling(n) { const p = 10 ** Math.floor(Math.log10(Math.max(n, 1))); return Math.max(2, [1, 2, 4, 6, 8, 10].map(k => k * p).find(x => x >= n)); }

  // Bars of days, or of weeks when there are too many days to tell apart.
  function chart(days) {
    const step = days.length > 100 ? 7 : 1, groups = [];
    for (let i = days.length; i > 0; i -= step) { const part = days.slice(Math.max(0, i - step), i); groups.unshift({ from: part[0].day, to: part.at(-1).day, n: part.reduce((s, d) => s + d.device, 0) }); }
    const top = ceiling(Math.max(...groups.map(g => g.n))), box = $('chart'), plot = el('div', 'plot'), tip = el('span', 'tip');
    const name = g => (g.from === g.to ? dayName(g.from) : dayName(g.from) + '–' + dayName(g.to)) + ': ' + num(g.n) + (g.n === 1 ? ' כניסה' : ' כניסות');
    box.previousElementSibling.textContent = step === 7 ? 'כניסות לפי שבוע' : 'כניסות לפי יום';
    for (const v of [top, top / 2]) { const line = el('div', 'grid'); line.style.bottom = 100 * v / top + '%'; line.append(el('span', '', num(v))); plot.append(line); }
    const cols = groups.map(g => { const c = el('div', 'col'), b = el('i'); b.style.height = 100 * g.n / top + '%'; c.append(b); plot.append(c); return c; });
    let at = -1;
    const show = i => {
      if (cols[at]) cols[at].classList.remove('on');
      at = i; tip.hidden = i < 0;
      if (i < 0) return;
      cols[i].classList.add('on'); tip.textContent = name(groups[i]);
      const half = tip.offsetWidth / 2, mid = plot.offsetLeft + cols[i].offsetLeft + cols[i].offsetWidth / 2;
      tip.style.left = Math.min(Math.max(mid, half), box.offsetWidth - half) + 'px';
      plot.setAttribute('aria-valuenow', i + 1); plot.setAttribute('aria-valuetext', name(groups[i]));
    };
    plot.tabIndex = 0; plot.setAttribute('role', 'slider'); plot.setAttribute('aria-label', 'כניסות לאורך התקופה. מעבר בין הימים במקשי החצים');
    plot.setAttribute('aria-valuemin', 1); plot.setAttribute('aria-valuemax', groups.length);
    plot.addEventListener('pointermove', e => { const r = plot.getBoundingClientRect(); show(Math.min(groups.length - 1, Math.max(0, Math.floor((e.clientX - r.left) / r.width * groups.length)))); });
    plot.addEventListener('pointerdown', e => { const r = plot.getBoundingClientRect(); show(Math.min(groups.length - 1, Math.max(0, Math.floor((e.clientX - r.left) / r.width * groups.length)))); });
    plot.addEventListener('pointerleave', () => { if (document.activeElement !== plot) show(-1); });
    plot.addEventListener('focus', () => { if (at < 0) show(groups.length - 1); });
    plot.addEventListener('blur', () => show(-1));
    plot.addEventListener('keydown', e => {
      const to = { ArrowLeft: at - 1, ArrowDown: at - 1, ArrowRight: at + 1, ArrowUp: at + 1, Home: 0, End: groups.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault(); show(Math.min(groups.length - 1, Math.max(0, to)));
    });
    const ends = el('div', 'ends'); ends.append(el('span', '', dayName(groups[0].from)), el('span', '', dayName(groups.at(-1).to)));
    box.replaceChildren(plot, tip, ends);
    plot.setAttribute('aria-valuenow', groups.length); plot.setAttribute('aria-valuetext', name(groups.at(-1))); tip.hidden = true;
  }

  function table(days) {
    const head = el('tr'), body = el('tbody'), KINDS = [['device', 'כניסות'], ['page', 'צפיות בדפים'], ['sent', 'נשלחו'], ['signed', 'חתימות']];
    for (const name of ['יום', ...KINDS.map(k => k[1])]) { const th = el('th', '', name); th.scope = 'col'; head.append(th); }
    for (const d of days.slice().reverse()) {
      const tr = el('tr'), th = el('th', '', dayName(d.day, true)); th.scope = 'row'; tr.append(th);
      for (const [k] of KINDS) tr.append(el('td', '', num(d[k])));
      body.append(tr);
    }
    const thead = el('thead'); thead.append(head); $('dayTable').replaceChildren(thead, body);
  }

  function draw(data) {
    const days = [], by = new Map(), start = data.first && data.first > data.from ? data.first : data.from;
    for (let t = Date.parse(start + 'T12:00:00Z'), end = Date.parse(data.to + 'T12:00:00Z'); t <= end; t += 864e5) {
      const d = { day: new Date(t).toISOString().slice(0, 10), device: 0, page: 0, sent: 0, signed: 0, all: 0 };
      days.push(d); by.set(d.day, d);
    }
    for (const [day, k, n] of data.days) if (by.has(day)) by.get(day)[k] = n;
    const of = what => data.totals.filter(r => r[0] === what), total = (what, detail) => of(what).filter(r => detail === undefined || r[1] === detail).reduce((s, r) => s + r[2], 0);
    const full = days.filter(d => d.all >= data.cap).map(d => dayName(d.day));
    $('period').textContent = 'מ־' + dayName(start, true) + ' עד ' + dayName(data.to, true) + '.' + (start !== data.from ? ' הספירה התחילה ב־' + dayName(start, true) + '.' : '')
      + (full.length ? ' בימים האלה הספירה נעצרה כי הגיעה לגבול היומי: ' + full.join(', ') + '.' : '');
    $('tiles').replaceChildren(...[['כניסות', total('device')], ['מסמכים שנשלחו', total('doc', 'sent')], ['חתימות', total('doc', 'signed')], ['חתמו בעצמם, בלי לשלוח', total('doc', 'self')]].map(([name, n]) => {
      const box = el('div'); box.append(el('dt', '', name), el('dd', '', num(n))); return box;
    }));
    chart(days); table(days);
    bars($('docs'), [['נשלחו', 'sent'], ['נפתחו אצל מי שחותם', 'opened'], ['נחתמו', 'signed'], ['החתום הגיע לשולח', 'collected'], ['סירבו לחתום', 'declined'], ['בוטלו על ידי השולח', 'cancelled']].map(([name, k]) => [name, total('doc', k)]));
    for (const what of ['from', 'country', 'page', 'device', 'people', 'how', 'cookies']) {
      const list = of(what);
      if (what === 'people') list.sort((a, b) => a[1] - b[1]);
      const rows = list.map(r => [label(what, r[1]), r[2]]), rest = rows.splice(12);
      if (rest.length) rows.push(['כל השאר (' + rest.length + ')', rest.reduce((s, r) => s + r[1], 0)]);
      bars($(what), rows);
    }
  }

  async function load(days) {
    const mine = ++run, key = location.hash.slice(1);
    const stop = text => { $('state').hidden = false; $('state').textContent = text; $('all').hidden = true; };
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) { stop('הדף הזה פרטי. נכנסים אליו רק בקישור המלא של בעל האתר.'); $('ranges').hidden = true; return; }
    for (const b of $('ranges').children) b.setAttribute('aria-pressed', String(+b.dataset.days === days));
    try {
      const res = await fetch('/api/numbers?days=' + days, { headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' });
      if (mine !== run) return;
      if (res.status === 404) { stop('הקישור לדף הזה לא נכון, או שהוחלף.'); $('ranges').hidden = true; return; }
      if (!res.ok) throw new Error(res.status);
      const data = await res.json();
      if (mine !== run) return;
      $('ranges').hidden = false; $('all').hidden = false; $('state').hidden = true;
      draw(data);
    } catch (e) { if (mine === run) { console.error(e); $('ranges').hidden = false; stop('המספרים לא נטענו. אפשר לנסות שוב בעוד רגע.'); } }
  }
  for (const b of $('ranges').children) b.addEventListener('click', () => load(+b.dataset.days));
  addEventListener('hashchange', () => load(30));
  load(30);
})();
