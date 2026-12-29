/* Storage server for the signing page.

   It keeps encrypted files for a short time and never sees what is in them: the page encrypts
   in the browser, and the key stays in the link's #fragment, which browsers do not send.

   Two entries per document, in the DOCS key-value store:
     d:<id>  the document waiting to be signed
     s:<id>  the signed document waiting for the sender
   Each carries the hashes of two access tokens: the signer's (derived from the link) and the
   owner's (kept on the sender's device). Knowing an id alone does nothing.

   A document with a password also carries the hash of a link token. There the signer's token is
   derived from the link and the password together, so the link alone only gets the answer
   "a password is needed", never the encrypted file, and attempts are limited per document.

   Only POST and DELETE change anything, so link previews and scanners, which send GET, cannot
   use up or remove a document. */

const TTL_SECONDS = 7 * 24 * 3600;           // anything left untouched is removed after a week
const MAX_BYTES = 12 * 1024 * 1024;          // encrypted upload cap (the store's own limit is 25 MiB)
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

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

async function hash(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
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
  const { value, metadata } = await env.DOCS.getWithMetadata(key, { type: 'stream' });
  if (value) await value.cancel();
  return value && metadata ? metadata : null;
}

// Which roles a request has for a document: {kind, meta, signer, owner}, looking at the signed copy
// first so a signed document is never offered for signing again. For a document with a password,
// a request that holds the link but not the password gets `refused`: 'password', 'wrong' or 'slow_down'.
async function access(request, env, id) {
  const token = bearer(request);
  if (!token) return null;
  const h = await hash(token);
  for (const kind of ['s', 'd']) {
    const meta = await peek(env, kind + ':' + id);
    if (!meta) continue;
    if (meta.o === h) return { kind, meta, owner: true };
    if (meta.l) {
      if (meta.l === h) return { kind, meta, refused: 'password' };
      const link = request.headers.get('X-Link-Token') || '';
      if (!TOKEN_RE.test(link) || await hash(link) !== meta.l) return null;
      // Counted before the answer is known, so a right guess past the limit is refused too.
      if (env.GUESSES && !(await env.GUESSES.limit({ key: id })).success) return { kind, meta, refused: 'slow_down' };
      return meta.s === h ? { kind, meta, signer: true } : { kind, meta, refused: 'wrong' };
    }
    if (meta.s === h) return { kind, meta, signer: true };
  }
  return null;
}
const refusal = who => json({ state: who.refused }, who.refused === 'slow_down' ? 429 : 403);

// Upload size is checked from the declared length; the body then streams straight into storage.
function bodyProblem(request) {
  const len = Number(request.headers.get('Content-Length'));
  if (!request.body || !Number.isInteger(len) || len <= 0) return json({ error: 'empty' }, 411);
  if (len > MAX_BYTES) return json({ error: 'too_large', max: MAX_BYTES }, 413);
  return null;
}

async function tooMany(request, env) {
  if (!env.UPLOADS) return false;      // the limiter is optional; without it uploads are not throttled
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { success } = await env.UPLOADS.limit({ key: ip });
  return !success;
}

async function createDoc(request, env) {
  const signer = request.headers.get('X-Signer-Token') || '', owner = request.headers.get('X-Owner-Token') || '';
  if (!TOKEN_RE.test(signer) || !TOKEN_RE.test(owner) || signer === owner) return json({ error: 'bad_token' }, 400);
  const link = request.headers.get('X-Link-Token');      // only for a document with a password
  if (link !== null && (!TOKEN_RE.test(link) || link === signer || link === owner)) return json({ error: 'bad_token' }, 400);
  const problem = bodyProblem(request);
  if (problem) return problem;
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  const id = newId();
  await env.DOCS.put('d:' + id, request.body, {
    expirationTtl: TTL_SECONDS,
    metadata: { s: await hash(signer), o: await hash(owner), at: Date.now(), ...(link && { l: await hash(link) }) },
  });
  return json({ id, expires: Date.now() + TTL_SECONDS * 1000 }, 201);
}

// The document itself, for whoever holds the link (or the sender).
async function readDoc(request, env, id) {
  const who = await access(request, env, id);
  if (!who) return notFound();
  if (who.kind === 's') return json({ state: 'signed' }, 410);
  if (who.refused) return refusal(who);
  const value = await env.DOCS.get('d:' + id, { type: 'stream' });
  return value ? blob(value) : notFound();
}

// The signer hands in the signed copy; the unsigned one is removed.
async function submitSigned(request, env, id) {
  const who = await access(request, env, id);
  if (!who || who.owner) return notFound();
  if (who.kind === 's') return json({ state: 'signed' }, 410);
  if (who.refused) return refusal(who);
  const problem = bodyProblem(request);
  if (problem) return problem;
  if (await tooMany(request, env)) return json({ error: 'slow_down' }, 429);
  await env.DOCS.put('s:' + id, request.body, {
    expirationTtl: TTL_SECONDS,
    metadata: { ...who.meta, at: Date.now() },
  });
  await env.DOCS.delete('d:' + id);
  return json({ state: 'signed' });
}

async function status(request, env, id) {
  const who = await access(request, env, id);
  if (!who || !who.owner) return json({ state: 'gone' });
  return json({ state: who.kind === 's' ? 'signed' : 'pending' });
}

async function readSigned(request, env, id) {
  const who = await access(request, env, id);
  if (!who || !who.owner || who.kind !== 's') return notFound();
  const value = await env.DOCS.get('s:' + id, { type: 'stream' });
  return value ? blob(value) : notFound();
}

// The sender removes everything kept for a document: after collecting it, or to cancel it.
async function removeDoc(request, env, id) {
  const who = await access(request, env, id);
  if (!who || !who.owner) return notFound();
  await Promise.all([env.DOCS.delete('d:' + id), env.DOCS.delete('s:' + id)]);
  return json({ state: 'gone' });
}

async function api(request, env, path) {
  const method = request.method;
  if (path === '/api/docs') return method === 'POST' ? createDoc(request, env) : json({ error: 'method' }, 405);
  const m = /^\/api\/docs\/([^/]+)(\/signed|\/status)?$/.exec(path);
  if (!m || !ID_RE.test(m[1])) return notFound();
  const id = m[1], tail = m[2] || '';
  if (tail === '' && method === 'GET') return readDoc(request, env, id);
  if (tail === '' && method === 'DELETE') return removeDoc(request, env, id);
  if (tail === '/signed' && method === 'POST') return submitSigned(request, env, id);
  if (tail === '/signed' && method === 'GET') return readSigned(request, env, id);
  if (tail === '/status' && method === 'GET') return status(request, env, id);
  return json({ error: 'method' }, 405);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, path);
    } catch (e) {
      console.error(e);
      return json({ error: 'server' }, 500);
    }
  },
};
