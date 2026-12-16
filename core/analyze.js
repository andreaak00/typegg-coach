/*
 * TypeGG Coach — analysis pipeline (pure, no network, no chrome APIs).
 * Runs inside a Web Worker in the extension, and in Node for tests.
 */
(function (root) {
  'use strict';

  const KS = (root.TGC && root.TGC.keystrokes) || require('./keystrokes.js');
  const M = (root.TGC && root.TGC.model) || require('./model.js');

  const LIST_SIZE = 400;

  function snippet(text, n) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  class Analyzer {
    constructor() { this.state = null; }

    /**
     * input = {
     *   settings: { plannedAttempts },
     *   profile: { bestWpm, totalPp, isGgPlus },
     *   pbs: [{ quoteId, wpm, pp, races, timestamp, raceId, quote: {text,length,difficulty,complexity,ranked} }],
     *   replays: [{ raceId, quoteId, wpm, gamemode, keystrokeData }],
     *   quotes: [{ quoteId, text, length, difficulty, complexity, source }],
     *   refRaces: [{ quoteId, wpm, pp }]
     * }
     */
    build(input, progress) {
      const P = progress || (() => {});
      const settings = Object.assign({ plannedAttempts: 5 }, input.settings || {});
      const quotes = input.quotes || [];
      const quotesById = new Map(quotes.map(q => [q.quoteId, q]));
      for (const pb of input.pbs || []) {
        if (pb.quote && !quotesById.has(pb.quoteId)) quotesById.set(pb.quoteId, Object.assign({ quoteId: pb.quoteId }, pb.quote));
      }

      // ---- 1. replays → personal speed model
      const model = new M.SpeedModel();
      let decoded = 0, failed = 0, checked = 0, agree = 0;
      const reps = input.replays || [];
      reps.forEach((r, i) => {
        try {
          const rep = KS.replay(r.keystrokeData);
          if (!rep.complete || rep.text.length < 2) { failed++; return; }
          decoded++;
          if (r.gamemode === 'solo' && r.wpm > 0) {
            const w = KS.replayWpm(rep);
            checked++;
            if (Math.abs(w - r.wpm) / r.wpm < 0.015) agree++;
          }
          model.addReplay(rep, { raceId: r.raceId, quoteId: r.quoteId, wpm: r.wpm });
        } catch (e) { failed++; }
        if (i % 50 === 0) P('replay', i / Math.max(1, reps.length));
      });
      const hasModel = decoded >= 5;
      if (hasModel) model.fit(f => P('fit', f));

      // ---- 2. calibration on personal bests
      const pbs = (input.pbs || []).filter(pb => pb.quote && pb.quote.text && pb.wpm > 0).map(pb => ({
        quoteId: pb.quoteId, raceId: pb.raceId, wpm: pb.wpm, pp: pb.pp, races: pb.races || 1,
        timestamp: pb.timestamp, text: pb.quote.text, length: pb.quote.length || Array.from(pb.quote.text).length,
        difficulty: pb.quote.difficulty, complexity: pb.quote.complexity
      }));
      let ci = 0;
      const modelWpmFor = hasModel ? (pb) => {
        if ((++ci) % 100 === 0) P('calib', ci / pbs.length);
        const r = model.byRaceId.get(pb.raceId);
        if (r && model.races.includes(r)) return model.withoutRace(r, () => model.predictWpm(pb.text));
        return model.predictWpm(pb.text);
      } : null;
      const cal = M.calibrate(pbs, modelWpmFor);

      // ---- 3. predict every quote
      const pbById = new Map(pbs.map(pb => [pb.quoteId, pb]));
      const preds = new Map();
      const all = [...quotesById.values()].filter(q => q.text);
      all.forEach((q, i) => {
        const L = q.length || Array.from(q.text).length;
        const m = hasModel ? model.predictWpm(q.text) : 1;
        if (!(m > 0)) return;
        const mine = pbById.get(q.quoteId);
        const races = (mine ? mine.races : 0) + settings.plannedAttempts;
        const w = M.applyCalibration(cal, Object.assign({}, q, { length: L }), m, races);
        if (!(w > 0) || !Number.isFinite(w)) return;
        preds.set(q.quoteId, { w, L });
        if (i % 500 === 0) P('predict', i / all.length);
      });

      const bestWpm = Math.max(input.profile && input.profile.bestWpm || 0, ...pbs.map(p => p.wpm), 0);

      this.state = { input, settings, model, hasModel, cal, pbs, pbById, preds, quotesById, bestWpm,
        diag: { replays: reps.length, decoded, failed, checked, agree } };
      return this.ppPass({}, P);
    }

    /** exactK: { quoteId: K } exact pp/wpm^γ factors from leaderboards/calculator. */
    ppPass(exactK, progress) {
      const P = progress || (() => {});
      const S = this.state;
      if (!S) throw new Error('build() first');
      const { input, cal, pbs, pbById, preds, quotesById, bestWpm } = S;
      S.exactK = Object.assign(S.exactK || {}, exactK || {});

      // γ from pairs (own PB vs reference PB on the same quote)
      const refById = new Map();
      for (const r of input.refRaces || []) {
        if (r.pp > 0 && r.wpm > 0 && !refById.has(r.quoteId)) refById.set(r.quoteId, r);
      }
      const pairs = [];
      for (const pb of pbs) {
        const r = refById.get(pb.quoteId);
        if (r && pb.pp > 0) pairs.push([pb.wpm, pb.pp, r.wpm, r.pp]);
      }
      const gamma = S.gammaFixed || M.fitGamma(pairs);
      S.gamma = gamma;

      // log K per quote
      const known = new Map(), source = new Map();
      for (const r of refById.values()) { known.set(r.quoteId, Math.log(r.pp) - gamma * Math.log(r.wpm)); source.set(r.quoteId, 'rif'); }
      for (const pb of pbs) if (pb.pp > 0) { known.set(pb.quoteId, Math.log(pb.pp) - gamma * Math.log(pb.wpm)); source.set(pb.quoteId, 'pb'); }
      const kfit = M.fitK(known, quotesById);
      for (const [id, k] of Object.entries(S.exactK)) if (k > 0) { known.set(id, Math.log(k)); source.set(id, 'esatto'); }
      S.kfit = kfit;

      const book = new M.PpBook(new Map(pbs.filter(p => p.pp > 0).map(p => [p.quoteId, p.pp])));
      const sigma = cal.sigma;
      const out = [];
      let i = 0;
      for (const [id, pr] of preds) {
        const q = quotesById.get(id);
        const ranked = q.ranked !== false;
        let logK = known.get(id);
        let ks = source.get(id);
        if (logK === undefined) { logK = M.dot(kfit.beta, M.kFeatures(Object.assign({}, q, { length: pr.L }))); ks = 'stima'; }
        const K = Math.exp(logK);
        const mine = pbById.get(id);
        const estPp = ranked ? K * Math.pow(pr.w, gamma) : 0;
        let E = 0;
        if (ranked) {
          for (const [z, wgt] of M.GH) E += wgt * book.totalWith(id, K * Math.pow(pr.w * Math.exp(sigma * z), gamma));
        } else E = book.total;
        const gain = E - book.total;
        const pBeat = bestWpm > 0 ? 1 - M.normCdf((Math.log(bestWpm) - Math.log(pr.w)) / sigma) : 0;
        out.push({
          id, w: pr.w, lo: pr.w * Math.exp(-sigma), hi: pr.w * Math.exp(sigma), L: pr.L,
          pp: estPp, gain, pBeat, ks, K,
          myWpm: mine ? mine.wpm : null, myPp: mine ? mine.pp : null, myRaces: mine ? mine.races : 0
        });
        if ((++i) % 1000 === 0) P('pp', i / preds.size);
      }
      S.rows = out;
      return this.results();
    }

    results() {
      const S = this.state;
      const rowsByWpm = S.rows.slice().sort((a, b) => b.w - a.w);
      const rowsByGain = S.rows.filter(r => r.gain > 0.0001).sort((a, b) => b.gain - a.gain);
      const decorate = r => {
        const q = S.quotesById.get(r.id) || {};
        return Object.assign({}, r, {
          text: snippet(q.text, 160),
          title: q.source && q.source.title || '',
          author: q.source && q.source.author || '',
          difficulty: q.difficulty, ranked: q.ranked !== false
        });
      };
      const compact = {};
      for (const r of S.rows) {
        compact[r.id] = [Math.round(r.w * 10) / 10, Math.round(r.pp * 10) / 10, Math.round(r.gain * 100) / 100,
          Math.round(r.pBeat * 1000) / 1000, Math.round(r.lo * 10) / 10, Math.round(r.hi * 10) / 10,
          r.myWpm ? Math.round(r.myWpm * 10) / 10 : 0, r.myPp ? Math.round(r.myPp * 10) / 10 : 0];
      }
      const book = new M.PpBook(new Map(S.pbs.filter(p => p.pp > 0).map(p => [p.quoteId, p.pp])));
      return {
        rows: S.rows.map(r => ({ id: r.id, w: r.w, lo: r.lo, hi: r.hi, L: r.L, pp: r.pp, gain: r.gain, pBeat: r.pBeat, ks: r.ks,
          myWpm: r.myWpm, myPp: r.myPp, myRaces: r.myRaces })),
        speedList: rowsByWpm.slice(0, LIST_SIZE).map(decorate),
        ppList: rowsByGain.slice(0, LIST_SIZE).map(decorate),
        predictions: compact,
        style: S.hasModel ? S.model.styleStats() : null,
        diagnostics: Object.assign({}, S.diag, {
          mode: S.hasModel ? 'replay' : 'base',
          calib: { n: S.cal.n, mape: S.cal.mape, sigma: S.cal.sigma, beta: S.cal.beta },
          calibRows: S.cal.rows.slice(0, 3000),
          gamma: S.gamma, kfit: { n: S.kfit.n, rmse: S.kfit.rmse },
          totalPpCalc: book.total, bestWpm: S.bestWpm,
          quotesPredicted: S.rows.length,
          exactK: Object.keys(S.exactK || {}).length
        })
      };
    }

    // candidates whose K is only a regression estimate, best first
    refineCandidates(n) {
      const S = this.state;
      return S.rows.filter(r => r.ks === 'stima' || r.ks === 'rif').sort((a, b) => b.gain - a.gain).slice(0, n).map(r => ({ id: r.id, w: r.w }));
    }
  }

  const api = { Analyzer, snippet };
  root.TGC = root.TGC || {};
  root.TGC.analyze = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
