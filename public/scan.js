'use strict';

/* Turns a photo of a page into a picture that looks scanned: finds the four corners of the page,
   straightens it by them and by its lines of writing, and evens out the light so that the paper is white. Only pixels go in and out.
   It runs in a worker started by app.js, on this device; nothing is sent anywhere.

   Pictures are RGBA bytes. Corners are [[x, y] x 4] as fractions of the photo, in the order
   top left, top right, bottom right, bottom left. */

const Scan = (() => {
  const WHOLE = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const hyp = Math.hypot, lim = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  // A smaller copy, each pixel the average of the ones it covers.
  function shrink(data, w, h, long) {
    const k = Math.max(w, h) / long;
    if (k <= 1) return { data, w, h };
    const W = Math.max(1, Math.round(w / k)), H = Math.max(1, Math.round(h / k)), out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      const y0 = Math.floor(y * h / H), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / H));
      for (let x = 0; x < W; x++) {
        const x0 = Math.floor(x * w / W), x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / W));
        let r = 0, g = 0, b = 0;
        for (let j = y0; j < y1; j++) for (let i = x0, o = (j * w + x0) * 4; i < x1; i++, o += 4) { r += data[o]; g += data[o + 1]; b += data[o + 2]; }
        const n = (y1 - y0) * (x1 - x0), o = (y * W + x) * 4;
        out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
      }
    }
    return { data: out, w: W, h: H };
  }

  /* ---------- finding the page ---------- */

  function soften(src, w, h) {
    const mid = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = y * w + x, a = x ? o - 1 : o, b = x < w - 1 ? o + 1 : o;
      mid[o] = (src[a] + 2 * src[o] + src[b]) / 4;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = y * w + x, a = y ? o - w : o, b = y < h - 1 ? o + w : o;
      out[o] = (mid[a] + 2 * mid[o] + mid[b]) / 4;
    }
    return out;
  }

  // Where the picture changes sharply, and in which direction. The colour channel that changes most counts.
  function edges(data, w, h) {
    const n = w * h, ch = [0, 1, 2].map(c => { const p = new Float32Array(n); for (let i = 0; i < n; i++) p[i] = data[i * 4 + c]; return soften(soften(p, w, h), w, h); });
    const gx = new Float32Array(n), gy = new Float32Array(n), mag = new Float32Array(n), light = new Float32Array(n);
    for (let i = 0; i < n; i++) light[i] = 0.3 * ch[0][i] + 0.59 * ch[1][i] + 0.11 * ch[2][i];
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const o = y * w + x;
      for (const p of ch) {
        const dx = (p[o + 1] - p[o - 1]) * 2 + p[o + 1 - w] - p[o - 1 - w] + p[o + 1 + w] - p[o - 1 + w];
        const dy = (p[o + w] - p[o - w]) * 2 + p[o + w - 1] - p[o - w - 1] + p[o + w + 1] - p[o - w + 1];
        const m = hyp(dx, dy) / 8;
        if (m > mag[o]) { mag[o] = m; gx[o] = dx / 8 / m; gy[o] = dy / 8 / m; }
      }
    }
    const thin = new Float32Array(n);      // only the crest of each edge
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const o = y * w + x, m = mag[o];
      if (m < 1.2) continue;
      const sx = Math.round(gx[o]), sy = Math.round(gy[o]), d = sy * w + sx;
      if (m >= mag[o + d] && m >= mag[o - d]) thin[o] = m;
    }
    return { gx, gy, mag, thin, light, ch };
  }

  // Straight lines that could be a side of the page, as x·c + y·s = r, with (c, s) pointing to the lighter
  // side. In four lists: top, right, bottom, left. A line of writing is as light on both sides, so it counts for little.
  function lines(e, w, h) {
    const A = 360, R = Math.ceil(hyp(w, h)), W = 2 * R + 1, acc = new Float32Array(A * W), cos = [], sin = [];
    for (let a = 0; a < A; a++) { cos.push(Math.cos(a * Math.PI / 180)); sin.push(Math.sin(a * Math.PI / 180)); }
    const wide = soften(soften(soften(e.light, w, h), w, h), w, h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const o = y * w + x, m = e.thin[o];
      if (!m) continue;
      let gx = e.gx[o], gy = e.gy[o], ax = lim(Math.round(x + gx * 7), 0, w - 1), ay = lim(Math.round(y + gy * 7), 0, h - 1), bx = lim(Math.round(x - gx * 7), 0, w - 1), by = lim(Math.round(y - gy * 7), 0, h - 1);
      const p = wide[ay * w + ax], q = wide[by * w + bx], step = Math.abs(p - q) / Math.max(40, p, q);
      if (q > p) { gx = -gx; gy = -gy; }
      const at = Math.round(Math.atan2(gy, gx) * 180 / Math.PI), vote = Math.min(1, m / 5) * (0.12 + 0.88 * Math.min(1, step / 0.1));
      for (let d = -5; d <= 5; d++) {
        const a = ((at + d) % A + A) % A, r = x * cos[a] + y * sin[a] + R, i = Math.floor(r), f = r - i;
        acc[a * W + i] += vote * (1 - f); acc[a * W + i + 1] += vote * f;
      }
    }
    const found = [], least = Math.min(w, h) * 0.06;
    for (let a = 0; a < A; a++) for (let q = 2; q < W - 2; q++) {
      const v = acc[a * W + q];
      if (v < least) continue;
      let top = true;
      for (let da = -3; da <= 3 && top; da++) for (let dq = -2; dq <= 2; dq++) {
        const o = ((a + da + A) % A) * W + q + dq;
        if (acc[o] > v || (acc[o] === v && (da < 0 || (!da && dq < 0)))) { top = false; break; }
      }
      if (top) found.push({ c: cos[a], s: sin[a], r: q - R, v });
    }
    found.sort((p, q) => q.v - p.v);
    // Each line is laid again through the edge points along it, and duplicates are dropped.
    const kept = [];
    for (const l of found.slice(0, 160)) {
      if (kept.length > 70) break;
      for (let round = 0; round < 7; round++) {
        let k = 0, mx = 0, my = 0, xx = 0, xy = 0, yy = 0; const reach = [4, 4, 3.4, 3, 2.4, 1.9, 1.6][round], flat = Math.abs(l.s) > Math.abs(l.c), power = [];
        for (let i = 1; i < (flat ? w : h) - 1; i++) {
          const mid = flat ? (l.r - i * l.c) / l.s : (l.r - i * l.s) / l.c;
          for (let j = Math.ceil(mid - reach); j <= mid + reach; j++) {
            if (j < 1 || j >= (flat ? h : w) - 1) continue;
            const x = flat ? i : j, y = flat ? j : i, o = y * w + x, v = e.thin[o];
            if (!v || Math.abs(e.gx[o] * l.c + e.gy[o] * l.s) < 0.95) continue;
            const g = Math.min(v, 14); k += g; mx += g * x; my += g * y; xx += g * x * x; xy += g * x * y; yy += g * y * y; power.push(v);
          }
        }
        if (power.length < 12) break;
        mx /= k; my /= k; xx = xx / k - mx * mx; xy = xy / k - mx * my; yy = yy / k - my * my;
        const turn = Math.atan2(2 * xy, xx - yy) / 2; let c = -Math.sin(turn), z = Math.cos(turn);
        if (c * l.c + z * l.s < 0) { c = -c; z = -z; }
        if (c * l.c + z * l.s < 0.99) break;
        power.sort((a, b) => a - b);
        l.c = c; l.s = z; l.r = mx * c + my * z; l.power = power[Math.floor(power.length * 0.6)];
      }
      if (!kept.some(o => o.c * l.c + o.s * l.s > 0.9995 && Math.abs(o.r - l.r) < 1.2)) kept.push(l);
    }
    const facing = [l => l.s > Math.abs(l.c), l => -l.c >= Math.abs(l.s), l => -l.s > Math.abs(l.c), l => l.c >= Math.abs(l.s)];
    const rim = [{ c: 0, s: 1, r: 0 }, { c: -1, s: 0, r: 1 - w }, { c: 0, s: -1, r: 1 - h }, { c: 1, s: 0, r: 0 }];
    // A dark heading can make a side of the page darker than the table: a few lines that face the other way are tried too.
    return facing.map((f, i) => [...kept.filter(f).slice(0, 14), ...kept.filter(facing[(i + 2) % 4]).slice(0, 5).map(l => ({ c: -l.c, s: -l.s, r: -l.r, v: l.v, power: l.power, back: true })), { ...rim[i], rim: true }]);
  }

  function cross(a, b) {
    const d = a.c * b.s - b.c * a.s;
    return Math.abs(d) < 0.2 ? null : [(a.r * b.s - b.r * a.s) / d, (a.c * b.r - b.c * a.r) / d];
  }

  // Which parts of the picture could be paper: a grid of the lightest colour in each 8-pixel square, for paperIn().
  function squares(e, w, h) {
    const S = 8, W = Math.floor(w / S), H = Math.floor(h / S), col = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let top = -1, at = 0;
      for (let j = 1; j < S; j += 2) for (let i = 1; i < S; i += 2) { const o = (y * S + j) * w + x * S + i; if (e.light[o] > top) { top = e.light[o]; at = o; } }
      col.push([top, e.ch[0][at] / Math.max(20, top), e.ch[1][at] / Math.max(20, top), e.ch[2][at] / Math.max(20, top)]);
    }
    return { S, W, H, col };
  }
  // The part of a four-sided area that looks like one sheet: the shade may differ, the tint may not.
  function paperIn(g, q) {
    const got = [];
    for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) {
      const X = (x + 0.5) * g.S, Y = (y + 0.5) * g.S; let ok = true;
      for (let c = 0; c < 4 && ok; c++) { const p = q[c], n = q[(c + 1) % 4], len = hyp(n[0] - p[0], n[1] - p[1]); if (((n[0] - p[0]) * (Y - p[1]) - (n[1] - p[1]) * (X - p[0])) / len < 5) ok = false; }
      if (ok) got.push(g.col[y * g.W + x]);
    }
    if (got.length < 12) return 0;
    const mid = c => { const v = got.map(s => s[c]).sort((a, b) => a - b); return v[c ? v.length >> 1 : Math.floor(v.length * 0.75)]; }, m = [0, 1, 2, 3].map(mid);
    let n = 0; for (const s of got) if (s[0] > m[0] * 0.42 && Math.abs(s[1] - m[1]) < 0.09 && Math.abs(s[2] - m[2]) < 0.07 && Math.abs(s[3] - m[3]) < 0.1) n++;
    return n / got.length;
  }

  // Is there an edge along the line at this point? 0 to 1.
  function onEdge(e, w, h, x, y, c, s, power, reach) {
    let on = 0;
    for (let d = -reach; d <= reach; d++) {
      const X = Math.round(x + c * d), Y = Math.round(y + s * d);
      if (X < 1 || Y < 1 || X >= w - 1 || Y >= h - 1) continue;
      const o = Y * w + X;
      if (e.thin[o] && Math.abs(e.gx[o] * c + e.gy[o] * s) > 0.94) on = Math.max(on, Math.min(1, e.thin[o] / lim((power || 6) * 0.4, 2.5, 9)));
    }
    return on;
  }

  // How well one side of a candidate, from p to q along a line, sits on a real edge. hit: the part of it with an edge.
  // step: how much lighter the paper is than what lies beyond. past: whether the edge goes on beyond either
  // corner, which means that the corner is not the page's. even: the paper does not change suddenly along it.
  function side(e, w, h, l, p, q) {
    const len = hyp(q[0] - p[0], q[1] - p[1]), n = Math.max(12, Math.round(len / 3)), tx = (q[0] - p[0]) / len, ty = (q[1] - p[1]) / len;
    const steps = [], beyond = [], parts = [0, 0, 0, 0, 0, 0, 0, 0]; let hit = 0, lit = 0;
    const get = (x, y) => (x < 0 || y < 0 || x > w - 1 || y > h - 1 || e.out[Math.round(y) * w + Math.round(x)] ? -1 : e.light[Math.round(y) * w + Math.round(x)]);
    const outside = (x, y) => [-7, 0, 7].some(f => e.out[Math.round(y + l.s * f) * w + Math.round(x + l.c * f)]);
    for (let i = 0; i < n; i++) {
      const f = (i + 0.5) / n, x = p[0] + (q[0] - p[0]) * f, y = p[1] + (q[1] - p[1]) * f;
      if (!l.rim) hit += onEdge(e, w, h, x, y, l.c, l.s, l.power, 2);
      const a = Math.max(get(x + l.c * 5, y + l.s * 5), get(x + l.c * 7, y + l.s * 7)), b = get(x - l.c * 5, y - l.s * 5);
      parts[Math.floor(f * 8)] = Math.max(parts[Math.floor(f * 8)], a);
      if (a < 0 || b < 0) continue;
      if (i % 4 === 1) { const o = Math.round(y - l.s * 6) * w + Math.round(x - l.c * 6); if (x - l.c * 6 > 0 && x - l.c * 6 < w - 1 && y - l.s * 6 > 0 && y - l.s * 6 < h - 1) beyond.push([e.ch[0][o], e.ch[1][o], e.ch[2][o]]); }
      steps.push((a - b) / Math.max(40, a, b)); if (a > b) lit++;
    }
    steps.sort((a, b) => a - b);
    let even = 1; for (let i = 1; i < 8; i++) even = Math.min(even, Math.min(parts[i], parts[i - 1]) / Math.max(1, parts[i], parts[i - 1]));
    const past = [0, 0], far = lim(len * 0.12, 9, 24);
    if (!l.rim) [[p, -1], [q, 1]].forEach(([z, way], i) => {
      let k = 0, on = 0; const a = [0, 0, 0], b = [0, 0, 0];
      for (let d = 5; d < far; d += 1.5) {
        const x = z[0] + tx * d * way, y = z[1] + ty * d * way; if (x < 8 || y < 8 || x > w - 9 || y > h - 9 || outside(x, y)) break;
        k++; on += onEdge(e, w, h, x, y, l.c, l.s, l.power, 6);
        for (let f = 3; f <= 7; f += 2) for (let c = 0; c < 3; c++) { a[c] += e.ch[c][Math.round(y + l.s * f) * w + Math.round(x + l.c * f)]; b[c] += e.ch[c][Math.round(y - l.s * f) * w + Math.round(x - l.c * f)]; }
      }
      // It is the same edge only if there is something else than the table beside it: the grain of a wooden table has lines too.
      const differ = (u, v) => Math.max(...u.map((z, c) => Math.abs(z - v[c]) / Math.max(120, z, v[c])));
      if (k > 3) { const A = a.map(v => v / k / 3), near = Math.min(differ(A, b.map(v => v / k / 3)), ...beyond.map(v => differ(A, v))); past[i] = on / k * Math.min(1, Math.max(0, near - 0.06) / 0.12); }
    });
    return { hit: hit / n, step: steps.length > n / 3 ? steps[steps.length >> 1] : null, lit: steps.length ? lit / steps.length : 0, paper: [...parts].sort((a, b) => a - b)[5], even, past: Math.max(...past), tint: tintOf(beyond), len };
  }

  // The typical tint of what lies beyond a side, whatever the light.
  function tintOf(list) {
    if (list.length < 4) return null;
    return [0, 1, 2].map(c => { const v = list.map(p => p[c] / Math.max(25, 0.3 * p[0] + 0.59 * p[1] + 0.11 * p[2])).sort((a, b) => a - b); return v[v.length >> 1]; });
  }

  // out: marks the parts that are not photo (see fill), if there are any. Nothing is looked for there.
  function find(data, w, h, out) {
    const small = shrink(data, w, h, 340), sw = small.w, sh = small.h, e = edges(small.data, sw, sh);
    e.out = new Uint8Array(sw * sh);
    if (out) {
      const at = (x, y) => out[lim(Math.round((y + 0.5) * h / sh - 0.5), 0, h - 1) * w + lim(Math.round((x + 0.5) * w / sw - 0.5), 0, w - 1)];
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (at(x, y) || at(x - 2, y) || at(x + 2, y) || at(x, y - 2) || at(x, y + 2)) { e.out[y * sw + x] = 1; e.thin[y * sw + x] = 0; }
    }
    const sides = lines(e, sw, sh), [T, R, B, L] = sides, N = 24;
    const spots = new Map(), known = new Map(), inside = p => p && p[0] > -4 && p[1] > -4 && p[0] < sw + 3 && p[1] < sh + 3;
    // the crossing of line i of one list with line j of the next one
    const corner = (k, i, j) => { const key = (k * N + i) * N + j; let p = spots.get(key); if (p === undefined) { p = cross(sides[k][i], sides[(k + 1) % 4][j]); if (!inside(p)) p = null; spots.set(key, p); } return p; };
    const along = (k, before, i, after, p, q) => { const key = ((k * N + before) * N + i) * N + after; let s = known.get(key); if (!s) { s = side(e, sw, sh, sides[k][i], p, q); known.set(key, s); } return s; };
    const grid = squares(e, sw, sh), few = [];
    for (let i = 0; i < T.length; i++) for (let j = 0; j < R.length; j++) {
      const tr = corner(0, i, j); if (!tr) continue;
      for (let k = 0; k < B.length; k++) {
        const br = corner(1, j, k); if (!br || br[1] - tr[1] < sh * 0.2) continue;
        for (let m = 0; m < L.length; m++) {
          const rims = !!T[i].rim + !!R[j].rim + !!B[k].rim + !!L[m].rim, backs = !!T[i].back + !!R[j].back + !!B[k].back + !!L[m].back;
          if (rims > 2 || backs > 1) continue;
          const bl = corner(2, k, m), tl = corner(3, m, i); if (!bl || !tl || tr[0] - tl[0] < sw * 0.2) continue;
          const q = [tl, tr, br, bl];
          let area = 0, ok = true;
          for (let c = 0; c < 4; c++) {
            const p = q[c], n = q[(c + 1) % 4], z = q[(c + 2) % 4], ux = n[0] - p[0], uy = n[1] - p[1], vx = z[0] - n[0], vy = z[1] - n[1];
            area += p[0] * n[1] - n[0] * p[1];
            if ((ux * vy - uy * vx) / (hyp(ux, uy) * hyp(vx, vy) || 1) < 0.72) { ok = false; break; }      // every corner between 45 and 135 degrees
          }
          area /= 2 * sw * sh;
          if (!ok || area < 0.15) continue;
          const all = [along(0, m, i, j, tl, tr), along(1, i, j, k, tr, br), along(2, j, k, m, br, bl), along(3, k, m, i, bl, tl)], who = [T[i], R[j], B[k], L[m]];
          if (Math.min(all[0].len, all[2].len) < 0.5 * Math.max(all[0].len, all[2].len) || Math.min(all[1].len, all[3].len) < 0.5 * Math.max(all[1].len, all[3].len)) continue;
          let sum = 0, long = 0, worst = 1, step = 1, even = 1, past = 0, lo = 255, hi = 0;
          for (let c = 0; c < 4; c++) {
            const s = all[c];
            let mark = 0.45;
            if (!who[c].rim) {
              if (s.hit < 0.35 || s.step === null) { ok = false; break; }
              const up = who[c].back ? -s.step : s.step;
              if (up < 0.01 || (who[c].back && (s.hit < 0.8 || up < 0.05))) { ok = false; break; }
              mark = s.hit * s.hit * (0.6 + 0.4 * Math.min(1, up / 0.1)) * (who[c].back ? 0.8 : 0.6 + 0.4 * s.lit);
              worst = Math.min(worst, s.hit); step = Math.min(step, up); past = Math.max(past, s.past);
            }
            if (who[c].rim) even = Math.min(even, s.even);
            if (!who[c].back) { lo = Math.min(lo, s.paper); hi = Math.max(hi, s.paper); }
            sum += mark * s.len; long += s.len;
          }
          if (!ok) continue;
          const mark = sum / long, alike = lo / Math.max(1, hi), score = mark + 0.3 * Math.sqrt(area) + 0.15 * alike - 0.45 * Math.max(0, past - 0.3) - 0.5 * Math.max(0, 0.85 - even);
          few.push({ score, all, q, rims, backs, worst, step, even, alike, past, area, mark, who });
          if (few.length > 400) { few.sort((a, b) => b.score - a.score); few.length = 60; }
        }
      }
    }
    few.sort((a, b) => b.score - a.score);
    let best = null;
    for (const f of few.slice(0, 60)) { f.sheet = paperIn(grid, f.q); f.score += 0.6 * f.sheet; if (!best || f.score > best.score) best = f; }
    // When in doubt the whole photo is kept and the person is asked to mark the corners: a part of a contract cut off unnoticed would be worse.
    // Beyond one side there is a colour found beyond no other: likely a coloured heading, and the page goes on.
    const odd = !!best && best.all.some((a, i) => a.tint && best.all.filter((b, k) => k !== i && b.tint).length > 1 && best.all.every((b, k) => k === i || !b.tint || Math.max(...a.tint.map((v, c) => Math.abs(v - b.tint[c]))) > 0.45));
    const sure = !!best && !odd && best.worst > 0.6 && best.mark > 0.77 && best.step > 0.02 && best.past < 0.4 && best.even > 0.8 && best.alike > 0.2 && best.sheet > 0.6 && best.rims < 2;
    const near = best && best.mark > 0.55 && !odd ? refine(data, w, h, best.q.map(p => [(p[0] + 0.5) / sw, (p[1] + 0.5) / sh]), best.who.map(l => !!l.rim)) : null;
    // guess: where to put the corners at first when the person marks them
    return { corners: sure ? near : WHOLE, sure, near, fitted: true, guess: near || [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]], info: best };
  }

  // The sides were found on a small copy. Each is now fitted again on a larger one.
  // room: how far beyond the photo a corner may be (part of its size).
  function refine(data, w, h, corners, rims, room = 0) {
    const big = shrink(data, w, h, 1300), W = big.w, H = big.h, d = big.data, q = corners.map(p => [p[0] * W, p[1] * H]), reach = Math.ceil(Math.max(W, H) / 340 * 2.2) + 2;
    const at = (x, y) => { const o = (lim(Math.round(y), 0, H - 1) * W + lim(Math.round(x), 0, W - 1)) * 4; return [d[o], d[o + 1], d[o + 2]]; };
    const fit = q.map((p, i) => {
      const n = q[(i + 1) % 4], len = hyp(n[0] - p[0], n[1] - p[1]), tx = (n[0] - p[0]) / len, ty = (n[1] - p[1]) / len, nx = -ty, ny = tx, pts = [];
      if (!rims[i]) for (let k = 0; k < 120; k++) {
        const f = 0.03 + 0.94 * k / 119, x = p[0] + (n[0] - p[0]) * f, y = p[1] + (n[1] - p[1]) * f;
        let top = 0, where = 0;
        for (let s = -reach; s <= reach; s++) {
          let g = 0;
          for (let c = 0; c < 3; c++) {
            let v = 0;
            for (const along of [-2, 0, 2]) for (const far of [1, 2, 3]) v += at(x + nx * (s + far) + tx * along, y + ny * (s + far) + ty * along)[c] - at(x + nx * (s - far) + tx * along, y + ny * (s - far) + ty * along)[c];
            g = Math.max(g, Math.abs(v) / 9);
          }
          g *= 1 - 0.3 * Math.abs(s) / reach;
          if (g > top) { top = g; where = s; }
        }
        if (top > 3) pts.push([k / 119, where]);
      }
      // offset = m·f + b, by the pair of points that most others agree with, then averaged over those
      let m = 0, b = 0, votes = 0;
      for (let u = 0; u < pts.length; u += 3) for (let v = u + 20; v < pts.length; v += 4) {
        const M = (pts[v][1] - pts[u][1]) / (pts[v][0] - pts[u][0]), B = pts[u][1] - M * pts[u][0];
        if (Math.abs(M) > reach) continue;
        let c = 0; for (const z of pts) if (Math.abs(z[1] - M * z[0] - B) < 1.3) c++;
        if (c > votes) { votes = c; m = M; b = B; }
      }
      if (votes < 40) { m = b = 0; } else {
        let n0 = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
        for (const z of pts) if (Math.abs(z[1] - m * z[0] - b) < 1.3) { n0++; sx += z[0]; sy += z[1]; sxx += z[0] * z[0]; sxy += z[0] * z[1]; }
        const D = n0 * sxx - sx * sx;
        if (D > 1e-6) { m = (n0 * sxy - sx * sy) / D; b = (sy - m * sx) / n0; }
      }
      const a = f => { const F = 0.03 + 0.94 * f, o = m * f + b; return [p[0] + (n[0] - p[0]) * F + nx * o, p[1] + (n[1] - p[1]) * F + ny * o]; }, A = a(0), B = a(1), l = hyp(B[0] - A[0], B[1] - A[1]);
      const c = -(B[1] - A[1]) / l, s = (B[0] - A[0]) / l;
      return { c, s, r: A[0] * c + A[1] * s };
    });
    return q.map((p, i) => {
      const x = cross(fit[(i + 3) % 4], fit[i]);
      const use = x && hyp(x[0] - p[0], x[1] - p[1]) < reach * 2.5 ? x : p;
      return [lim(use[0] / W, -room, 1 + room), lim(use[1] / H, -room, 1 + room)];
    });
  }

  /* ---------- straightening ---------- */

  // Height over width of the real page, worked out from how perspective bent it (Zhang and He, 2003).
  function shape(q, w, h) {
    const len = (a, b) => hyp(a[0] - b[0], a[1] - b[1]), plain = (len(q[0], q[3]) + len(q[1], q[2])) / (len(q[0], q[1]) + len(q[3], q[2]));
    const P = p => [p[0] - w / 2, p[1] - h / 2, 1], X = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], D = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const m1 = P(q[0]), m2 = P(q[1]), m3 = P(q[3]), m4 = P(q[2]);
    const k2 = D(X(m1, m4), m3) / D(X(m2, m4), m3), k3 = D(X(m1, m4), m2) / D(X(m3, m4), m2);
    const n2 = m2.map((v, i) => k2 * v - m1[i]), n3 = m3.map((v, i) => k3 * v - m1[i]);
    let r = plain;
    if (Math.abs(n2[2]) > 0.02 && Math.abs(n3[2]) > 0.02) {
      const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]), f = Math.sqrt(f2) / Math.max(w, h);
      if (f > 0.4 && f < 4) r = Math.sqrt(((n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2) / ((n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2));
    } else {
      // too little perspective along one direction to tell the lens: take that of an ordinary phone
      const f2 = (0.75 * Math.max(w, h)) ** 2;
      r = Math.sqrt(((n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2) / ((n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2));
    }
    if (!(r > plain * 0.6 && r < plain * 1.7)) r = plain;
    for (const paper of [297 / 210, 11 / 8.5]) for (const v of [paper, 1 / paper]) if (Math.abs(r / v - 1) < 0.045) return v;
    return r;
  }

  // From the unit square to four points: {x, y} = (A·u + B·v + C) / (g·u + k·v + 1), and so on. And back.
  function warp(q) {
    const [a, b, c, d] = q, sx = a[0] - b[0] + c[0] - d[0], sy = a[1] - b[1] + c[1] - d[1], x1 = b[0] - c[0], x2 = d[0] - c[0], y1 = b[1] - c[1], y2 = d[1] - c[1], D = x1 * y2 - x2 * y1;
    const g = (sx * y2 - x2 * sy) / D, k = (x1 * sy - sx * y1) / D;
    return [b[0] - a[0] + g * b[0], d[0] - a[0] + k * d[0], a[0], b[1] - a[1] + g * b[1], d[1] - a[1] + k * d[1], a[1], g, k, 1];
  }
  function back(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
  }
  const through = (m, x, y) => { const z = m[6] * x + m[7] * y + m[8]; return [(m[0] * x + m[1] * y + m[2]) / z, (m[3] * x + m[4] * y + m[5]) / z, z]; };

  // A page that goes on beyond the photo: one "side" is only the edge of the photo, and says nothing about the
  // direction of the page. The other three do, with the lens of an ordinary phone, because the page has right angles.
  const LENS = 1;      // its focal length, in long sides of the photo: 0.75 for the usual lens, 1.4 when zoomed in twice for a document
  function mend(q, w, h) {
    const near = (a, b) => Math.abs(a - b) < 3 + Math.max(w, h) * 0.004;
    const rim = q.map((p, i) => { const n = q[(i + 1) % 4]; return (near(p[0], 0) && near(n[0], 0)) || (near(p[1], 0) && near(n[1], 0)) || (near(p[0], w) && near(n[0], w)) || (near(p[1], h) && near(n[1], h)); });
    if (rim.filter(Boolean).length !== 1) return q;
    const X = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], S = Math.max(w, h), P = p => [(p[0] - w / 2) / S, (p[1] - h / 2) / S, 1], F = LENS * LENS;
    const i = rim.indexOf(true), side = k => X(P(q[k % 4]), P(q[(k + 1) % 4])), before = side(i + 3), after = side(i + 1), facing = side(i + 2);
    const far = X(before, after), away = X(facing, [far[0], far[1], F * far[2]]);      // where the sides of each pair meet
    // the missing side goes through `away`, and outside of all that is seen of the page
    let best = null;
    for (const z of [q[i], q[(i + 1) % 4]]) {
      const l = X(away, P(z)), a = X(l, before), b = X(l, after);
      if (Math.abs(a[2]) < 1e-9 || Math.abs(b[2]) < 1e-9) return q;
      const A = [a[0] / a[2] * S + w / 2, a[1] / a[2] * S + h / 2], B = [b[0] / b[2] * S + w / 2, b[1] / b[2] * S + h / 2], c = q[(i + 2) % 4], d = q[(i + 3) % 4];
      const long = hyp(B[0] - c[0], B[1] - c[1]) + hyp(A[0] - d[0], A[1] - d[1]);
      if (!best || long > best.long) best = { long, A, B };
    }
    const out = q.map(p => p.slice()); out[i] = best.A; out[(i + 1) % 4] = best.B;
    for (let k = 0; k < 4; k++) { const a = out[k], b = out[(k + 1) % 4], c = out[(k + 2) % 4]; if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) <= 0) return q; }
    return Math.max(hyp(best.A[0] - q[i][0], best.A[1] - q[i][1]), hyp(best.B[0] - q[(i + 1) % 4][0], best.B[1] - q[(i + 1) % 4][1])) > S * 0.6 ? q : out;
  }

  // Beyond the photo: the colour next to it. Returns where that is, or null.
  function fill(img) {
    const { data, w, h } = img; let out = null;
    for (let i = 3, k = 0; i < data.length; i += 4, k++) if (!data[i]) (out = out || new Uint8Array(w * h))[k] = 1;
    if (!out) return null;
    const copy = (to, from) => { for (let c = 0; c < 3; c++) data[to * 4 + c] = data[from * 4 + c]; data[to * 4 + 3] = 255; };
    let row = -1;      // the last row with a piece of the photo in it
    for (let y = 0; y < h; y++) {
      let last = -1, first = -1;
      for (let x = 0; x < w; x++) { const o = y * w + x; if (!out[o]) { last = o; if (first < 0) first = o; } else if (last >= 0) copy(o, last); }
      if (first < 0) { if (row >= 0) for (let x = 0; x < w; x++) copy(y * w + x, row * w + x); continue; }
      for (let o = y * w; o < first; o++) copy(o, first);
      if (row < 0) for (let up = 0; up < y; up++) for (let x = 0; x < w; x++) copy(up * w + x, y * w + x);
      row = y;
    }
    return out;
  }

  // Finds the page. When its edges are not certain, the photo is straightened first and they are looked for once more:
  // sides that stand upright and lie flat are easier to tell.
  function look(data, w, h) {
    const first = find(data, w, h);
    let last = first;
    for (let round = 0; round < 2 && !last.sure; round++) {
      const p = plan(data, w, h, last), img = render(data, w, h, p, 1300), again = find(img.data, img.w, img.h, fill(img));
      if (!again.near) break;
      const at = again.near.map(([x, y]) => { const [X, Y] = through(p.m, p.box[0] + x * (p.box[2] - p.box[0]), p.box[1] + y * (p.box[3] - p.box[1]) + (p.bend ? p.bend(x, y) : 0)); return [X / w, Y / h]; });
      if (at.some(c => c.some(v => v < -0.15 || v > 1.15))) break;
      // On bent paper the corners found now are the real ones; a straight side fitted to the photo again would lose them.
      let bent = 0; if (p.bend) for (let x = 0; x <= 1; x += 0.125) for (let y = 0; y <= 1; y += 0.25) bent = Math.max(bent, Math.abs(p.bend(x, y)));
      const fitted = bent < 0.004, near = fitted ? refine(data, w, h, at, again.info.who.map(l => !!l.rim), 0.15) : at, sure = again.sure && again.info.worst >= 0.7;
      if (p.quarter) near.push(near.shift());
      last = { ...again, sure, corners: sure ? near : WHOLE, near, fitted, guess: near };
      if (!sure && again.info.mark < (first.near ? first.info.mark : 0.55) + 0.05) return first;      // no better than before
    }
    return last;
  }

  /* How the photo becomes a flat page: {m, ratio, box, bend, page, quarter}. m leads from the page to the photo, box is
     the part of the page's plane to show ([left, top, right, bottom], the page itself being 0 to 1), and
     bend moves points up or down to straighten lines of writing on paper that is not flat.
     found.fitted: the corners are where straight sides fitted to the edges meet, not corners seen or marked.
     found.sure: the corners are known, so everything beyond them is left out. Otherwise the whole photo
     is kept, but it is straightened too: by the likely corners, or by the writing alone. */
  function plan(data, w, h, found) {
    const at = q => q.map(p => [p[0] * w, p[1] * h]), all = { q: at(WHOLE), ratio: h / w };
    const open = (q, ratio) => {      // the whole photo, in the plane of these corners
      const m = warp(q), b = back(m), box = [0, 0, 1, 1], mid = through(b, ...through(m, 0.5, 0.5)), sign = Math.sign(mid[2]);
      for (const p of at(WHOLE)) { const [u, v, z] = through(b, p[0], p[1]); if (z * sign <= 0) return null; box[0] = Math.min(box[0], u); box[1] = Math.min(box[1], v); box[2] = Math.max(box[2], u); box[3] = Math.max(box[3], v); }
      // not if the page would come out much smaller than by turning the photo alone, with the table stretched around it
      const area = Math.abs(q.reduce((t, a, i) => t + a[0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * a[1], 0)) / 2, len = hyp(q[2][0] - q[3][0], q[2][1] - q[3][1]), c = Math.abs(q[2][0] - q[3][0]) / len, s = Math.abs(q[2][1] - q[3][1]) / len;
      return (w * c + h * s) * (w * s + h * c) / ((box[2] - box[0]) * (box[3] - box[1])) < 0.6 * area ? null : { m, ratio, box, bend: null };
    };
    const page = found.sure ? found.corners : found.near, whole = { m: warp(all.q), ratio: all.ratio, box: [0, 0, 1, 1], bend: null };
    const lay = q => (!q ? null : found.sure ? { m: warp(q), ratio: shape(q, w, h), box: [0.003, 0.003, 0.997, 0.997], bend: null, page: true, fitted: !!found.fitted } : open(q, shape(q, w, h)));
    let q = page && mend(at(page), w, h), p = lay(q), k = ink(render(data, w, h, p || whole, 900)), quarter = false;
    // A page that lies on its side is worked on turned clockwise, so that its lines of writing are level.
    const up = tilt(k), side = tilt(ink(render(data, w, h, onSide(p || whole), 900)));
    if (side.most > up.most * 2 && up.clear < 7) quarter = true;      // the lines of a table or of cloth are clear both ways
    if (!p) {
      p = whole;
      const a = (quarter ? side : up).angle;
      if (a) {
        const c = Math.cos(a), s = Math.sin(a);
        p = open(all.q.map(([x, y]) => { x -= w / 2; y -= h / 2; return [w / 2 + x * c - y * s, h / 2 + x * s + y * c]; }), all.ratio) || p;
      }
    }
    if (quarter) p = onSide(p);
    level(data, w, h, p);
    return p;
  }

  // The same plan, giving the picture turned a quarter clockwise: its (u, v) is (v, 1 - u) of the plan before.
  function onSide(p) {
    const [a, b, c, d, e, f, g, h, i] = p.m, box = p.box;
    return { ...p, m: [-b, a, b + c, -e, d, e + f, -h, g, h + i], ratio: 1 / p.ratio, box: [1 - box[3], box[0], 1 - box[1], box[2]], quarter: true };
  }

  // The picture of a plan. Where there is no photo the last byte is 0.
  function render(data, w, h, p, long) {
    const { m, ratio, box, bend } = p, a = box[2] - box[0], b = (box[3] - box[1]) * ratio;
    // as many pixels as the photo has there
    const q = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]].map(c => through(m, c[0], c[1])), len = (i, j) => hyp(q[i][0] - q[j][0], q[i][1] - q[j][1]);
    const size = Math.min(long, Math.max(len(0, 1), len(3, 2), len(0, 3), len(1, 2), 200)), W = Math.max(8, Math.round(a > b ? size : size * a / b)), H = Math.max(8, Math.round(a > b ? size * b / a : size));
    const out = new data.constructor(W * H * 4);
    for (let y = 0, o = 0; y < H; y++) for (let x = 0; x < W; x++, o += 4) {
      const u = box[0] + (x + 0.5) / W * a, v = box[1] + (y + 0.5) / H * (box[3] - box[1]) + (bend ? bend((x + 0.5) / W, (y + 0.5) / H) : 0), z = m[6] * u + m[7] * v + m[8];
      let X = (m[0] * u + m[1] * v + m[2]) / z - 0.5, Y = (m[3] * u + m[4] * v + m[5]) / z - 0.5;
      if (X < -1 || Y < -1 || X > w || Y > h) continue;
      X = lim(X, 0, w - 1.001); Y = lim(Y, 0, h - 1.001);
      const ix = X | 0, iy = Y | 0, fx = X - ix, fy = Y - iy, i = (iy * w + ix) * 4, r = i + w * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (data[i + c] * (1 - fx) + data[i + 4 + c] * fx) * (1 - fy) + (data[r + c] * (1 - fx) + data[r + 4 + c] * fx) * fy;
      out[o + 3] = 255;
    }
    return { data: out, w: W, h: H };
  }

  /* ---------- the direction of the writing ---------- */

  // How dark each point is beside the paper around it, 0 to 1: letters and thin lines, not shade or large dark areas.
  function ink(img) {
    const { data, w, h } = img, n = w * h, light = new Float32Array(n), sum = new Float64Array((w + 1) * (h + 1)), R = Math.max(6, Math.round(Math.max(w, h) / 90));
    for (let i = 0; i < n; i++) light[i] = data[i * 4 + 3] ? 0.3 * data[i * 4] + 0.59 * data[i * 4 + 1] + 0.11 * data[i * 4 + 2] : 0;
    const total = a => { for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += a[y * w + x]; sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row; } } };
    const mean = (x, y) => { const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1); return (sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0]) / ((x1 - x0) * (y1 - y0)); };
    total(light);
    // the paper: the average again, now without what is darker than it
    const paper = new Float32Array(n); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * w + x; paper[o] = Math.max(light[o], mean(x, y)); }
    total(paper);
    const out = new Float32Array(n);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const o = y * w + x, b = mean(x, y);
      if (b > 25 && light[o]) out[o] = lim(((b - light[o]) / b - 0.12) / 0.3, 0, 1);
    }
    // Too much of it around a point is not writing: the edge of the paper, a picture, cloth.
    total(out);
    const kept = new Float32Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * w + x; if (out[o] && mean(x, y) < 0.42) kept[o] = out[o]; }
    return { a: kept, w, h };
  }

  // The angle of the writing, up to 45 degrees to either side, or 0 when it cannot be told; and how clear it is:
  // most, in all, and clear, beside the other angles.
  // At the right angle the rows are either full of letters or empty.
  function tilt(k) {
    const { a, w, h } = k, xs = [], ys = [], vs = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = a[y * w + x]; if (v > 0.3) { xs.push(x - w / 2); ys.push(y - h / 2); vs.push(v); } }
    if (xs.length < 400) return { angle: 0, most: 0, clear: 0 };
    const step = Math.max(1, Math.floor(xs.length / 30000)), R = Math.ceil(hyp(w, h) / 2) + 2, rows = new Float32Array(2 * R + 2);
    const mark = deg => {
      const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180); let e = 0; rows.fill(0);
      for (let i = 0; i < xs.length; i += step) { const r = ys[i] * c - xs[i] * s + R, q = r | 0, f = r - q; rows[q] += vs[i] * (1 - f); rows[q + 1] += vs[i] * f; }
      for (let i = 2; i < rows.length; i++) e += (rows[i] - rows[i - 2]) ** 2;
      return e;
    };
    const all = []; let top = 0, best = 0;
    for (let d = -45; d <= 45; d += 0.5) { const e = mark(d); all.push(e); if (e > best) { best = e; top = d; } }
    const usual = [...all].sort((p, q) => p - q)[all.length >> 1];
    if (best < usual * 1.6) return { angle: 0, most: 0, clear: 1 };
    for (const s of [0.25, 0.12]) for (const d of [top - s, top + s]) { const e = mark(d); if (e > best) { best = e; top = d; } }
    return { angle: top * Math.PI / 180, most: best / step, clear: best / (usual || 1) };
  }

  // Paper that is bent, or corners that are a little off, leave lines of writing that climb, fall or curve.
  // The page is cut into upright strips. How far the lines moved from one strip to the next gives their
  // slope in many places, a smooth surface is laid through the slopes, and the page is moved back by it.
  function level(data, w, h, p) {
    const N = 25, field = new Float32Array(N * N); let used = false, keep = 1;
    const bend = (x, y) => { const X = lim(x, 0, 1) * (N - 1), Y = lim(y, 0, 1) * (N - 1), i = Math.min(N - 2, X | 0), j = Math.min(N - 2, Y | 0), f = X - i, g = Y - j, o = j * N + i; return (field[o] * (1 - f) + field[o + 1] * f) * (1 - g) + (field[o + N] * (1 - f) + field[o + N + 1] * f) * g; };
    for (let round = 0; round < 4; round++) {
      const img = render(data, w, h, p, 1100), got = slopes(ink(img)), fit = got && surface(got, round);
      if (!fit) break;
      const tall = (p.box[3] - p.box[1]) / img.h;      // pixels to page units
      const next = field.slice(); let most = 0;
      const rows = [];
      for (let j = 0; j < N; j++) { let up = 0; const row = [0]; for (let i = 1; i < N; i++) { up += fit((i - 0.5) / (N - 1), j / (N - 1)) * img.w / (N - 1); row.push(up); } rows.push(row); }
      // Where the corners are known, lines that climb evenly were written that way, by hand, and stay so. On bent paper
      // the bend itself makes them climb.
      const climb = rows.map(row => { let a = 0, b = 0; for (let i = 0; i < N; i++) { const x = i - (N - 1) / 2; a += x * row[i]; b += x * x; } return a / b; });
      if (!round && p.page) {
        let bent = 0, even = 0;
        rows.forEach((row, j) => { const off = row.map((v, i) => v - climb[j] * i); bent += Math.max(...off) - Math.min(...off); even += Math.abs(climb[j]) * (N - 1); });
        keep = lim(bent / (0.35 * even + 1e-6), 0, 1);
      }
      for (let j = 0; j < N; j++) {
        const y = j / (N - 1), row = rows[j].map((v, i) => v - (1 - keep) * climb[j] * i);
        // A straight side fitted to a curved edge runs through the middle of it; real corners are its two ends.
        const mid = p.page && !p.fitted ? (row[0] + row[N - 1]) / 2 : row[N >> 1];
        // what was moved before is read where the new move leads
        for (let i = 0; i < N; i++) { const d = row[i] - mid; most = Math.max(most, Math.abs(d)); next[j * N + i] = d * tall + (used ? bend(i / (N - 1), y + d / img.h) : 0); }
      }
      // never so much that a line would pass another
      let calm = true; for (let j = 1; j < N && calm; j++) for (let i = 0; i < N; i++) if (Math.abs(next[j * N + i] - next[(j - 1) * N + i]) > 0.6 * (p.box[3] - p.box[1]) / (N - 1)) { calm = false; break; }
      if (!calm) break;
      field.set(next); used = true; p.bend = bend;
      if (most < 0.8) break;
    }
    // where nothing is to be cut off, what was moved beyond the top or the bottom needs room
    if (used && !p.page) {
      const [l, t, rt, b] = p.box, e = field.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      p.box = [l, t - e, rt, b + e]; p.bend = (x, y) => bend(x, (y * (b - t + 2 * e) - e) / (b - t));
    }
  }

  // [{x, y, s, k}]: the slope s of the writing at places of the page (0 to 1), and how much each can be trusted.
  function slopes(k) {
    const { a, w, h } = k, n = 22, wide = w / n, half = Math.round(h * 0.022), out = [], rows = [];
    for (let i = 0; i < n; i++) {
      const r = new Float32Array(h), x0 = Math.floor(i * wide), x1 = Math.floor((i + 1) * wide);
      for (let y = 0; y < h; y++) { let v = 0; for (let x = x0; x < x1; x++) v += a[y * w + x]; r[y] = v / (x1 - x0); }
      const soft = r.slice(); for (let y = 1; y < h - 1; y++) soft[y] = (r[y - 1] + 2 * r[y] + r[y + 1]) / 4;
      rows.push(soft);
    }
    for (const far of [1, 2]) for (let i = 0; i + far < n; i++) {
      const A = rows[i], B = rows[i + far], most = Math.max(3, Math.round(wide * far * 0.21));
      for (let y = half + most + 1; y < h - half - most - 1; y += half) {
        let ma = 0; for (let d = -half; d <= half; d++) ma += A[y + d]; ma /= 2 * half + 1;
        let va = 0; for (let d = -half; d <= half; d++) va += (A[y + d] - ma) ** 2;
        if (va / (2 * half + 1) < 0.0016) continue;
        const c = []; let top = -1, at = 0;
        for (let s = -most; s <= most; s++) {
          let mb = 0; for (let d = -half; d <= half; d++) mb += B[y + d + s]; mb /= 2 * half + 1;
          let vb = 0, ab = 0; for (let d = -half; d <= half; d++) { const q = B[y + d + s] - mb; vb += q * q; ab += q * (A[y + d] - ma); }
          const r = vb / (2 * half + 1) < 0.0016 ? 0 : ab / Math.sqrt(va * vb); c.push(r); if (r > top) { top = r; at = s; }
        }
        const i0 = at + most;
        if (top < 0.6 || i0 === 0 || i0 === 2 * most) continue;
        const l = c[i0 - 1], r = c[i0 + 1], sub = lim((l - r) / (2 * (l - 2 * top + r) || 1), -0.5, 0.5);
        out.push({ x: (i + far / 2 + 0.5) / n, y: (y + at / 2) / h, s: (at + sub) / (wide * far), k: (top - 0.5) * far });
      }
    }
    return out.length >= 14 ? out : null;
  }

  // A smooth surface through the slopes, for the ones that agree with each other. Few places: a simple surface.
  function surface(got, round) {
    const span = c => { const v = got.map(g => g[c]).sort((a, b) => a - b); return [v[Math.floor(v.length * 0.03)], v[Math.floor(v.length * 0.97)]]; }, [x0, x1] = span('x'), [y0, y1] = span('y');
    const X = x => (lim(x, x0, x1) - 0.5) * 2, Y = y => (lim(y, y0, y1) - 0.5) * 2;
    const rich = got.length > 90 && x1 - x0 > 0.45 && y1 - y0 > 0.3, some = got.length > 35 && x1 - x0 > 0.3 && y1 - y0 > 0.15;
    const base = rich ? [() => 1, (x, y) => y, x => x, (x, y) => x * y, x => x * x, (x, y) => x * x * y, (x, y) => y * y, x => x * x * x] : some ? [() => 1, (x, y) => y, x => x] : [() => 1];
    const n = base.length, rowOf = g => base.map(f => f(X(g.x), Y(g.y))); let c = null, spread = 0.12;
    // start from the slope most agree on
    const sorted = got.map(g => g.s).sort((a, b) => a - b); let mid = sorted[sorted.length >> 1];
    for (let pass = 0; pass < 9; pass++) {
      const M = Array.from({ length: n }, () => new Float64Array(n + 1)); let used = 0;
      for (const g of got) {
        const row = rowOf(g), off = g.s - (c ? row.reduce((t, v, i) => t + v * c[i], 0) : mid), q = Math.abs(off) / spread;
        if (q > 1) continue;
        const k = g.k * (1 - q * q) ** 2; used++;
        for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i][j] += k * row[i] * row[j]; M[i][n] += k * row[i] * g.s; }
      }
      if (used < Math.max(12, got.length * 0.35)) return null;
      for (let i = 1; i < n; i++) M[i][i] += used * 0.0015;
      for (let i = 0; i < n; i++) {
        let b = i; for (let j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[b][i])) b = j;
        [M[i], M[b]] = [M[b], M[i]]; if (Math.abs(M[i][i]) < 1e-9) return null;
        for (let j = 0; j < n; j++) if (j !== i) { const f = M[j][i] / M[i][i]; for (let k = i; k <= n; k++) M[j][k] -= f * M[i][k]; }
      }
      c = M.map((r, i) => r[n] / r[i]); spread = Math.max(0.018, spread * 0.72);
    }
    return (x, y) => base.reduce((t, f, i) => t + f(X(x), Y(y)) * c[i], 0);
  }

  function turn(img, quarters) {
    const { data, w, h } = img, k = ((quarters % 4) + 4) % 4;
    if (!k) return img;
    const W = k % 2 ? h : w, H = k % 2 ? w : h, from = new Uint32Array(data.buffer, data.byteOffset, w * h), to = new Uint32Array(W * H);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) to[k === 1 ? x * W + (W - 1 - y) : k === 2 ? (H - 1 - y) * W + (W - 1 - x) : (H - 1 - x) * W + y] = from[y * w + x];
    return { data: new Uint8ClampedArray(to.buffer), w: W, h: H };
  }

  /* ---------- the scanned look ---------- */

  // The colour of the bare paper in each part of the page. Parts that are not paper (a photo, a dark
  // heading) take it from the paper around them, so that they keep their own colours.
  function paperMap(data, w, h) {
    const cell = Math.max(12, Math.round(Math.max(w, h) / 56)), cw = Math.ceil(w / cell), chh = Math.ceil(h / cell), n = cw * chh;
    const col = [0, 1, 2].map(() => new Float32Array(n)), light = new Float32Array(n), hist = new Uint32Array(256);
    for (let cy = 0; cy < chh; cy++) for (let cx = 0; cx < cw; cx++) {
      const x0 = cx * cell, y0 = cy * cell, x1 = Math.min(w, x0 + cell), y1 = Math.min(h, y0 + cell);
      hist.fill(0); let all = 0;
      const lum = o => (data[o] * 77 + data[o + 1] * 150 + data[o + 2] * 29) >> 8;
      for (let y = y0; y < y1; y++) for (let x = x0, o = (y * w + x0) * 4; x < x1; x++, o += 4) { hist[lum(o)]++; all++; }
      let hi = 255, lo, c = 0;
      while (hi > 0 && (c += hist[hi]) < all * 0.04) hi--;
      lo = hi; while (lo > 0 && c < all * 0.34) c += hist[--lo];
      let r = 0, g = 0, b = 0, k = 0;
      for (let y = y0; y < y1; y++) for (let x = x0, o = (y * w + x0) * 4; x < x1; x++, o += 4) { const l = lum(o); if (l >= lo && l <= hi) { r += data[o]; g += data[o + 1]; b += data[o + 2]; k++; } }
      const i = cy * cw + cx; k = k || 1;
      col[0][i] = r / k; col[1][i] = g / k; col[2][i] = b / k; light[i] = (r * 0.3 + g * 0.59 + b * 0.11) / k;
    }
    // What paper is like here: the brighter half of the page tells.
    const order = [...light].sort((a, b) => b - a), top = order[Math.floor(n * 0.12)] || 1, tone = [0, 0, 0]; let count = 0;
    for (let i = 0; i < n; i++) if (light[i] > top * 0.75) { for (let c = 0; c < 3; c++) tone[c] += col[c][i] / light[i]; count++; }
    for (let c = 0; c < 3; c++) tone[c] /= count || 1;
    let paper = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const off = Math.max(...[0, 1, 2].map(c => Math.abs(col[c][i] / Math.max(1, light[i]) - tone[c])));
      paper[i] = light[i] > top * 0.42 && off < 0.13 ? 1 : 0;
    }
    // A part much darker than the paper beside it, with a sudden step, is print and not shade.
    for (let pass = 0; pass < 3; pass++) {
      const next = paper.slice();
      for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
        const i = y * cw + x;
        if (!paper[i]) continue;
        let near = 0, not = 0, best = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx, Y = y + dy;
          if ((!dx && !dy) || X < 0 || Y < 0 || X >= cw || Y >= chh) continue;
          near++; const j = Y * cw + X; if (!paper[j]) not++; else best = Math.max(best, light[j]);
        }
        if (not > near * 0.6 || (best && light[i] < best * 0.58)) next[i] = 0;
      }
      paper = next;
    }
    let have = 0; for (const p of paper) have += p;
    if (have < n * 0.15) return null;      // hardly any paper: leave the picture alone
    const whites = []; for (let i = 0; i < n; i++) if (paper[i]) whites.push(Math.min(col[0][i], col[1][i], col[2][i]));
    whites.sort((a, b) => a - b);
    // fill the rest from its surroundings, nearest first
    const fill = paper.slice();
    for (let round = 0, left = n - have; left && round < cw + chh; round++) {
      const add = [];
      for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
        const i = y * cw + x; if (fill[i]) continue;
        let k = 0; const s = [0, 0, 0];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= cw || Y >= chh) continue; const j = Y * cw + X; if (fill[j]) { k++; for (let c = 0; c < 3; c++) s[c] += col[c][j]; } }
        if (k) add.push([i, s[0] / k, s[1] / k, s[2] / k]);
      }
      for (const [i, r, g, b] of add) { col[0][i] = r; col[1][i] = g; col[2][i] = b; fill[i] = 1; left--; }
    }
    return { cell, cw, ch: chh, top, dull: whites[Math.floor(whites.length * 0.12)], col: col.map(c => soften(c, cw, chh)) };
  }

  // look: 'color' | 'grey' | 'photo' (as it was photographed)
  function clean(img, look) {
    if (look === 'photo') return img;
    const { data, w, h } = img, map = paperMap(data, w, h), out = new Uint8ClampedArray(data.length), grey = look === 'grey';
    const flat = !!map && map.dull > 244;      // already a clean scan or a screenshot: white and even, so there is nothing to correct
    const lo = grey ? 0.2 : 0.1, hi = grey ? 0.87 : 0.915, bend = grey ? 1.35 : 1.2, table = new Uint8ClampedArray(1401);
    for (let i = 0; i <= 1400; i++) { const v = lim((i / 1000 - lo) / (hi - lo), 0, 1); table[i] = 255 * Math.pow(v, bend) + 0.5; }
    const row = [new Float32Array(w), new Float32Array(w), new Float32Array(w)];
    for (let y = 0, o = 0; y < h; y++) {
      if (map && !flat) {
        const fy = lim((y + 0.5) / map.cell - 0.5, 0, map.ch - 1), y0 = Math.min(map.ch - 1, fy | 0), y1 = Math.min(map.ch - 1, y0 + 1), ky = fy - y0;
        for (let c = 0; c < 3; c++) {
          const m = map.col[c], a = y0 * map.cw, b = y1 * map.cw;
          for (let x = 0; x < w; x++) {
            const fx = lim((x + 0.5) / map.cell - 0.5, 0, map.cw - 1), x0 = fx | 0, x1 = Math.min(map.cw - 1, x0 + 1), kx = fx - x0;
            row[c][x] = 1000 / Math.max(20, (m[a + x0] * (1 - kx) + m[a + x1] * kx) * (1 - ky) + (m[b + x0] * (1 - kx) + m[b + x1] * kx) * ky);
          }
        }
      }
      for (let x = 0; x < w; x++, o += 4) {
        let r = data[o], g = data[o + 1], b = data[o + 2];
        if (map && !flat) { r = table[Math.min(1400, r * row[0][x] | 0)]; g = table[Math.min(1400, g * row[1][x] | 0)]; b = table[Math.min(1400, b * row[2][x] | 0)]; }
        if (grey) r = g = b = r * 0.3 + g * 0.59 + b * 0.11;
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
      }
    }
    return { data: flat ? out : crisp(out, w, h), w, h };
  }

  // A touch of sharpening, so that letters look printed.
  function crisp(d, w, h) {
    const out = new Uint8ClampedArray(d), k = 0.45, s = w * 4;
    for (let y = 1; y < h - 1; y++) for (let x = 1, o = (y * w + 1) * 4; x < w - 1; x++, o += 4) {
      const l = i => d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
      const add = k * (l(o) - (l(o - 4) + l(o + 4) + l(o - s) + l(o + s)) / 4);
      if (add > 0.5 || add < -0.5) { out[o] = d[o] + add; out[o + 1] = d[o + 1] + add; out[o + 2] = d[o + 2] + add; }
    }
    return out;
  }

