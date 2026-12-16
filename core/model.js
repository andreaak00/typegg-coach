/*
 * TypeGG Coach — personal speed model, calibration and pp estimates.
 *
 *  1. SpeedModel learns how long YOU take for every character in context
 *     (char class → char → bigram → trigram, with Bayesian shrinkage) and for
 *     whole words, from your replays. Each race gets its own "form" factor so
 *     that a slow/fast day doesn't bias the per-sequence costs.
 *  2. calibrate() maps the model's raw prediction onto your actual personal
 *     bests (length, attempts, recency, difficulty), giving a realistic
 *     "achievable PB" and its uncertainty.
 *  3. pp: pp ≈ K(quote) · wpm^γ (fitted on real data), and the total pp uses
 *     TypeGG's weighted sum (top 250, 0.99·0.97^i + 0.01).
 */
(function (root) {
  'use strict';

  const KS = (root.TGC && root.TGC.keystrokes) ||
    (typeof require !== 'undefined' ? require('./keystrokes.js') : null);

  const SEP = '\u0000';
  const START = '\u0002';

  function charClass(c) {
    if (c === ' ') return 's';
    if (c === '\n' || c === '⏎') return 'n';
    if (c >= 'a' && c <= 'z') return 'l';
    if (c >= 'A' && c <= 'Z') return 'u';
    if (c >= '0' && c <= '9') return 'd';
    if (/^[!-/:-@[-`{-~]$/.test(c)) return 'p';
    if (/\p{Lu}/u.test(c)) return 'U';
    if (/\p{L}/u.test(c)) return 'x';
    return 'o';
  }

  function addStat(map, key, v, w) {
    let s = map.get(key);
    if (!s) { s = { n: 0, s: 0 }; map.set(key, s); }
    s.n += w; s.s += v * w;
  }

  function wordSpans(text) {
    // returns [{start, end(inclusive), key}] ; a span is a word + its trailing break char
    const spans = [];
    const L = text.length;
    let i = 0;
    while (i < L) {
      while (i < L && KS.isBreak(text[i])) i++;
      if (i >= L) break;
      const ws = i;
      while (i < L && !KS.isBreak(text[i])) i++;
      const we = i < L ? i : L - 1; // include trailing break if present
      spans.push({ start: ws, end: we, key: text.slice(ws, we + 1).join('') });
      i = we + 1;
    }
    return spans;
  }

  function normWord(key) {
    return key.trim().toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  }

  class SpeedModel {
    constructor(opts) {
      this.o = Object.assign({ kc: 20, k1: 6, k2: 8, k3: 12, kw: 4, clip: 1500, iters: 4 }, opts || {});
      this.races = [];
      this.byRaceId = new Map();
    }

    addReplay(rep, meta) {
      const d = KS.netDeltas(rep);
      const r = { text: rep.text, d, err: rep.errors, s: 1, meta: meta || {}, words: null };
      this.races.push(r);
      if (meta && meta.raceId) this.byRaceId.set(meta.raceId, r);
      return r;
    }

    _clear() {
      this.G = { n: 0, s: 0 };
      this.cls = new Map();
      this.uni = new Map();
      this.bi = new Map();
      this.tri = new Map();
    }

    _v(r, k) {
      const x = r.d[k];
      if (Number.isNaN(x)) return NaN;
      return Math.min(Math.max(x, 5), this.o.clip) / r.s;
    }

    _accumulate(r, sign) {
      const t = r.text;
      for (let k = 1; k < t.length; k++) {
        const v = this._v(r, k);
        if (Number.isNaN(v)) continue;
        const c = t[k], b = t[k - 1], a = k >= 2 ? t[k - 2] : START;
        this.G.n += sign; this.G.s += sign * v;
        addStat(this.cls, charClass(c), v, sign);
        addStat(this.uni, c, v, sign);
        addStat(this.bi, b + SEP + c, v, sign);
        addStat(this.tri, a + SEP + b + SEP + c, v, sign);
      }
    }

    // Expected (form-neutral) ms for char c after b after a.
    cost(a, b, c) {
      if (this._cache) {
        const key = a + SEP + b + SEP + c;
        let v = this._cache.get(key);
        if (v === undefined) { v = this._cost(a, b, c); this._cache.set(key, v); }
        return v;
      }
      return this._cost(a, b, c);
    }

    enableCache() { this._cache = new Map(); }
    disableCache() { this._cache = null; }

    _cost(a, b, c) {
      const o = this.o;
      const mu = this.G.n > 0 ? this.G.s / this.G.n : 150;
      const cl = this.cls.get(charClass(c));
      let p = cl && cl.n > 0 ? (cl.s + o.kc * mu) / (cl.n + o.kc) : mu;
      if (!cl || cl.n <= 0) {
        // never seen this kind of character: assume it is slow
        p = mu * 1.6;
      }
      const u = this.uni.get(c);
      if (u && u.n > 0) p = (u.s + o.k1 * p) / (u.n + o.k1);
      else if (cl && cl.n > 0) p = p * 1.15; // unseen char in a known class: a bit slower
      const bb = this.bi.get(b + SEP + c);
      if (bb && bb.n > 0) p = (bb.s + o.k2 * p) / (bb.n + o.k2);
      const tt = this.tri.get(a + SEP + b + SEP + c);
      if (tt && tt.n > 0) p = (tt.s + o.k3 * p) / (tt.n + o.k3);
      return p;
    }

    _charPreds(t) {
      const out = new Float64Array(t.length);
      for (let k = 1; k < t.length; k++) out[k] = this.cost(k >= 2 ? t[k - 2] : START, t[k - 1], t[k]);
      return out;
    }

    fit(progress) {
      this._cache = null;
      const races = this.races.filter(r => r.text.length >= 2);
      this.races = races;
      for (const r of races) r.s = 1;
      for (let it = 0; it < this.o.iters; it++) {
        this._clear();
        for (const r of races) this._accumulate(r, 1);
        if (it === this.o.iters - 1) break;
        const logs = [];
        for (const r of races) {
          const pc = this._charPreds(r.text);
          let O = 0, P = 0;
          for (let k = 1; k < r.text.length; k++) {
            const x = r.d[k];
            if (Number.isNaN(x)) continue;
            O += Math.min(Math.max(x, 5), this.o.clip);
            P += pc[k];
          }
          r.s = P > 0 && O > 0 ? O / P : 1;
          logs.push(Math.log(r.s));
        }
        const g = Math.exp(logs.reduce((a, b) => a + b, 0) / Math.max(1, logs.length));
        for (const r of races) r.s /= g;
        if (progress) progress((it + 1) / this.o.iters);
      }
      // word-level adjustments
      this.words = new Map();
      for (const r of races) {
        const pc = this._charPreds(r.text);
        r.words = [];
        for (const sp of wordSpans(r.text)) {
          let O = 0, P = 0, ok = true;
          for (let k = Math.max(1, sp.start); k <= sp.end; k++) {
            const v = this._v(r, k);
            if (Number.isNaN(v)) { ok = false; break; }
            O += v; P += pc[k];
          }
          if (!ok || P <= 0) continue;
          r.words.push([sp.key, O, P]);
          const w = this.words.get(sp.key) || { n: 0, o: 0, p: 0 };
          w.n += 1; w.o += O; w.p += P;
          this.words.set(sp.key, w);
        }
      }
      this.fitted = true;
      this._cache = new Map();
      return this;
    }

    wordFactor(key) {
      const w = this.words && this.words.get(key);
      if (!w || w.n <= 0 || w.p <= 0) return 1;
      const R = w.o / w.p;
      return (w.n * R + this.o.kw) / (w.n + this.o.kw);
    }

    // Predicted form-neutral time (ms) for chars 1..L-1 of text.
    predictTime(text) {
      const t = Array.isArray(text) ? text : Array.from(String(text).replace(/\r\n/g, '\n'));
      if (t.length < 2) return NaN;
      const pc = this._charPreds(t);
      let T = 0;
      const covered = new Uint8Array(t.length);
      for (const sp of wordSpans(t)) {
        const f = this.wordFactor(sp.key);
        let P = 0;
        for (let k = Math.max(1, sp.start); k <= sp.end; k++) { P += pc[k]; covered[k] = 1; }
        T += P * f;
      }
      for (let k = 1; k < t.length; k++) if (!covered[k]) T += pc[k];
      return T;
    }

    predictWpm(text) {
      const t = Array.isArray(text) ? text : Array.from(String(text).replace(/\r\n/g, '\n'));
      const T = this.predictTime(t);
      return T > 0 ? ((t.length - 1) * 12000) / T : NaN;
    }

    // Run fn with the given race's data removed from the model (leave-one-out).
    withoutRace(r, fn) {
      const cache = this._cache;
      this._cache = null;
      this._accumulate(r, -1);
      for (const [key, O, P] of r.words || []) {
        const w = this.words.get(key);
        if (w) { w.n -= 1; w.o -= O; w.p -= P; }
      }
      try { return fn(); } finally {
        this._accumulate(r, 1);
        for (const [key, O, P] of r.words || []) {
          const w = this.words.get(key);
          if (w) { w.n += 1; w.o += O; w.p += P; }
        }
        this._cache = cache;
      }
    }

    // ---------- style statistics ----------
    styleStats() {
      const ms2wpm = ms => (ms > 0 ? 12000 / ms : 0);
      const vis = s => s.replace(/ /g, '␣').replace(/\n/g, '⏎');
      const big = [], tri = [];
      for (const [k, s] of this.bi) if (s.n >= 15) big.push({ seq: vis(k.split(SEP).join('')), n: s.n, ms: s.s / s.n, wpm: ms2wpm(s.s / s.n) });
      for (const [k, s] of this.tri) if (s.n >= 10 && !k.includes(START)) tri.push({ seq: vis(k.split(SEP).join('')), n: s.n, ms: s.s / s.n, wpm: ms2wpm(s.s / s.n) });

      // errors per bigram & per word, real (not form-normalised) word speeds
      const errBi = new Map();
      const wordAgg = new Map();
      let errTot = 0, charTot = 0;
      for (const r of this.races) {
        const t = r.text;
        for (let k = 1; k < t.length; k++) {
          const key = t[k - 1] + t[k];
          const e = errBi.get(key) || { n: 0, e: 0 };
          e.n++; e.e += r.err[k] ? 1 : 0;
          errBi.set(key, e);
          charTot++; errTot += r.err[k] ? 1 : 0;
        }
        for (const sp of wordSpans(t)) {
          const nk = normWord(sp.key);
          if (!nk || sp.start < 1) continue;
          let O = 0, ok = true, errs = 0;
          for (let k = sp.start; k <= sp.end; k++) {
            const x = r.d[k];
            if (Number.isNaN(x)) { ok = false; break; }
            O += Math.min(Math.max(x, 5), this.o.clip);
            errs += r.err[k] ? 1 : 0;
          }
          if (!ok || O <= 0) continue;
          const a = wordAgg.get(nk) || { n: 0, chars: 0, ms: 0, err: 0 };
          a.n++; a.chars += sp.end - sp.start + 1; a.ms += O; a.err += errs > 0 ? 1 : 0;
          wordAgg.set(nk, a);
        }
      }
      const words = [];
      for (const [w, a] of wordAgg) if (a.n >= 4 && w.length >= 2) words.push({ word: w, n: a.n, wpm: (a.chars * 12000) / a.ms, errRate: a.err / a.n });
      const errs = [];
      for (const [k, e] of errBi) if (e.n >= 20 && e.e > 0) errs.push({ seq: vis(k), n: e.n, rate: e.e / e.n });

      const byWpm = (arr, dir) => arr.slice().sort((x, y) => dir * (y.wpm - x.wpm));
      return {
        fastWords: byWpm(words, 1).slice(0, 30),
        slowWords: byWpm(words, -1).slice(0, 30),
        errorWords: words.filter(w => w.n >= 6).sort((a, b) => b.errRate - a.errRate).slice(0, 30),
        fastBigrams: byWpm(big, 1).slice(0, 30),
        slowBigrams: byWpm(big, -1).slice(0, 30),
        fastTrigrams: byWpm(tri, 1).slice(0, 30),
        slowTrigrams: byWpm(tri, -1).slice(0, 30),
        errorBigrams: errs.sort((a, b) => b.rate - a.rate).slice(0, 30),
        errorRate: charTot ? errTot / charTot : 0,
        charCount: charTot,
        baseWpm: this.G.n ? ms2wpm(this.G.s / this.G.n) : 0
      };
    }
  }

  // ---------------- linear algebra helpers ----------------
  function ridge(X, y, w, lambda) {
    const k = X[0].length;
    const A = Array.from({ length: k }, () => new Float64Array(k));
    const b = new Float64Array(k);
    for (let i = 0; i < X.length; i++) {
      const wi = w ? w[i] : 1, xi = X[i];
      for (let p = 0; p < k; p++) {
        b[p] += wi * xi[p] * y[i];
        for (let q = 0; q < k; q++) A[p][q] += wi * xi[p] * xi[q];
      }
    }
    for (let p = 1; p < k; p++) A[p][p] += lambda;
    // Gauss-Jordan
    const M = A.map((row, i) => [...row, b[i]]);
    for (let i = 0; i < k; i++) {
      let piv = i;
      for (let r = i + 1; r < k; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
      [M[i], M[piv]] = [M[piv], M[i]];
      if (Math.abs(M[i][i]) < 1e-12) M[i][i] = 1e-12;
      for (let r = 0; r < k; r++) {
        if (r === i) continue;
        const f = M[r][i] / M[i][i];
        if (f === 0) continue;
        for (let c = i; c <= k; c++) M[r][c] -= f * M[i][c];
      }
    }
    return M.map((row, i) => row[k] / row[i]);
  }

  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

  function median(arr) {
    if (!arr.length) return NaN;
    const s = Float64Array.from(arr).sort();
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // ---------------- calibration ----------------
  const DAY = 86400000;

  function calibFeatures(q, races, ageYears) {
    const L = Math.max(2, q.length || 2);
    const d = Number.isFinite(q.difficulty) ? q.difficulty : 5;
    const c = Number.isFinite(q.complexity) ? q.complexity : 4;
    return [1, Math.log(L / 300), Math.log1p(Math.max(1, races)), ageYears, d - 5, c - 4];
  }

  /**
   * pbs: [{quoteId, text, length, difficulty, complexity, wpm, races, timestamp, raceId}]
   * modelWpm(pb) -> number|NaN (model prediction, LOO when possible) or null for base mode.
   */
  function calibrate(pbs, modelWpm, now) {
    now = now || Date.now();
    const rows = [];
    for (const pb of pbs) {
      if (!(pb.wpm > 5) || !(pb.length >= 2)) continue;
      const m = modelWpm ? modelWpm(pb) : 1;
      if (!(m > 0)) continue;
      const age = Math.max(0, (now - new Date(pb.timestamp).getTime()) / (365 * DAY));
      rows.push({ x: calibFeatures(pb, pb.races || 1, Number.isFinite(age) ? age : 0), y: Math.log(pb.wpm / m), pb, m });
    }
    if (rows.length < 3) {
      const yy = rows.map(r => r.y);
      const b0 = yy.length ? median(yy) : 0;
      return { beta: [b0, 0, 0, 0, 0, 0], sigma: 0.12, n: rows.length, mape: NaN, rows: [] };
    }
    // ridge strength grows when data is scarce
    const lambda = Math.max(2, 400 / rows.length);
    let keep = rows;
    let beta, sigma;
    for (let pass = 0; pass < 2; pass++) {
      beta = ridge(keep.map(r => r.x), keep.map(r => r.y), null, lambda);
      // attempts should never make you slower; recency effect is bounded
      if (beta[2] < 0) beta[2] = 0;
      beta[3] = Math.max(-0.3, Math.min(0.1, beta[3]));
      const res = rows.map(r => r.y - dot(beta, r.x));
      const mad = median(res.map(Math.abs));
      sigma = Math.max(0.02, 1.4826 * mad);
      keep = rows.filter((r, i) => Math.abs(res[i]) <= 3 * sigma);
    }
    const absPct = rows.map(r => Math.abs(Math.exp(r.y - dot(beta, r.x)) - 1));
    return {
      beta, sigma, n: rows.length, mape: median(absPct),
      rows: rows.map(r => ({ quoteId: r.pb.quoteId, actual: r.pb.wpm, pred: r.m * Math.exp(dot(beta, r.x)) }))
    };
  }

  function applyCalibration(cal, quote, modelWpm, races) {
    const x = calibFeatures(quote, races, 0);
    return modelWpm * Math.exp(dot(cal.beta, x));
  }

  // ---------------- pp ----------------
  const PP_DEFAULT_GAMMA = 0.957;

  function totalPp(values) {
    const v = values.slice().sort((a, b) => b - a);
    let t = 0;
    for (let i = 0; i < Math.min(250, v.length); i++) {
      const p = Math.floor(v[i]);
      if (p < 1) break;
      t += p * (0.99 * Math.pow(0.97, i) + 0.01);
    }
    return t;
  }

  class PpBook {
    constructor(currentPbs) {
      // currentPbs: Map quoteId -> pp (ranked, current universe)
      this.cur = new Map(currentPbs);
      const arr = [...this.cur.entries()].map(([id, pp]) => ({ id, v: Math.floor(pp) })).sort((a, b) => b.v - a.v);
      this.sorted = arr.slice(0, 260);
      this.vals = this.sorted.map(e => e.v);
      this.pos = new Map(this.sorted.map((e, i) => [e.id, i]));
      this.weights = Array.from({ length: 251 }, (_, i) => 0.99 * Math.pow(0.97, i) + 0.01);
      this.total = this._sum(-1, -Infinity);
    }

    // total with entry at index `skip` removed and value `add` inserted
    _sum(skip, add) {
      const v = this.vals, W = this.weights;
      const a = Math.floor(add);
      let t = 0, rank = 0, inserted = !(a >= 1);
      for (let i = 0; i < v.length && rank < 250; i++) {
        if (i === skip) continue;
        if (!inserted && a >= v[i]) {
          t += a * W[rank++]; inserted = true;
          if (rank >= 250) break;
        }
        if (v[i] < 1) break;
        t += v[i] * W[rank++];
      }
      if (!inserted && rank < 250) t += a * W[rank];
      return t;
    }

    totalWith(quoteId, newPp) {
      const old = this.cur.get(quoteId) || 0;
      if (newPp <= old) return this.total;
      const idx = this.pos.has(quoteId) ? this.pos.get(quoteId) : -1;
      return this._sum(idx, newPp);
    }
  }

  // Gauss–Hermite nodes for E[f(Z)], Z ~ N(0,1)
  const GH = [[-2.856970, 0.011257], [-1.355626, 0.222076], [0, 0.533333], [1.355626, 0.222076], [2.856970, 0.011257]];

  function normCdf(x) {
    // Abramowitz-Stegun 7.1.26
    const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
    return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
  }

  function fitGamma(pairs) {
    // pairs: [[wpmA, ppA, wpmB, ppB]] same quote
    let sxy = 0, sxx = 0, n = 0;
    for (const [wa, pa, wb, pb] of pairs) {
      if (!(wa > 0 && pa > 0 && wb > 0 && pb > 0)) continue;
      const x = Math.log(wa / wb);
      if (Math.abs(x) < 0.05) continue;
      sxy += x * Math.log(pa / pb); sxx += x * x; n++;
    }
    if (n < 40) return PP_DEFAULT_GAMMA;
    return Math.min(1.1, Math.max(0.85, sxy / sxx));
  }

  function kFeatures(q) {
    const d = Number.isFinite(q.difficulty) ? q.difficulty : 5;
    const lL = Math.log(Math.max(2, q.length || 2));
    return [1, d, d * d, lL, lL * lL, d * lL];
  }

  // Defaults fitted on ~3.5k real quote bests (Nov 2026), γ = 0.957.
  const K_DEFAULT_BETA = [0.504066, 0.0189122, 0.000138235, 0.239921, -0.0132653, 0.00549059];

  function fitK(known, quotesById) {
    // known: Map quoteId -> logK
    const X = [], y = [];
    for (const [id, lk] of known) {
      const q = quotesById.get(id);
      if (!q) continue;
      X.push(kFeatures(q)); y.push(lk);
    }
    if (X.length < 150) return { beta: K_DEFAULT_BETA, n: X.length, rmse: NaN };
    const beta = ridge(X, y, null, 1e-6);
    let se = 0;
    for (let i = 0; i < X.length; i++) se += (y[i] - dot(beta, X[i])) ** 2;
    return { beta, n: X.length, rmse: Math.sqrt(se / X.length) };
  }

  const api = {
    SpeedModel, wordSpans, normWord, charClass, calibrate, applyCalibration, calibFeatures,
    totalPp, PpBook, GH, normCdf, fitGamma, fitK, kFeatures, PP_DEFAULT_GAMMA, K_DEFAULT_BETA,
    ridge, median, dot
  };
  root.TGC = root.TGC || {};
  root.TGC.model = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
