/* Storage server for the signing page.

   It keeps encrypted files for a short time and never sees what is in them: the page encrypts
   in the browser, and the key stays in the link's #fragment, which browsers do not send.

   Two entries per document, in the DOCS key-value store:
     d:<id>  the document waiting to be signed
     s:<id>  the signed document waiting for the sender
     e:<id>  when the signer first opened the document (a time, nothing else)
   A signer can also decline. Then s:<id> holds an encrypted reason instead of a signed copy, with
   the mark `no` in its notes, and the document and any signatures already given are removed.
   A document for several people never changes while they sign. Each has a link of their own and
   leaves only their own part, so two people signing at once cannot overwrite each other:
     p:<id>:<i>  the encrypted signature and details of signer number i
     e:<id>:<i>  when that signer first opened the document
   When every part is there, the sender's page puts them into one file and hands it in as s:<id>.

   Each carries the hashes of two access tokens: the signer's (derived from the link) and the
   owner's (kept on the sender's device). Knowing an id alone does nothing.

   A document with a password also carries the hash of a link token. There the signer's token is
   derived from the link and the password together, so the link alone only gets the answer
   "a password is needed", never the encrypted file, and attempts are limited per document.

   Only POST and DELETE change a document, so link previews and scanners, which send GET, cannot
   use one up or remove it.

   A signed document gets a seal: a short text signed with SEAL_KEY, holding the fingerprint
   (SHA-256) of the finished PDF, a certificate number and the times. The page that checks documents
   needs only the file and the public key. The server learns the fingerprint, never the content, and
   a document gets one seal, together with the signed copy it belongs to.

   What happens is also counted, without saying to whom or to which document: see counters.js. */

import { count, countPage, numbers, ping } from './counters.js';

const DAY_SECONDS = 24 * 3600;
const LINK_DAYS = [1, 3, 7, 30], USUAL_DAYS = 7;      // how long a link can work, as the sender chooses
const COLLECT_SECONDS = 7 * DAY_SECONDS;     // how long a signed copy waits for its sender
// The store remembers each answer where it was asked, also "there is no such entry", for a minute unless told
// otherwise. 30 seconds is the least it allows: the sender sees a signature that much sooner.
const FRESH = { type: 'stream', cacheTtl: 30 };
const MAX_BYTES = 12 * 1024 * 1024;          // encrypted upload cap (the store's own limit is 25 MiB)
const MAX_PART_BYTES = 2 * 1024 * 1024;      // one signer's signature and details
const MAX_REASON_BYTES = 4096;               // why a signer declined, encrypted
const MAX_SIGNERS = 6;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;       // also the form of a SHA-256 fingerprint
const TIMES_MS = 15 * 60 * 1000;             // how long the times given for a certificate can be used

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}
function blob(stream) {
  return new Response(stream, { headers: { ...BASE_HEADERS, 'Content-Type': 'application/octet-stream' } });
}
const notFound = () => json({ state: 'gone' }, 404);
// The answer about a document that is no longer waiting: it was signed, or a signer declined.
const finished = who => json({ state: who.meta.no ? 'declined' : 'signed' }, 410);

// When a document's link stops working, and when everything kept for it is gone whatever happens.
// t: the days chosen for the link, kept only when they are not the usual ones.
const linkEnd = meta => meta.at + (meta.t || USUAL_DAYS) * DAY_SECONDS * 1000;
const lastDay = meta => ({ expiration: Math.max(Math.ceil(linkEnd(meta) / 1000) + COLLECT_SECONDS, Math.ceil(Date.now() / 1000) + 3600) });