// found: what find() gave, or {corners, sure: true} when a person marked them.
  function make(data, w, h, found, quarters, look, long) {
    const p = plan(data, w, h, found), img = render(data, w, h, p, long || 2200), out = fill(img), done = clean(img, look);
    if (out) for (let k = 0; k < out.length; k++) if (out[k]) done.data[k * 4] = done.data[k * 4 + 1] = done.data[k * 4 + 2] = 255;      // blank paper there
    return turn(done, (quarters + (p.quarter ? 3 : 0)) % 4);
  }

  return { find: look, make, plan, render, WHOLE };
})();

// In the worker: one job at a time, answered in order.
if (typeof importScripts === 'function') {
  self.onmessage = e => {
    // found: where the page is, when that is known already: {corners, sure, near, fitted}. (A page opened before this version sends
    // only the corners.) look: null when only the corners are asked for.
    const { id, data, w, h, found, corners, quarters, look } = e.data;
    try {
      const px = new Uint8ClampedArray(data), f = found || (corners ? { corners, sure: true, fitted: true } : Scan.find(px, w, h)), got = { id, corners: f.corners, sure: f.sure, near: f.near, fitted: f.fitted, guess: f.guess };
      if (!look) { self.postMessage(got); return; }
      const r = Scan.make(px, w, h, f, quarters, look);
      self.postMessage({ ...got, data: r.data.buffer, w: r.w, h: r.h }, [r.data.buffer]);
    } catch (err) { self.postMessage({ id, error: String(err) }); }
  };
}
