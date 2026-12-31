'use strict';

/* The seal of a signed document, shared by the signing page and the page that checks documents.

   The server signs a short text with a key only it has: the fingerprint (SHA-256) of the finished
   file, the certificate number and the times. That text and its signature are written after the end
   of the PDF, in a comment that PDF programs skip. Checking needs only the file and the public key
   below, so it happens in the browser and nothing is sent anywhere. */

const Seal = (() => {
  const MARK = '\n%EasySignLink-Seal:';
  const TAIL_RE = /^\n%EasySignLink-Seal:([A-Za-z0-9_-]{40,700}\.[A-Za-z0-9_-]{86})\nstartxref\n(\d{1,12})\n%%EOF\n$/;
  const LABEL = 'easysignlink seal v1\n';
  // Public keys by name. A key that is replaced stays here, so older documents can still be checked.
  // "dev" belongs to the test server and counts only there.
  const KEYS = {
    1: { x: 'bWtCsYISsBQyHSoqnCLxVFAYHEBnx-63On_n94QbeSk', y: 'NvAbbQ0QjvMlFTMKQ0OcXwaxdIFWMsESSVk8KEsG2Rc' },
    dev: { x: 'QgWEF1lI3hUFctI4fOf26k4S3fbrZZxvd-6DzwV7vO0', y: '6aC8G16RZPXSfBXa-8bhsDQAFMTM83qny2YuhQSs4QM' },
  };
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  const bytesOf = text => Uint8Array.from(text, c => c.charCodeAt(0));
  const textOf = bytes => Array.from(bytes, b => String.fromCharCode(b)).join('');
  const fromB64u = text => bytesOf(atob(text.replace(/-/g, '+').replace(/_/g, '/')));
  const toB64u = bytes => btoa(textOf(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function fingerprint(bytes) { return toB64u(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))); }

  // The facts in a seal {k, n, h, c, o, s}, or null when the site's key did not sign it. A browser
  // that cannot check at all throws, so that is never mistaken for a changed document.
  async function read(seal) {
    const [body, signature] = seal.split('.');
    let facts, code;
    try { facts = JSON.parse(textOf(fromB64u(body))); code = fromB64u(signature); } catch (e) { return null; }
    if (!facts || typeof facts.k !== 'string' || !Object.prototype.hasOwnProperty.call(KEYS, facts.k) || (facts.k === 'dev' && !LOCAL)) return null;
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', ...KEYS[facts.k] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, code, bytesOf(LABEL + body)) ? facts : null;
  }

  // Where the PDF's own table starts. It is repeated after the seal, because PDF programs look for
  // it at the very end of a file.
  function tableStart(bytes) {
    const all = [...textOf(bytes.subarray(Math.max(0, bytes.length - 2048))).matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
    return all.length ? all[all.length - 1][1] : null;
  }

  // The finished file: the PDF with its seal. Null when the seal does not belong to this PDF.
  async function attach(bytes, seal) {
    const facts = await read(seal), start = tableStart(bytes);
    if (!facts || start === null || facts.h !== await fingerprint(bytes)) return null;
    const tail = bytesOf(MARK + seal + '\nstartxref\n' + start + '\n%%EOF\n');
    const out = new Uint8Array(bytes.length + tail.length);
    out.set(bytes); out.set(tail, bytes.length);
    return out;
  }

  function lastMark(bytes) {
    const mark = bytesOf(MARK);
    for (let i = bytes.length - mark.length; i >= 0; i--) {
      let k = 0;
      while (k < mark.length && bytes[i + k] === mark[k]) k++;
      if (k === mark.length) return i;
    }
    return -1;
  }

  // {state: 'same', facts} | {state: 'changed'} | {state: 'none'} (no seal in the file).
  async function check(bytes) {
    const at = lastMark(bytes);
    if (at < 0) return { state: 'none' };
    // Nothing may follow the seal, and nothing in it may differ, or something was added later.
    const tail = bytes.length - at < 2048 ? TAIL_RE.exec(textOf(bytes.subarray(at))) : null;
    if (!tail) return { state: 'changed' };
    const body = bytes.subarray(0, at), facts = await read(tail[1]);
    if (!facts || tail[2] !== tableStart(body) || facts.h !== await fingerprint(body)) return { state: 'changed' };
    return { state: 'same', facts };
  }

  // A moment, with the distance from UTC, so it means the same in every country.
  function when(ms, en) {
    const d = new Date(ms), two = n => String(n).padStart(2, '0'), off = -d.getTimezoneOffset(), abs = Math.abs(off);
    const day = en ? d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + ' ' + d.getFullYear()
      : two(d.getDate()) + '.' + two(d.getMonth() + 1) + '.' + d.getFullYear();
    return day + ', ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ' (UTC' + (off < 0 ? '-' : '+') + two(Math.floor(abs / 60)) + ':' + two(abs % 60) + ')';
  }

  return { fingerprint, attach, check, when };
})();