async function hash(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// Half of it, for documents with several signers: the store allows 1024 bytes of notes per entry.
const shortHash = async token => (await hash(token)).slice(0, 32);

/* ---- the seal ---- */

const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const utf8 = text => new TextEncoder().encode(text);

let sealing = null;      // {k, sign, mac}: the key's name, the signing key and one for the server's own notes
async function sealKeys(env) {
  if (!env.SEAL_KEY) return null;
  if (!sealing) {
    const { k, jwk } = JSON.parse(env.SEAL_KEY);
    sealing = {
      k,
      sign: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
      mac: await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', utf8('easysignlink notes v1\n' + jwk.d)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
    };
  }
  return sealing;
}

// A note the server hands to the page and recognises when it comes back: "<text>.<code>".
async function note(keys, kind, id, text) {
  return text + '.' + b64u(new Uint8Array(await crypto.subtle.sign('HMAC', keys.mac, utf8(kind + '\n' + id + '\n' + text))));
}
async function readNote(keys, kind, id, value) {
  const m = /^([A-Za-z0-9_-]{1,900})\.([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!m) return null;
  const code = Uint8Array.from(atob(m[2].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  return await crypto.subtle.verify('HMAC', keys.mac, code, utf8(kind + '\n' + id + '\n' + m[1])) ? m[1] : null;
}

// Printed on the certificate. It comes from the document's random id but does not reveal it.
async function certificateNumber(id) {
  return (await hash('certificate ' + id)).slice(0, 12).toUpperCase().match(/.{4}/g).join('-');
}

// The first opening is kept as a separate small entry. A new entry can take a minute to be seen
// everywhere, so the page also carries a note of its own opening, and the earlier of the two counts.
async function noteOpened(env, { unit, meta }, at, ctx) {
  if (await env.DOCS.get('e:' + unit)) return;
  count(env, ctx, [['doc', 'opened']]);
  await env.DOCS.put('e:' + unit, String(at), lastDay(meta));
}

// The times for the certificate page, just before it is made. They come back with the signed copy.
// The sender of a document with several signers asks for them once everyone has signed.
async function times(request, env, id) {
  const who = await access(request, env, id), keys = await sealKeys(env);
  if (!who || !keys || (who.owner && !who.meta.m)) return notFound();
  if (who.kind === 's') return finished(who);
  if (who.refused) return refusal(who);
  const facts = { n: await certificateNumber(id), c: who.meta.at };
  if (who.owner) {
    const parts = await readParts(env, id, who.meta);
    if (parts.includes(null)) return json({ state: 'pending' }, 409);
    facts.o = null; facts.s = Date.now(); facts.p = parts.map(p => [p.o, p.s]);
  } else {
    const seen = [Number(await env.DOCS.get('e:' + who.unit)), Number(await readNote(keys, 'opened', who.unit, request.headers.get('X-Opened')))].filter(Boolean);
    facts.o = seen.length ? Math.min(...seen) : null; facts.s = Date.now();
    if (who.meta.m) facts.w = [who.part + 1, who.meta.m.length];
  }
  return json({ ...facts, times: await note(keys, who.owner ? 'final' : 'times', who.unit, b64u(utf8(JSON.stringify(facts)))) });
}

// The seal for a file handed in with its fingerprint and the times given for it: {seal, facts}, or
// null when they are wrong or old. Without a fingerprint there is no seal: {}.
async function sealFor(request, env, kind, unit) {
  const fingerprint = request.headers.get('X-Fingerprint');
  if (fingerprint === null) return {};
  const keys = await sealKeys(env), given = keys && await readNote(keys, kind, unit, request.headers.get('X-Times'));
  const facts = given && JSON.parse(atob(given.replace(/-/g, '+').replace(/_/g, '/')));
  if (!facts || !TOKEN_RE.test(fingerprint) || Date.now() - facts.s > TIMES_MS) return null;
  return { facts, seal: await makeSeal(keys, facts, fingerprint) };
}

// p: [opened, signed] of each signer, in a file with everyone's signatures. w: [number, how many],
// in the copy one of several signers keeps, which has only their own signature.
async function makeSeal(keys, facts, fingerprint) {
  const body = b64u(utf8(JSON.stringify({ v: 1, k: keys.k, n: facts.n, h: fingerprint, c: facts.c, o: facts.o, s: facts.s, ...(facts.p && { p: facts.p }), ...(facts.w && { w: facts.w }) })));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.sign, utf8('easysignlink seal v1\n' + body));
  return body + '.' + b64u(new Uint8Array(signature));
}

function bearer(request) {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') || '');
  return m ? m[1] : null;
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Reads an entry's access hashes without reading its content.
async function peek(env, key) {
  const { value, metadata } = await env.DOCS.getWithMetadata(key, FRESH);
  if (value) await value.cancel();
  return value && metadata ? metadata : null;
}

// What is kept about each part of a document with several signers: {o, s}, or null while it is missing.
function readParts(env, id, meta) { return Promise.all(meta.m.map((_, i) => peek(env, 'p:' + id + ':' + i))); }

// Which signer of several a request comes from. Only the token decides that, never the request's path.
async function accessShared(request, env, id, meta, token) {
  const h = await shortHash(token);
  let part = meta.m.indexOf(h), refused;
  if (meta.ml) {
    part = meta.ml.indexOf(h);
    if (part >= 0) refused = 'password';
    else {
      const link = request.headers.get('X-Link-Token') || '';
      part = TOKEN_RE.test(link) ? meta.ml.indexOf(await shortHash(link)) : -1;
      if (part < 0) return null;
      // One person's wrong guesses do not keep the others out.
      if (env.GUESSES && !(await env.GUESSES.limit({ key: id + ':' + part })).success) refused = 'slow_down';
      else if (meta.m[part] !== h) refused = 'wrong';
    }
  }
  if (part < 0 || Date.now() > linkEnd(meta)) return null;
  const who = { kind: 'd', meta, part, unit: id + ':' + part };
  if (await peek(env, 'p:' + who.unit)) return { ...who, kind: 's' };
  return refused ? { ...who, refused } : { ...who, signer: true };
}

// Which roles a request has for a document: {kind, meta, signer, owner}, looking at the signed copy
// first so a signed document is never offered for signing again. For a document with a password,
// a request that holds the link but not the password gets `refused`: 'password', 'wrong' or 'slow_down'.
// unit: the name the signer's own entries go by; with several signers it includes the signer's number.
async function access(request, env, id) {
  const token = bearer(request);
  if (!token) return null;
  const h = await hash(token);
  for (const kind of ['s', 'd']) {
    const meta = await peek(env, kind + ':' + id);
    if (!meta) continue;
    if (meta.o === h) return { kind, meta, unit: id, owner: true };
    if (meta.x) return meta.x.includes(h.slice(0, 32)) ? { kind, meta, unit: id } : null;
    if (meta.m) return accessShared(request, env, id, meta, token);
    if (meta.l) {
      if (meta.l === h) return { kind, meta, unit: id, refused: 'password' };
      const link = request.headers.get('X-Link-Token') || '';
      if (!TOKEN_RE.test(link) || await hash(link) !== meta.l) return null;
      // Counted before the answer is known, so a right guess past the limit is refused too.
      if (env.GUESSES && !(await env.GUESSES.limit({ key: id })).success) return { kind, meta, unit: id, refused: 'slow_down' };
      return meta.s === h ? { kind, meta, unit: id, signer: true } : { kind, meta, unit: id, refused: 'wrong' };
    }
    if (meta.s === h) return { kind, meta, unit: id, signer: true };
  }
  return null;
}
const refusal = who => json({ state: who.refused }, who.refused === 'slow_down' ? 429 : 403);

// Upload size is checked from the declared length; the body then streams straight into storage.
function bodyProblem(request, max = MAX_BYTES) {
  const len = Number(request.headers.get('Content-Length'));
  if (!request.body || !Number.isInteger(len) || len <= 0) return json({ error: 'empty' }, 411);
  if (len > max) return json({ error: 'too_large', max }, 413);
  return null;
}

async function tooMany(request, env) {
  if (!env.UPLOADS) return false;      // the limiter is optional; without it uploads are not throttled
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { success } = await env.UPLOADS.limit({ key: ip });
  return !success;
}

// How long the sender wants the link to work: {t} for the notes, {} for the usual week, null when not allowed.
function chosenDays(request) {
  const given = request.headers.get('X-Days');
  if (given === null) return {};
  const t = LINK_DAYS.find(d => String(d) === given);
  return t ? (t === USUAL_DAYS ? {} : { t }) : null;
}

// Several signers: a token for each, and with a password a link token for each.
async function createShared(request, env, signers, ctx) {
  const owner = request.headers.get('X-Owner-Token') || '', given = request.headers.get('X-Link-Tokens');
  const links = given === null ? [] : given.split(','), all = [owner, ...signers, ...links];
  if (signers.length < 2 || signers.length > MAX_SIGNERS || (links.length && links.length !== signers.length)
    || !all.every(x => TOKEN_RE.test(x)) || new Set(all).size !== all.length) return json({ error: 'bad_token' }, 400);
  const days = chosenDays(request);
  if (!days) return json({ error: 'bad_days' }, 400);
  const problem = bodyProblem(request);
  if (problem) return problem;
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  const id = newId();
  const meta = { m: await Promise.all(signers.map(shortHash)), ...(links.length && { ml: await Promise.all(links.map(shortHash)) }), o: await hash(owner), at: Date.now(), ...days };
  // The document stays a week after the links stop working, for the sender to collect it.
  await env.DOCS.put('d:' + id, request.body, { ...lastDay(meta), metadata: meta });
  countSent(request, env, ctx, signers.length, links.length > 0, days.t);
  return json({ id, expires: linkEnd(meta) }, 201);
}

function countSent(request, env, ctx, people, password, days) {
  const how = password ? [['how', 'password']] : [];
  // A password makes a second link for a document that was already counted.
  if (request.headers.get('X-Replaces') === '1') { count(env, ctx, how); return; }
  if (request.headers.get('X-Made-From') === 'photos') how.push(['how', 'photos']);
  if (request.headers.get('X-Message') === '1') how.push(['how', 'message']);
  if (days) how.push(['how', 'days:' + days]);
  count(env, ctx, [['doc', 'sent'], ['people', String(people)], ...how]);
}

async function createDoc(request, env, ctx) {
  const several = request.headers.get('X-Signer-Tokens');
  if (several !== null) return createShared(request, env, several.split(','), ctx);
  const signer = request.headers.get('X-Signer-Token') || '', owner = request.headers.get('X-Owner-Token') || '';
  if (!TOKEN_RE.test(signer) || !TOKEN_RE.test(owner) || signer === owner) return json({ error: 'bad_token' }, 400);
  const link = request.headers.get('X-Link-Token');      // only for a document with a password
  if (link !== null && (!TOKEN_RE.test(link) || link === signer || link === owner)) return json({ error: 'bad_token' }, 400);
  const days = chosenDays(request);
  if (!days) return json({ error: 'bad_days' }, 400);
  const problem = bodyProblem(request);
  if (problem) return problem;
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  const id = newId();
  const meta = { s: await hash(signer), o: await hash(owner), at: Date.now(), ...(link && { l: await hash(link) }), ...days };
  await env.DOCS.put('d:' + id, request.body, { expiration: Math.ceil(linkEnd(meta) / 1000), metadata: meta });
  countSent(request, env, ctx, 1, !!link, days.t);
  return json({ id, expires: linkEnd(meta) }, 201);
}

// The document itself, for whoever holds the link (or the sender).
async function readDoc(request, env, id, ctx) {
  const who = await access(request, env, id);
  if (!who) return notFound();
  if (who.kind === 's') return finished(who);
  if (who.refused) return refusal(who);
  const value = await env.DOCS.get('d:' + id, FRESH);
  if (!value) return notFound();
  const res = blob(value), keys = await sealKeys(env);
  if (who.signer && keys) {
    const at = Date.now();
    res.headers.set('X-Opened', await note(keys, 'opened', who.unit, String(at)));
    ctx.waitUntil(noteOpened(env, who, at, ctx).catch(e => console.error(e)));
  }
  return res;
}

// The signer hands in the signed copy; the unsigned one is removed. With the copy's fingerprint and
// the times given for it, the copy gets its seal.
async function submitSigned(request, env, id, ctx) {
  const who = await access(request, env, id);
  if (!who || (who.owner && !who.meta.m && !who.meta.x)) return notFound();
  if (who.kind === 's') return finished(who);
  if (who.refused) return refusal(who);
  if (who.meta.m) return who.owner ? submitFinal(request, env, id, who.meta, ctx) : submitPart(request, env, who, ctx);
  const problem = bodyProblem(request);
  if (problem) return problem;
  const made = await sealFor(request, env, 'times', id);
  if (!made) return json({ error: 'bad_times' }, 400);
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  await env.DOCS.put('s:' + id, request.body, {
    expirationTtl: COLLECT_SECONDS,
    metadata: { ...who.meta, at: Date.now(), ...(made.seal && { seal: made.seal }) },
  });
  await env.DOCS.delete('d:' + id);
  count(env, ctx, [['doc', 'signed']]);
  return json({ state: 'signed', seal: made.seal });
}

// A signer declines, with an encrypted reason (or an encrypted nothing). That ends the document for
// everyone: it is removed with any signatures already given, and only the answer is kept, for the sender.
async function decline(request, env, id, ctx) {
  const who = await access(request, env, id);
  if (!who || who.owner) return notFound();
  if (who.kind === 's') return finished(who);
  if (who.refused) return refusal(who);
  const problem = bodyProblem(request, MAX_REASON_BYTES);
  if (problem) return problem;
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  const { meta } = who, several = meta.m;
  // Of several signers, all are told, also one who has the document open: x holds the tokens they
  // use before and after a password. c: how many they are. by: which of them declined.
  const kept = several ? { o: meta.o, x: [...meta.m, ...(meta.ml || [])], c: several.length, by: who.part } : { s: meta.s, o: meta.o, ...(meta.l && { l: meta.l }) };
  await env.DOCS.put('s:' + id, request.body, { ...lastDay(meta), metadata: { ...kept, at: Date.now(), no: 1 } });
  await Promise.all(['d:' + id, ...(several ? partKeys(id, several.length) : ['e:' + id])].map(key => env.DOCS.delete(key)));
  count(env, ctx, [['doc', 'declined']]);
  return json({ state: 'declined' });
}

// The reason, for the sender.
async function readReason(request, env, id) {
  const who = await access(request, env, id);
  if (!who || !who.owner || !who.meta.no) return notFound();
  const value = await env.DOCS.get('s:' + id, FRESH);
  return value ? blob(value) : notFound();
}

// One of several signers hands in their part. The seal is for the copy that signer keeps, which shows
// what was signed whatever becomes of the document later. The file itself is not sent.
async function submitPart(request, env, who, ctx) {
  const problem = bodyProblem(request, MAX_PART_BYTES);
  if (problem) return problem;
  const made = await sealFor(request, env, 'times', who.unit);
  if (!made) return json({ error: 'bad_times' }, 400);
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  const { o = null, s = Date.now() } = made.facts || {};
  await env.DOCS.put('p:' + who.unit, request.body, { ...lastDay(who.meta), metadata: { o, s } });
  count(env, ctx, [['doc', 'signed']]);
  return json({ state: 'signed', seal: made.seal });
}

// The sender hands in the one file with everybody's signatures; everything it was made of is removed.
async function submitFinal(request, env, id, meta, ctx) {
  if ((await readParts(env, id, meta)).includes(null)) return json({ state: 'pending' }, 409);
  const problem = bodyProblem(request);
  if (problem) return problem;
  const made = await sealFor(request, env, 'final', id);
  if (!made) return json({ error: 'bad_times' }, 400);
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  // x: what is needed to tell the holder of a link that the document was signed, and no more.
  await env.DOCS.put('s:' + id, request.body, {
    ...lastDay(meta), metadata: { o: meta.o, x: meta.ml || meta.m, at: Date.now(), ...(made.seal && { seal: made.seal }) },
  });
  await Promise.all(['d:' + id, ...partKeys(id, meta.m.length)].map(key => env.DOCS.delete(key)));
  count(env, ctx, [['doc', 'collected']]);
  return json({ state: 'signed', seal: made.seal });
}
const partKeys = (id, count) => Array.from({ length: count }, (_, i) => ['p:' + id + ':' + i, 'e:' + id + ':' + i]).flat();

// One signer's part, for the sender.
async function readPart(request, env, id, i) {
  const who = await access(request, env, id);
  if (!who || !who.owner || !who.meta.m || i >= who.meta.m.length) return notFound();
  const value = await env.DOCS.get('p:' + id + ':' + i, FRESH);
  return value ? blob(value) : notFound();
}

async function status(request, env, id) {
  const who = await access(request, env, id);
  if (!who || !who.owner) return json({ state: 'gone' });
  if (who.kind === 'd' && who.meta.m) {
    const parts = (await readParts(env, id, who.meta)).map(Boolean);
    const late = Date.now() > linkEnd(who.meta);
    return json({ state: !parts.includes(false) ? 'ready' : late ? 'expired' : 'pending', parts });
  }
  if (who.meta.no) return json({ state: 'declined', by: who.meta.by });
  return json({ state: who.kind === 's' ? 'signed' : 'pending' });
}

async function readSigned(request, env, id, ctx) {
  const who = await access(request, env, id);
  if (!who || !who.owner || who.kind !== 's' || who.meta.no) return notFound();
  const value = await env.DOCS.get('s:' + id, FRESH);
  if (!value) return notFound();
  const res = blob(value);
  if (who.meta.seal) res.headers.set('X-Seal', who.meta.seal);
  // A document of several people was already counted when its sender put it together.
  if (!who.meta.x) count(env, ctx, [['doc', 'collected']]);
  return res;
}

// The sender removes everything kept for a document: after collecting it, or to cancel it.
async function removeDoc(request, env, id, ctx) {
  const who = await access(request, env, id);
  if (!who || !who.owner) return notFound();
  const several = who.meta.m || who.meta.x;
  await Promise.all(['d:' + id, 's:' + id, ...(several ? partKeys(id, who.meta.c || several.length) : ['e:' + id])].map(key => env.DOCS.delete(key)));
  if (who.kind === 'd' && request.headers.get('X-Replaced') !== '1') count(env, ctx, [['doc', 'cancelled']]);
  return json({ state: 'gone' });
}

// The numbers, for whoever holds the key to them (the private page /numbers).
async function readNumbers(request, env) {
  const given = bearer(request);
  if (!env.NUMBERS_KEY || !env.COUNTS || !given) return notFound();
  if (await hash(given) !== await hash(env.NUMBERS_KEY.trim())) return notFound();      // 256 random bits: guessing is hopeless
  const days = Number(new URL(request.url).searchParams.get('days'));
  return json(await numbers(env, [7, 30, 90, 365].includes(days) ? days : 30));
}

async function api(request, env, path, ctx) {
  const method = request.method;
  if (path === '/api/numbers') return method === 'GET' ? readNumbers(request, env) : json({ error: 'method' }, 405);
  if (path.startsWith('/api/count/')) {
    if (method !== 'POST') return json({ error: 'method' }, 405);
    await ping(request, env, ctx, path.slice('/api/count/'.length));
    return new Response(null, { status: 204, headers: BASE_HEADERS });
  }
  if (path === '/api/docs') return method === 'POST' ? createDoc(request, env, ctx) : json({ error: 'method' }, 405);
  const part = /^\/api\/docs\/([^/]+)\/parts\/([0-9])$/.exec(path);
  if (part && ID_RE.test(part[1])) return method === 'GET' ? readPart(request, env, part[1], +part[2]) : json({ error: 'method' }, 405);
  const m = /^\/api\/docs\/([^/]+)(\/signed|\/status|\/times|\/decline)?$/.exec(path);
  if (!m || !ID_RE.test(m[1])) return notFound();
  const id = m[1], tail = m[2] || '';
  if (tail === '' && method === 'GET') return readDoc(request, env, id, ctx);
  if (tail === '' && method === 'DELETE') return removeDoc(request, env, id, ctx);
  if (tail === '/signed' && method === 'POST') return submitSigned(request, env, id, ctx);
  if (tail === '/signed' && method === 'GET') return readSigned(request, env, id, ctx);
  if (tail === '/decline' && method === 'POST') return decline(request, env, id, ctx);
  if (tail === '/decline' && method === 'GET') return readReason(request, env, id);
  if (tail === '/times' && method === 'GET') return times(request, env, id);
  if (tail === '/status' && method === 'GET') return status(request, env, id);
  return json({ error: 'method' }, 405);
}

const MAIN_HOST = 'easysignlink.com', STATS_HOST = 'stats.easysignlink.com', OLD_HOST = 'sign.oz96155.workers.dev';
const LOCAL_RE = /^(localhost|127\.0\.0\.1|\[::1\])$/;

// The frame in which Google Analytics runs (public/stats.js says why it is apart). It lives at an address of its own,
// can be opened only inside the site's own pages, and is the only page with a policy that lets Google in.
const STATS_RE = /^\/stats(-frame\.js)?$/;
async function statsFrame(request, env, url) {
  const local = LOCAL_RE.test(url.hostname);
  if (!local && url.hostname !== STATS_HOST) return new Response('Not found', { status: 404, headers: BASE_HEADERS });
  const res = await env.ASSETS.fetch(request), out = new Response(res.body, res);
  out.headers.delete('X-Frame-Options');
  out.headers.set('X-Robots-Tag', 'noindex');
  out.headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self' https://www.googletagmanager.com; "
    + "img-src https://www.googletagmanager.com https://*.google-analytics.com; "
    + "connect-src https://www.googletagmanager.com https://*.google-analytics.com https://*.google.com; "
    + "form-action 'none'; base-uri 'none'; frame-ancestors " + (local ? 'http://localhost:*' : 'https://' + MAIN_HOST));
  return out;
}

async function page(request, env, url, ctx) {
  const res = await env.ASSETS.fetch(request);
  if (/^\/numbers(\.html)?$/.test(url.pathname)) {      // the private page: nothing in it is private without the key
    const out = new Response(res.body, res);
    out.headers.set('X-Robots-Tag', 'noindex'); out.headers.set('Cache-Control', 'no-store');
    return out;
  }
  try { await countPage(request, env, ctx, url, res); } catch (e) { console.error('not counted', e); }
  return res;
}

function redirect(url, status) {
  return new Response(null, { status, headers: { ...BASE_HEADERS, Location: url.href } });
}

// Where a page request should go instead, or null to serve it as it is. Browsers carry the link's
// #fragment over a redirect by themselves; it is never seen here.
function pageRedirect(request, url) {
  if (STATS_RE.test(url.pathname) && (url.hostname === STATS_HOST || LOCAL_RE.test(url.hostname))) return null;
  if (LOCAL_RE.test(url.hostname)) return null;
  if (url.hostname === 'www.' + MAIN_HOST || url.hostname === STATS_HOST) { url.protocol = 'https:'; url.hostname = MAIN_HOST; return redirect(url, 301); }
  if (url.protocol === 'http:') { url.protocol = 'https:'; return redirect(url, 301); }
  // The first address keeps its two main pages: a list of sent documents lives in the browser under
  // the address it was made at. The page itself moves on visitors who have no list there.
  const home = url.pathname === '/' || url.pathname === '/en' || url.pathname === '/en/';
  if (url.hostname === OLD_HOST && !home) { url.hostname = MAIN_HOST; return redirect(url, 301); }
  if (url.pathname === '/' && wantsEnglish(request)) { url.pathname = '/en/'; return redirect(url, 302); }
  return null;
}

// The front page is in Hebrew. A visitor from outside Israel whose browser does not list Hebrew gets
// the English one. Choosing a language on the site is a move inside it, so that choice always holds.
// Search engines send no language and see each page as it is.
function wantsEnglish(request) {
  const languages = request.headers.get('Accept-Language') || '';
  if (!/[a-z]/i.test(languages) || /(^|[\s,])(he|iw)\b/i.test(languages)) return false;
  if (request.headers.get('Sec-Fetch-Site') === 'same-origin') return false;
  return !(request.cf && request.cf.country === 'IL');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), path = url.pathname;
    if (url.hostname === STATS_HOST && path.startsWith('/api/')) return new Response('Not found', { status: 404, headers: BASE_HEADERS });
    if (!path.startsWith('/api/')) return pageRedirect(request, url) || (STATS_RE.test(path) ? statsFrame(request, env, url) : page(request, env, url, ctx));
    try {
      return await api(request, env, path, ctx);
    } catch (e) {
      console.error(e);
      return json({ error: 'server' }, 500);
    }
  },
};
