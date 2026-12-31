'use strict';

/* Turns a photo of a page into a picture that looks scanned: finds the four corners of the page,
   straightens it, and evens out the light so that the paper is white. Only pixels go in and out.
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
    const get = (x, y) => (x < 0 || y < 0 || x > w - 1 || y > h - 1 ? -1 : e.light[Math.round(y) * w + Math.round(x)]);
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
        const x = z[0] + tx * d * way, y = z[1] + ty * d * way; if (x < 8 || y < 8 || x > w - 9 || y > h - 9) break;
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

  function find(data, w, h) {
    const small = shrink(data, w, h, 340), sw = small.w, sh = small.h, e = edges(small.data, sw, sh), sides = lines(e, sw, sh), [T, R, B, L] = sides, N = 24;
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
    return { corners: sure ? near : WHOLE, sure, guess: near || [[0.06, 0.06], [0.94, 0.06], [0.94, 0.94], [0.06, 0.94]], info: best };
  }

  // The sides were found on a small copy. Each is now fitted again on a larger one.
  function refine(data, w, h, corners, rims) {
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
      return [lim(use[0] / W, 0, 1), lim(use[1] / H, 0, 1)];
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

  function straighten(data, w, h, corners, long) {
    const q = corners.map(p => [p[0] * w, p[1] * h]), whole = corners.every((p, i) => p[0] === WHOLE[i][0] && p[1] === WHOLE[i][1]);
    const ratio = whole ? h / w : shape(q, w, h), len = (a, b) => hyp(a[0] - b[0], a[1] - b[1]);
    const W0 = Math.max(len(q[0], q[1]), len(q[3], q[2])), H0 = Math.max(len(q[0], q[3]), len(q[1], q[2])), size = Math.min(long, Math.max(W0, H0, 200));
    const W = Math.max(8, Math.round(ratio > 1 ? size / ratio : size)), H = Math.max(8, Math.round(ratio > 1 ? size : size * ratio));
    // unit square to the four corners
    const [a, b, c, d] = q, sx = a[0] - b[0] + c[0] - d[0], sy = a[1] - b[1] + c[1] - d[1], x1 = b[0] - c[0], x2 = d[0] - c[0], y1 = b[1] - c[1], y2 = d[1] - c[1], D = x1 * y2 - x2 * y1;
    const g = (sx * y2 - x2 * sy) / D, k = (x1 * sy - sx * y1) / D;
    const A = b[0] - a[0] + g * b[0], B = d[0] - a[0] + k * d[0], C = b[1] - a[1] + g * b[1], E = d[1] - a[1] + k * d[1];
    // a hair inside the edge, so that no line of the table shows
    const trim = whole ? 0 : 0.003, out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0, o = 0; y < H; y++) {
      const v = trim + (y + 0.5) / H * (1 - 2 * trim);
      for (let x = 0; x < W; x++, o += 4) {
        const u = trim + (x + 0.5) / W * (1 - 2 * trim), z = g * u + k * v + 1;
        const X = lim((A * u + B * v + a[0]) / z - 0.5, 0, w - 1.001), Y = lim((C * u + E * v + a[1]) / z - 0.5, 0, h - 1.001);
        const ix = X | 0, iy = Y | 0, fx = X - ix, fy = Y - iy, p = (iy * w + ix) * 4, r = p + w * 4;
        for (let i = 0; i < 3; i++) out[o + i] = (data[p + i] * (1 - fx) + data[p + 4 + i] * fx) * (1 - fy) + (data[r + i] * (1 - fx) + data[r + 4 + i] * fx) * fy + 0.5;
        out[o + 3] = 255;
      }
    }
    return { data: out, w: W, h: H };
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

  function make(data, w, h, corners, quarters, look, long) { return turn(clean(straighten(data, w, h, corners, long || 2200), look), quarters); }

  return { find, make, WHOLE };
})();

// In the worker: one job at a time, answered in order.
if (typeof importScripts === 'function') {
  self.onmessage = e => {
    // corners: where the page is, when that is known already. look: null when only the corners are asked for.
    const { id, data, w, h, corners, quarters, look } = e.data;
    try {
      const px = new Uint8ClampedArray(data), f = corners ? { corners } : Scan.find(px, w, h), got = { id, corners: f.corners, sure: f.sure, guess: f.guess };
      if (!look) { self.postMessage(got); return; }
      const r = Scan.make(px, w, h, f.corners, quarters, look);
      self.postMessage({ ...got, data: r.data.buffer, w: r.w, h: r.h }, [r.data.buffer]);
    } catch (err) { self.postMessage({ id, error: String(err) }); }
  };
}
