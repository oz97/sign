'use strict';
/* Draws a QR code of a link, all of it on this device: the link holds the document's key, so it is
   never handed to an outside service. Only what the site needs: bytes, error correction level M
   (about 15% of the code can be hidden or dirty) and versions 1 to 10, up to 213 bytes. */
const QR = (() => {
  const TOTAL = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];      // all codewords, by version
  const CHECK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];             // check codewords in each block
  const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const ALIGN = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  const MASKS = [
    (x, y) => (x + y) % 2, (x, y) => y % 2, x => x % 3, (x, y) => (x + y) % 3,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2, (x, y) => x * y % 2 + x * y % 3,
    (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2,
  ];

  // Arithmetic in the field of 256 elements the check codewords are made in.
  const EXP = new Uint8Array(510), LOG = new Uint8Array(256);
  for (let i = 0, v = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = v; LOG[v] = i; v = v << 1 ^ (v & 128 ? 0x11d : 0); }
  const times = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

  function checkWords(data, n) {
    let poly = [1];
    for (let i = 0; i < n; i++) {
      const next = new Array(poly.length + 1).fill(0);
      poly.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= times(c, EXP[i]); });
      poly = next;
    }
    const rest = new Array(n).fill(0);
    for (const b of data) {
      const lead = b ^ rest.shift();
      rest.push(0);
      for (let j = 0; j < n; j++) rest[j] ^= times(poly[j + 1], lead);
    }
    return rest;
  }

  // The codewords in the order they are drawn: the blocks take turns, short ones first.
  function codewords(bytes, version) {
    const blocks = BLOCKS[version], check = CHECK[version], room = TOTAL[version] - blocks * check;
    const bits = [], put = (v, n) => { while (n--) bits.push(v >> n & 1); };
    put(4, 4); put(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    put(0, Math.min(4, room * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);
    const short = Math.floor(room / blocks), longFrom = blocks - room % blocks, parts = [];
    for (let i = 0, at = 0; i < blocks; i++) { const n = short + (i >= longFrom ? 1 : 0); parts.push(data.slice(at, at + n)); at += n; }
    const checks = parts.map(p => checkWords(p, check)), out = [];
    for (let i = 0; i <= short; i++) for (const p of parts) if (i < p.length) out.push(p[i]);
    for (let i = 0; i < check; i++) for (const c of checks) out.push(c[i]);
    return out;
  }

  // The remainder that protects the small notes about the mask and the version.
  function guard(value, n, poly) {
    let v = value << n;
    for (let i = 31 - Math.clz32(v); i >= n; i--) if (v >> i & 1) v ^= poly << i - n;
    return value << n | v;
  }

  // How hard a pattern is to read; the mask with the lowest score is used.
  function penalty(m) {
    const n = m.length;
    let score = 0, dark = 0;
    const lines = [...m, ...m.map((_, x) => m.map(row => row[x]))];
    for (const line of lines) {
      for (let i = 0, run = 0; i < n; i++) {
        run = i && line[i] === line[i - 1] ? run + 1 : 1;
        if (run === 5) score += 3; else if (run > 5) score++;
      }
      const s = '0000' + line.join('') + '0000';
      for (let i = 0; i + 11 <= s.length; i++) if (/^(10111010000|00001011101)/.test(s.substr(i, 11))) score += 40;
    }
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      dark += m[y][x];
      if (x && y && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) score += 3;
    }
    return score + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
  }

  // text -> rows of 0 and 1 (1 is dark), without the empty margin around the code.
  function make(text) {
    const bytes = new TextEncoder().encode(text);
    let version = 1;
    while (version <= 10 && bytes.length + (version < 10 ? 2 : 3) > TOTAL[version] - BLOCKS[version] * CHECK[version]) version++;
    if (version > 10) throw new Error('too long for a code: ' + bytes.length);
    const n = version * 4 + 17, m = Array.from({ length: n }, () => new Array(n).fill(0)), fixed = m.map(row => row.map(() => false));
    const set = (x, y, dark) => { if (x < 0 || y < 0 || x >= n || y >= n) return; m[y][x] = dark ? 1 : 0; fixed[y][x] = true; };
    for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, d !== 2 && d !== 4); }
    }
    const spots = ALIGN[version], last = spots.length - 1;
    spots.forEach((cy, i) => spots.forEach((cx, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
    const note = mask => {      // level M is 00, so the note is the mask's number alone
      const v = guard(mask, 10, 0x537) ^ 0x5412, bit = i => v >> i & 1;
      for (let i = 0; i < 6; i++) set(8, i, bit(i));
      set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
      for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i));
      set(8, n - 8, 1);
    };
    note(0);
    if (version >= 7) {
      const v = guard(version, 12, 0x1f25);
      for (let i = 0; i < 18; i++) { const a = n - 11 + i % 3, b = Math.floor(i / 3); set(a, b, v >> i & 1); set(b, a, v >> i & 1); }
    }
    const words = codewords(bytes, version);
    let at = 0;
    for (let right = n - 1; right > 0; right -= 2) {
      if (right === 6) right = 5;
      const up = (right + 1 & 2) === 0;
      for (let i = 0; i < n; i++) for (const x of [right, right - 1]) {
        const y = up ? n - 1 - i : i;
        if (!fixed[y][x] && at < words.length * 8) { m[y][x] = words[at >> 3] >> 7 - (at & 7) & 1; at++; }
      }
    }
    const flip = mask => { for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && MASKS[mask](x, y) === 0) m[y][x] ^= 1; };
    let best = 0, low = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      note(mask); flip(mask);
      const score = penalty(m);
      if (score < low) { low = score; best = mask; }
      flip(mask);
    }
    note(best); flip(best);
    return m;
  }

  // The code as a picture, dark on white with the margin readers need, whatever the page's colours are.
  function draw(text) {
    const m = make(text), NS = 'http://www.w3.org/2000/svg', size = m.length + 8;
    const svg = document.createElementNS(NS, 'svg'), back = document.createElementNS(NS, 'path'), dots = document.createElementNS(NS, 'path');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size); svg.setAttribute('shape-rendering', 'crispEdges'); svg.setAttribute('aria-hidden', 'true');
    back.setAttribute('fill', '#fff'); back.setAttribute('d', 'M0 0h' + size + 'v' + size + 'H0z');
    let d = '';
    m.forEach((row, y) => { for (let x = 0; x < row.length; x++) if (row[x]) { let w = 1; while (row[x + w]) w++; d += 'M' + (x + 4) + ' ' + (y + 4) + 'h' + w + 'v1h-' + w + 'z'; x += w; } });
    dots.setAttribute('fill', '#000'); dots.setAttribute('d', d);
    svg.append(back, dots);
    return svg;
  }
  return { make, draw };
})();
if (typeof module !== 'undefined') module.exports = QR;
