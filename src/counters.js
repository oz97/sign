/* Anonymous counters: how often things happen on the site, never who did them.

   One row is a day, a kind, one detail and a number: "2026-12-31, country, IL, 12". Every detail is
   counted in a row of its own and rows are never joined, so no visit can be put back together.
   No address, identifier, document id or exact time is written, and nothing is kept in the browser.

   They live in a database of their own (COUNTS), apart from the documents. Counting happens after the
   answer was sent, and when it fails nothing else does. */

const KEEP_DAYS = 730;                       // two years, as the privacy page says
const DAY_CAP = 10000;                       // things counted in a day, so a flood cannot use up the account's allowance
const SOURCES_CAP = 60;                      // different sources in a day; the header they come from can be made up
const PAGES = new Set(['/', '/en/', ...['verify', 'privacy', 'terms', 'accessibility'].flatMap(p => ['/' + p, '/en/' + p])]);
const BOT_RE = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|facebookexternalhit|scan|python|curl|wget/i;
export const PINGS = { self: ['doc', 'self'], 'cookies-yes': ['cookies', 'yes'], 'cookies-no': ['cookies', 'no'] };

// Days change at midnight in Israel.
const dayOf = at => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const daysAgo = n => dayOf(Date.now() - n * 24 * 3600 * 1000);

const TABLE = 'CREATE TABLE IF NOT EXISTS counts (day TEXT NOT NULL, what TEXT NOT NULL, detail TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, what, detail)) WITHOUT ROWID';
const ROOM = `COALESCE((SELECT n FROM counts WHERE day = ?1 AND what = 'all' AND detail = ''), 0) < ${DAY_CAP}`;
const ADD = `INSERT INTO counts (day, what, detail, n) SELECT ?1, ?2, ?3, 1 WHERE ${ROOM} ON CONFLICT (day, what, detail) DO UPDATE SET n = n + 1`;
const ADD_SOURCE = `INSERT INTO counts (day, what, detail, n) SELECT ?1, ?2, CASE WHEN EXISTS (SELECT 1 FROM counts WHERE day = ?1 AND what = ?2 AND detail = ?3)
  OR (SELECT COUNT(*) FROM counts WHERE day = ?1 AND what = ?2) < ${SOURCES_CAP} THEN ?3 ELSE 'other' END, 1 WHERE ${ROOM} ON CONFLICT (day, what, detail) DO UPDATE SET n = n + 1`;

async function withTable(env, run) {
  try { return await run(); } catch (e) {
    if (!/no such table/i.test(String(e))) throw e;
    await env.COUNTS.prepare(TABLE).run();
    return run();
  }
}

// things: [[what, detail], ...], all part of one event
export function count(env, ctx, things) {
  if (!env.COUNTS || !things.length) return;
  ctx.waitUntil((async () => {
    const day = dayOf(Date.now());
    const rows = [...things, ['all', '']].map(([what, detail]) => env.COUNTS.prepare(what === 'from' ? ADD_SOURCE : ADD).bind(day, what, detail));
    if (Math.random() < 0.02) rows.push(env.COUNTS.prepare('DELETE FROM counts WHERE day < ?1').bind(daysAgo(KEEP_DAYS)));
    await withTable(env, () => env.COUNTS.batch(rows));
  })().catch(e => console.error('not counted', e)));
}

// Asked before counting something anyone can repeat. The address is only compared, as for uploads.
async function often(request, env) {
  return !!env.VISITS && !(await env.VISITS.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' })).success;
}

// Where a visit came from: a campaign's name, or the other site's name without the page there.
function source(request, url) {
  const campaign = (url.searchParams.get('utm_source') || '').toLowerCase();
  if (/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(campaign)) return 'utm:' + campaign;
  let host = '';
  try { host = new URL(request.headers.get('Referer') || '').hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { /* not given */ }
  if (/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host) && host.length <= 60) return host;
  return request.headers.get('Sec-Fetch-Site') === 'none' ? 'none' : 'unknown';
}

// A page shown to a person. Browsers say when they open a page as a page; most robots do not.
// Moving between pages here is another page view, not another visit.
export async function countPage(request, env, ctx, url, res) {
  const h = request.headers, agent = h.get('User-Agent') || '';
  if (!env.COUNTS || request.method !== 'GET' || !(res.status === 200 || res.status === 304) || !PAGES.has(url.pathname)) return;
  if (h.get('Sec-Fetch-Dest') !== 'document' || h.get('Sec-Fetch-Mode') !== 'navigate' || /prefetch|prerender/i.test(h.get('Sec-Purpose') || '') || BOT_RE.test(agent)) return;
  if (await often(request, env)) return;
  const things = [['page', url.pathname]];
  if (h.get('Sec-Fetch-Site') !== 'same-origin') {
    const country = (request.cf && request.cf.country) || 'XX';
    things.push(['from', source(request, url)], ['country', /^[A-Z][A-Z0-9]$/.test(country) ? country : 'XX'],
      ['device', /iPad|Tablet|Android(?!.*Mobile)/i.test(agent) ? 'tablet' : /Mobi|iPhone/i.test(agent) ? 'phone' : 'computer']);
  }
  count(env, ctx, things);
}

// The few things that happen only in the browser. The page says that one happened, and nothing more.
export async function ping(request, env, ctx, name) {
  const thing = Object.hasOwn(PINGS, name) && PINGS[name];
  if (thing && request.headers.get('Sec-Fetch-Site') === 'same-origin' && !(await often(request, env))) count(env, ctx, [thing]);
}

// Everything the private page shows: {from, to, first, days: [[day, what, n]], totals: [[what, detail, n]]}
export async function numbers(env, days) {
  const from = daysAgo(days - 1), to = dayOf(Date.now());
  const [perDay, totals, first] = await withTable(env, () => env.COUNTS.batch([
    env.COUNTS.prepare(`SELECT day, CASE what WHEN 'doc' THEN detail ELSE what END AS k, SUM(n) AS n FROM counts WHERE day >= ?1 AND what IN ('device', 'page', 'doc', 'all') GROUP BY day, k`).bind(from),
    env.COUNTS.prepare(`SELECT what, detail, SUM(n) AS n FROM counts WHERE day >= ?1 AND what <> 'all' GROUP BY what, detail ORDER BY n DESC, detail`).bind(from),
    env.COUNTS.prepare('SELECT MIN(day) AS day FROM counts'),
  ]));
  return {
    from, to, first: first.results[0].day, cap: DAY_CAP,
    days: perDay.results.map(r => [r.day, r.k, r.n]), totals: totals.results.map(r => [r.what, r.detail, r.n]),
  };
}
