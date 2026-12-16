/* TypeGG Coach — dashboard: settings, data download, analysis orchestration, rendering. */
(function () {
  'use strict';

  const { store, TypeGGApi } = window.TGC;
  const LANG = { en: 'English', it: 'Italian', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', nl: 'Dutch', id: 'Indonesian', vi: 'Vietnamese', tr: 'Turkish', ru: 'Russian' };
  const WEEK = 7 * 86400000;
  const PAGE = 50;

  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const nf = (x, d = 0) => (Number.isFinite(x) ? x.toLocaleString('it-IT', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
  const pct = (x, d = 0) => (Number.isFinite(x) ? nf(x * 100, d) + '%' : '–');
  const dur = ms => { const s = Math.round(ms / 1000); return s >= 60 ? Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : s + 's'; };

  const state = {
    settings: { username: '', apiKey: '', universe: 'en', planned: 5, maxReplays: 1200 },
    results: null, quotesById: new Map(), shown: { speed: PAGE, pp: PAGE }, busy: false, tab: 'speed'
  };

  // ---------------------------------------------------------------- worker
  let worker = null, msgSeq = 0;
  const pending = new Map();
  function callWorker(type, payload, onProgress) {
    if (!worker) {
      worker = new Worker('core/worker.js');
      worker.onmessage = e => {
        const { id, result, error, progress } = e.data;
        const p = pending.get(id);
        if (!p) return;
        if (progress) { if (p.onProgress) p.onProgress(progress); return; }
        pending.delete(id);
        if (error) p.reject(new Error(error)); else p.resolve(result);
      };
      worker.onerror = e => { for (const p of pending.values()) p.reject(new Error(e.message)); pending.clear(); };
    }
    const id = ++msgSeq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, onProgress });
      worker.postMessage({ id, type, payload });
    });
  }

  // ---------------------------------------------------------------- progress / alerts
  let progressBase = 0, progressSpan = 1;
  function phase(start, end, text) { progressBase = start; progressSpan = end - start; setProgress(0, text); log(text); }
  function setProgress(f, text) {
    const v = Math.max(0, Math.min(1, progressBase + progressSpan * Math.max(0, Math.min(1, f))));
    $('#progressBar').style.width = (v * 100).toFixed(1) + '%';
    $('#progressPct').textContent = Math.round(v * 100) + '%';
    if (text) $('#progressText').textContent = text;
  }
  function log(text) {
    const li = document.createElement('li');
    li.textContent = text;
    $('#progressLog').appendChild(li);
    li.scrollIntoView({ block: 'nearest' });
  }
  function alertBox(html, kind) {
    const el = $('#alertBox');
    if (!html) { el.hidden = true; return; }
    el.className = 'alert' + (kind ? ' ' + kind : '');
    el.innerHTML = html;
    el.hidden = false;
  }

  async function pool(items, n, fn) {
    let i = 0;
    const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const k = i++; await fn(items[k], k); }
    });
    await Promise.all(workers);
  }

  // ---------------------------------------------------------------- settings
  function fillForm() {
    const s = state.settings;
    $('#username').value = s.username || '';
    $('#apiKey').value = s.apiKey || '';
    $('#universe').value = s.universe || 'en';
    $('#planned').value = s.planned || 5;
    $('#maxReplays').value = String(s.maxReplays || 1200);
    $('#settingsHint').textContent = s.username ? `${s.username} · ${LANG[s.universe] || ''} · ${s.apiKey ? 'API key salvata' : 'senza API key'}` : 'da configurare';
  }
  function readForm() {
    return {
      username: $('#username').value.trim(),
      apiKey: $('#apiKey').value.trim(),
      universe: $('#universe').value,
      planned: Math.max(1, Math.min(50, parseInt($('#planned').value, 10) || 5)),
      maxReplays: parseInt($('#maxReplays').value, 10) || 1200
    };
  }

  // ---------------------------------------------------------------- data download
  function slimQuote(q) {
    return {
      quoteId: q.quoteId, text: q.text, length: q.length, difficulty: q.difficulty, complexity: q.complexity,
      ranked: q.ranked !== false, language: q.language,
      source: q.source ? { title: q.source.title, author: q.source.author } : null
    };
  }

  async function loadQuotes(api, universe) {
    const lang = LANG[universe] || 'English';
    const key = 'quotes-' + universe;
    let cache = await store.idbGet(key);
    if (cache && Date.now() - cache.fetchedAt < WEEK) {
      setProgress(0.2, 'Catalogo testi: controllo novità…');
      const known = new Set(cache.quotes.map(q => q.quoteId));
      const newer = await api.paginate('/quotes', { status: 'ranked', languages: lang, sort: 'created' }, 'quotes',
        { perPage: 200, max: 3000, stop: items => items.some(q => known.has(q.quoteId)) });
      const add = newer.filter(q => !known.has(q.quoteId)).map(slimQuote);
      if (add.length) {
        cache.quotes = add.concat(cache.quotes);
        await store.idbSet(key, cache);
      }
      log(`Catalogo testi dalla cache: ${nf(cache.quotes.length)} testi (${add.length} nuovi).`);
      return cache.quotes;
    }
    const quotes = await api.paginate('/quotes', { status: 'ranked', languages: lang, sort: 'created' }, 'quotes', {
      perPage: 1000,
      onPage: (items, page, total) => setProgress(page / total, `Scarico il catalogo dei testi (${page}/${total})…`)
    });
    cache = { fetchedAt: Date.now(), quotes: quotes.map(slimQuote) };
    await store.idbSet(key, cache);
    log(`Catalogo testi scaricato: ${nf(cache.quotes.length)} testi ranked.`);
    return cache.quotes;
  }

  async function loadReference(api, universe, myUserId) {
    const key = 'ref-' + universe;
    const cache = await store.idbGet(key);
    if (cache && Date.now() - cache.fetchedAt < WEEK) return cache.races;
    const lb = await api.get('/leaders', { perPage: 4, universe, sort: 'totalPp' }).catch(() => api.get('/leaders', { perPage: 4 }));
    const leaders = (lb.users || []).filter(u => u.userId !== myUserId).slice(0, 2);
    const races = [];
    for (let i = 0; i < leaders.length; i++) {
      const list = await api.paginate(`/users/${encodeURIComponent(leaders[i].userId)}/quotes`, { status: 'ranked', universe, sort: 'pp' }, 'quotes', {
        perPage: 1000,
        onPage: (items, page, total) => setProgress((i + page / total) / leaders.length, `Scarico i riferimenti pp (${leaders[i].username}, ${page}/${total})…`)
      });
      for (const q of list) if (q.bestRace && q.bestRace.pp > 0) races.push({ quoteId: q.quote.quoteId, wpm: q.bestRace.wpm, pp: q.bestRace.pp });
    }
    await store.idbSet(key, { fetchedAt: Date.now(), races });
    return races;
  }

  function toReplay(race) {
    return { raceId: race.raceId, quoteId: race.quoteId, wpm: race.wpm, gamemode: race.gamemode, keystrokeData: race.keystrokeData };
  }

  // ---------------------------------------------------------------- analysis
  async function analyze() {
    if (state.busy) return;
    const s = readForm();
    if (!s.username) { $('#settingsBox').open = true; $('#username').focus(); alertBox('Inserisci il tuo username TypeGG nelle impostazioni.'); return; }
    state.settings = s;
    await store.local.set({ tgcSettings: s });
    fillForm();

    state.busy = true;
    $('#runBtn').disabled = true;
    $('#progressLog').innerHTML = '';
    $('#progressBox').hidden = false;
    $('#emptyBox').hidden = true;
    alertBox(null);
    const api = new TypeGGApi(s.apiKey);
    const u = encodeURIComponent(s.username);
    const warnings = [];

    try {
      // 1. profile
      phase(0, 0.02, 'Leggo il profilo…');
      const profile = await api.get('/users/' + u, { universe: s.universe });
      const st = profile.stats || {};
      log(`Profilo: ${profile.username} — ${nf(st.totalPp)} pp, record ${nf(st.bestWpm && st.bestWpm.value, 2)} WPM.`);

      // 2. API key check
      let keyOk = false;
      if (s.apiKey) {
        try {
          const r = await api.get(`/users/${u}/races`, { perPage: 5, showKeystrokeData: true });
          keyOk = !!(r.races && r.races.some(x => x.keystrokeData));
          if (!keyOk && r.races && r.races.length) warnings.push('La API key non sembra appartenere a questo utente: i replay non sono leggibili, uso la modalità base.');
        } catch (e) {
          if (e.status === 401 || e.status === 403) warnings.push('API key rifiutata da TypeGG (' + e.message + '). Uso la modalità base.');
          else throw e;
        }
      } else {
        warnings.push('Senza API key posso leggere solo i tuoi PB pubblici (modalità base): niente analisi dei replay e niente scheda "Il mio stile".');
      }

      // 3. catalogue
      phase(0.02, 0.32, 'Scarico il catalogo dei testi…');
      const quotes = await loadQuotes(api, s.universe);

      // 4. personal bests
      phase(0.32, 0.40, 'Scarico i tuoi record personali…');
      const pbRaw = await api.paginate(`/users/${u}/quotes`, { status: 'ranked', universe: s.universe, sort: 'timestamp' }, 'quotes', {
        perPage: 1000, onPage: (items, page, total) => setProgress(page / total, `Record personali (${page}/${total})…`)
      });
      const pbs = pbRaw.map(q => ({
        quoteId: q.quote.quoteId, raceId: q.bestRace.raceId, wpm: q.bestRace.wpm, pp: q.bestRace.pp,
        races: q.races, timestamp: q.bestRace.timestamp, quote: slimQuote(q.quote)
      }));
      log(`${nf(pbs.length)} testi giocati con un record personale.`);

      // 5. replays
      let replays = [];
      if (keyOk) {
        phase(0.40, 0.66, 'Scarico i tuoi replay…');
        const nPb = Math.round(s.maxReplays * 0.65);
        const nRecent = s.maxReplays - nPb;
        const pbRep = await api.paginate(`/users/${u}/quotes`, { status: 'any', sort: 'timestamp', showKeystrokeData: true }, 'quotes', {
          perPage: 100, max: nPb, onPage: (items, page) => setProgress(Math.min(1, (page * 100) / s.maxReplays), `Replay dei tuoi record (${nf(Math.min(nPb, page * 100))})…`)
        });
        const seen = new Set();
        for (const q of pbRep) {
          const r = q.bestRace;
          if (r && r.keystrokeData && !seen.has(r.raceId)) { seen.add(r.raceId); replays.push(toReplay(r)); }
        }
        const recent = await api.paginate(`/users/${u}/races`, { showKeystrokeData: true, sort: 'timestamp' }, 'races', {
          perPage: 100, max: nRecent, onPage: (items, page) => setProgress(Math.min(1, (nPb + page * 100) / s.maxReplays), `Replay delle gare recenti (${nf(Math.min(nRecent, page * 100))})…`)
        });
        for (const r of recent) {
          if (r.keystrokeData && r.completionType === 'finished' && r.quoteId && !seen.has(r.raceId)) { seen.add(r.raceId); replays.push(toReplay(r)); }
        }
        log(`${nf(replays.length)} replay scaricati.`);
      }

      // 6. reference pp data
      phase(0.66, 0.76, 'Scarico i dati di riferimento per i pp…');
      let refRaces = [];
      try { refRaces = await loadReference(api, s.universe, profile.userId); }
      catch (e) { warnings.push('Dati di riferimento pp non disponibili (' + e.message + '): uso il modello di stima.'); }

      // 7. analysis in worker
      phase(0.76, 0.93, 'Analizzo il tuo modo di scrivere…');
      const stageText = { replay: 'Decodifico i replay', fit: 'Imparo le tue sequenze di tasti', calib: 'Calibro sui tuoi record', predict: 'Stimo la velocità su ogni testo', pp: 'Calcolo i pp' };
      const stageW = { replay: [0, 0.25], fit: [0.25, 0.45], calib: [0.45, 0.65], predict: [0.65, 0.9], pp: [0.9, 1] };
      const onProg = p => { const w = stageW[p.stage] || [0, 1]; setProgress(w[0] + (w[1] - w[0]) * p.f, stageText[p.stage] + '…'); };
      let res = await callWorker('build', {
        settings: { plannedAttempts: s.planned },
        profile: { bestWpm: st.bestWpm && st.bestWpm.value, totalPp: st.totalPp, isGgPlus: profile.isGgPlus },
        pbs, replays, quotes, refRaces
      }, onProg);

      // 8. refine pp of the best candidates with exact values
      phase(0.93, 0.99, 'Verifico i pp esatti dei testi migliori…');
      const gamma = res.diagnostics.gamma;
      const exKey = 'exactpp-' + s.universe;
      const exCache = (await store.idbGet(exKey)) || {};
      const cands = await callWorker('candidates', { n: 40 });
      const useCalc = keyOk && profile.isGgPlus;
      let done = 0;
      await pool(cands, 3, async c => {
        const hit = exCache[c.id];
        if (!(hit && Date.now() - hit.at < WEEK && (!useCalc || hit.calc))) {
          try {
            if (useCalc) {
              const r = await api.post(`/quotes/${encodeURIComponent(c.id)}/calculate`, { wpm: Math.round(c.w * 100) / 100, isStickyStart: false });
              if (r.pp > 0 && r.wpm > 0) exCache[c.id] = { wpm: r.wpm, pp: r.pp, at: Date.now(), calc: true };
            } else {
              const q = await api.get(`/quotes/${encodeURIComponent(c.id)}`, { results: 1 });
              const top = q.leaderboard && q.leaderboard[0];
              if (top && top.pp > 0 && top.wpm > 0) exCache[c.id] = { wpm: top.wpm, pp: top.pp, at: Date.now() };
            }
          } catch (e) { /* keep estimate */ }
        }
        setProgress(++done / Math.max(1, cands.length));
      });
      await store.idbSet(exKey, exCache);
      const exactK = {};
      for (const [id, v] of Object.entries(exCache)) if (v.pp > 0 && v.wpm > 0) exactK[id] = v.pp / Math.pow(v.wpm, gamma);
      res = await callWorker('pp', { exactK }, onProg);

      // 9. save & render
      phase(0.99, 1, 'Salvo i risultati…');
      const meta = {
        updatedAt: Date.now(), username: profile.username, userId: profile.userId, avatarUrl: profile.avatarUrl,
        universe: s.universe, bestWpm: res.diagnostics.bestWpm, totalPpProfile: st.totalPp, isGgPlus: !!profile.isGgPlus,
        keyOk, warnings, planned: s.planned, apiRequests: api.requests
      };
      const results = { meta, rows: res.rows, style: res.style, diagnostics: res.diagnostics };
      state.quotesById = new Map(quotes.map(q => [q.quoteId, q]));
      for (const pb of pbs) if (!state.quotesById.has(pb.quoteId)) state.quotesById.set(pb.quoteId, pb.quote);
      await store.idbSet('results', results);
      await saveForContentScript(results, res.predictions);
      state.results = results;
      setProgress(1, 'Fatto.');
      log(`Analisi completata (${api.requests} richieste all'API).`);
      $('#settingsBox').open = false;
      renderAll();
      setTimeout(() => { $('#progressBox').hidden = true; }, 1500);
      if (warnings.length) alertBox(warnings.map(esc).join('<br>'), 'info');
    } catch (e) {
      console.error(e);
      alertBox('<b>Analisi interrotta.</b> ' + esc(e.message || e) + (e.status === 404 ? ' — controlla lo username.' : ''));
    } finally {
      state.busy = false;
      $('#runBtn').disabled = false;
    }
  }

  async function saveForContentScript(results, predictions) {
    const top = (arr, n) => arr.slice(0, n).map(r => {
      const q = state.quotesById.get(r.id) || {};
      return { id: r.id, w: r.w, pp: r.pp, gain: r.gain, title: q.source ? q.source.title : '', L: r.L };
    });
    const rowsW = results.rows.slice().sort((a, b) => b.w - a.w);
    const rowsG = results.rows.filter(r => r.gain > 0).sort((a, b) => b.gain - a.gain);
    await store.local.set({
      tgcPredictions: predictions,
      tgcSummary: {
        updatedAt: results.meta.updatedAt, username: results.meta.username, bestWpm: results.meta.bestWpm,
        totalPp: results.diagnostics.totalPpCalc, mode: results.diagnostics.mode,
        topSpeed: top(rowsW, 8), topPp: top(rowsG, 8)
      }
    });
  }

  // ---------------------------------------------------------------- rendering
  function renderAll() {
    const R = state.results;
    const has = !!R;
    $('#statsRow').hidden = !has;
    $('#tabs').hidden = !has;
    $('#emptyBox').hidden = has;
    if (!has) { $$('.tabpanel').forEach(p => (p.hidden = true)); return; }
    const m = R.meta, d = R.diagnostics;

    $('#userChip').hidden = false;
    $('#userName').textContent = m.username;
    $('#userAvatar').hidden = !m.avatarUrl;
    if (m.avatarUrl) $('#userAvatar').src = m.avatarUrl;
    $('#lastRun').textContent = 'analisi del ' + new Date(m.updatedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });

    $('#stBest').textContent = nf(m.bestWpm, 2);
    $('#stPp').textContent = nf(m.totalPpProfile || d.totalPpCalc);
    $('#stPpSub').textContent = 'ricalcolati: ' + nf(d.totalPpCalc);
    $('#stRep').textContent = d.mode === 'replay' ? nf(d.decoded) : '0';
    $('#stRepSub').textContent = d.mode === 'replay'
      ? (d.checked ? `decodifica verificata su ${pct(d.agree / d.checked)} delle gare solo` : 'modello personale attivo')
      : 'modalità base (serve la API key)';
    $('#stErr').textContent = Number.isFinite(d.calib.mape) ? '±' + pct(d.calib.mape, 1) : '–';
    $('#stErrSub').textContent = `errore mediano sui tuoi ${nf(d.calib.n)} record`;

    if (m.warnings && m.warnings.length && !state.busy) alertBox(m.warnings.map(esc).join('<br>'), 'info');

    renderList('speed');
    renderList('pp');
    renderStyle();
    renderAbout();
    selectTab(state.tab);
  }

  function selectTab(tab) {
    state.tab = tab;
    $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.tabpanel').forEach(p => (p.hidden = p.id !== 'tab-' + tab));
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
  }

  function filtersFor(kind) {
    const box = document.querySelector(`.filters[data-list="${kind}"]`);
    return {
      q: box.querySelector('.f-search').value.trim().toLowerCase(),
      min: parseInt(box.querySelector('.f-min').value, 10),
      max: parseInt(box.querySelector('.f-max').value, 10),
      played: box.querySelector('.f-played').value,
      sort: box.querySelector('.f-sort').value
    };
  }

  function filteredRows(kind) {
    const f = filtersFor(kind);
    const Q = state.quotesById;
    let rows = state.results.rows;
    if (kind === 'pp') rows = rows.filter(r => r.gain > 0.005);
    rows = rows.filter(r => {
      if (Number.isFinite(f.min) && r.L < f.min) return false;
      if (Number.isFinite(f.max) && r.L > f.max) return false;
      if (f.played === 'new' && r.myRaces > 0) return false;
      if (f.played === 'played' && !(r.myRaces > 0)) return false;
      if (f.q) {
        const q = Q.get(r.id);
        if (!q) return false;
        const hay = ((q.text || '') + ' ' + (q.source ? q.source.title + ' ' + q.source.author : '')).toLowerCase();
        if (!hay.includes(f.q)) return false;
      }
      return true;
    });
    const key = {
      w: r => r.w, pBeat: r => r.pBeat + r.w * 1e-6, room: r => (r.myWpm ? r.w / r.myWpm : -1),
      gain: r => r.gain, pp: r => r.pp, gpm: r => r.gain / Math.max(0.05, ((r.L - 1) * 12000) / r.w / 60000)
    }[f.sort] || (r => r.w);
    return rows.slice().sort((a, b) => key(b) - key(a));
  }

  function quoteCell(r) {
    const q = state.quotesById.get(r.id) || {};
    const title = q.source ? q.source.title : r.id;
    const author = q.source && q.source.author ? ' — ' + q.source.author : '';
    const text = String(q.text || '').replace(/\s+/g, ' ').slice(0, 220);
    const isNew = !(r.myRaces > 0);
    return `<div class="qtitle">${esc(title)}<span class="qauthor">${esc(author)}</span> ${isNew ? '<span class="pill new">mai giocato</span>' : ''}</div><div class="qtext" title="${esc(q.text || '')}">${esc(text)}</div>`;
  }

  function playCell(r) {
    return `<a class="btn play" href="https://typegg.io/solo/${encodeURIComponent(r.id)}" target="_blank" rel="noopener">Gioca ↗</a>`;
  }

  function wpmCell(r) {
    return `<div class="big">${nf(r.w, 1)}</div><div class="range">${nf(r.lo, 0)}–${nf(r.hi, 0)}</div>`;
  }

  function renderList(kind) {
    const table = kind === 'speed' ? $('#speedTable') : $('#ppTable');
    const rows = filteredRows(kind);
    const n = state.shown[kind];
    const best = state.results.meta.bestWpm;
    let html;
    if (kind === 'speed') {
      html = `<thead><tr><th>#</th><th>Testo</th><th class="num">Caratteri</th><th class="num">Difficoltà</th><th class="num">WPM stimato</th><th class="num">Tuo PB</th><th class="num" title="Probabilità di superare il tuo record di ${nf(best, 1)} WPM">Nuovo record?</th><th></th></tr></thead><tbody>`;
      html += rows.slice(0, n).map((r, i) => {
        const q = state.quotesById.get(r.id) || {};
        return `<tr><td class="rank">${i + 1}</td><td>${quoteCell(r)}</td><td class="num">${nf(r.L)}</td><td class="num">${nf(q.difficulty, 2)}</td><td class="num">${wpmCell(r)}</td>` +
          `<td class="num">${r.myWpm ? nf(r.myWpm, 1) : '<span class="muted">–</span>'}</td>` +
          `<td class="num"><span class="prob"><span class="meter"><i style="width:${(r.pBeat * 100).toFixed(0)}%"></i></span>${pct(r.pBeat)}</span></td><td>${playCell(r)}</td></tr>`;
      }).join('');
    } else {
      html = `<thead><tr><th>#</th><th>Testo</th><th class="num">Caratteri</th><th class="num">WPM stimato</th><th class="num">pp stimati</th><th class="num">Tuoi pp</th><th class="num" title="Aumento atteso dei tuoi pp totali">+ pp totali</th><th class="num">Durata</th><th></th></tr></thead><tbody>`;
      html += rows.slice(0, n).map((r, i) => {
        const est = r.ks === 'stima' ? ' <span class="pill est" title="pp stimati con il modello (±1%)">≈</span>' : '';
        return `<tr><td class="rank">${i + 1}</td><td>${quoteCell(r)}</td><td class="num">${nf(r.L)}</td><td class="num">${wpmCell(r)}</td>` +
          `<td class="num"><div class="big">${nf(r.pp, 1)}${est}</div></td><td class="num">${r.myPp ? nf(r.myPp, 1) : '<span class="muted">–</span>'}</td>` +
          `<td class="num"><span class="gain">+${nf(r.gain, 2)}</span></td><td class="num">${dur(((r.L - 1) * 12000) / r.w)}</td><td>${playCell(r)}</td></tr>`;
      }).join('');
    }
    html += '</tbody>';
    if (!rows.length) html = '<tbody><tr><td class="none">Nessun testo con questi filtri.</td></tr></tbody>';
    table.innerHTML = html;
    document.querySelector(`[data-more="${kind}"]`).hidden = rows.length <= n;
  }

  function seqList(items, valueFn, labelFn, colorFn) {
    if (!items || !items.length) return '<p class="muted">Dati insufficienti.</p>';
    const max = Math.max(...items.map(valueFn));
    return '<ul class="seq-list">' + items.slice(0, 15).map(it => {
      const v = valueFn(it);
      return `<li><div><span class="seq">${esc(it.seq || it.word)}</span><div class="seq-bar"><i style="width:${Math.max(4, (v / max) * 100).toFixed(0)}%;background:${colorFn}"></i></div></div><div class="num">${labelFn(it)}</div></li>`;
    }).join('') + '</ul>';
  }

  function renderStyle() {
    const S = state.results.style;
    const body = $('#styleBody');
    if (!S) {
      body.innerHTML = '<div class="card"><p>Questa scheda richiede i tuoi replay: aggiungi la tua <b>API key</b> nelle impostazioni e rilancia l\'analisi.</p></div>';
      return;
    }
    const w = it => `${nf(it.wpm, 0)} wpm <span class="muted small">×${nf(it.n)}</span>`;
    const e = it => `${pct(it.rate != null ? it.rate : it.errRate, 1)} <span class="muted small">×${nf(it.n)}</span>`;
    const slowB = S.slowBigrams.slice(0, 5).map(x => x.seq).join(', ');
    const errB = S.errorBigrams.slice(0, 5).map(x => x.seq).join(', ');
    const slowW = S.slowWords.slice(0, 5).map(x => x.word).join(', ');
    body.innerHTML = `
      <div class="card tips">
        <h3 style="margin-top:0">In sintesi</h3>
        <ul>
          <li>Velocità media per carattere nei replay analizzati: <b>${nf(S.baseWpm, 0)} wpm</b> (errori inclusi), su ${nf(S.charCount)} caratteri.</li>
          <li>Inizi un errore in media ogni <b>${S.errorRate > 0 ? nf(1 / S.errorRate, 0) : '–'}</b> caratteri (${pct(S.errorRate, 2)}).</li>
          <li>Sequenze dove perdi più tempo: <span class="seq">${esc(slowB || '–')}</span>. Parole lente frequenti: <span class="seq">${esc(slowW || '–')}</span>.</li>
          <li>Sequenze dove sbagli più spesso: <span class="seq">${esc(errB || '–')}</span>. Su queste conviene rallentare un attimo: un errore costa molto più di qualche millisecondo.</li>
          <li>I testi pieni delle tue parole e sequenze veloci finiscono in cima alla scheda <b>Più veloci</b>.</li>
        </ul>
      </div>
      <div class="style-grid">
        <div class="card style-card"><h3>Parole più veloci</h3><p>Le parole che scrivi più rapidamente (spazio incluso).</p>${seqList(S.fastWords, x => x.wpm, w, 'var(--good)')}</div>
        <div class="card style-card"><h3>Parole più lente</h3><p>Viste almeno 4 volte.</p>${seqList(S.slowWords, x => x.wpm, w, 'var(--accent-2)')}</div>
        <div class="card style-card"><h3>Parole con più errori</h3><p>Percentuale di volte in cui hai sbagliato.</p>${seqList(S.errorWords, x => x.errRate, e, 'var(--bad)')}</div>
        <div class="card style-card"><h3>Coppie di tasti più veloci</h3><p>Tempo per il secondo carattere (␣ = spazio).</p>${seqList(S.fastBigrams, x => x.wpm, w, 'var(--good)')}</div>
        <div class="card style-card"><h3>Coppie di tasti più lente</h3><p>Errori e esitazioni inclusi.</p>${seqList(S.slowBigrams, x => x.wpm, w, 'var(--accent-2)')}</div>
        <div class="card style-card"><h3>Coppie dove sbagli di più</h3><p>Quanto spesso inizi un errore sul secondo tasto.</p>${seqList(S.errorBigrams, x => x.rate, e, 'var(--bad)')}</div>
        <div class="card style-card"><h3>Sequenze di 3 tasti più veloci</h3><p>Il tempo dell'ultimo tasto nel contesto.</p>${seqList(S.fastTrigrams, x => x.wpm, w, 'var(--good)')}</div>
        <div class="card style-card"><h3>Sequenze di 3 tasti più lente</h3><p>Buone candidate per esercizi mirati.</p>${seqList(S.slowTrigrams, x => x.wpm, w, 'var(--accent-2)')}</div>
      </div>`;
  }

  function scatterSvg(rows) {
    if (!rows || rows.length < 5) return '';
    const W = 560, H = 360, P = 44;
    const vals = rows.flatMap(r => [r.actual, r.pred]).filter(Number.isFinite);
    const lo = Math.floor(Math.min(...vals) / 10) * 10, hi = Math.ceil(Math.max(...vals) / 10) * 10;
    const sx = v => P + ((v - lo) / (hi - lo)) * (W - P - 14);
    const sy = v => H - P - ((v - lo) / (hi - lo)) * (H - P - 14);
    const ticks = [];
    const step = Math.max(10, Math.round((hi - lo) / 5 / 10) * 10);
    for (let t = lo; t <= hi; t += step) {
      ticks.push(`<line x1="${sx(t)}" y1="${sy(lo)}" x2="${sx(t)}" y2="${sy(hi)}" stroke="#18215a"/><text x="${sx(t)}" y="${H - P + 16}" fill="#8d97c7" font-size="11" text-anchor="middle">${t}</text>`);
      ticks.push(`<line x1="${sx(lo)}" y1="${sy(t)}" x2="${sx(hi)}" y2="${sy(t)}" stroke="#18215a"/><text x="${P - 6}" y="${sy(t) + 4}" fill="#8d97c7" font-size="11" text-anchor="end">${t}</text>`);
    }
    const pts = rows.slice(0, 1500).map(r => `<circle cx="${sx(r.pred).toFixed(1)}" cy="${sy(r.actual).toFixed(1)}" r="2.2" fill="#35d0ff" fill-opacity=".45"/>`).join('');
    return `<svg class="scatter" viewBox="0 0 ${W} ${H}" role="img" aria-label="WPM stimato contro WPM reale">
      ${ticks.join('')}
      <line x1="${sx(lo)}" y1="${sy(lo)}" x2="${sx(hi)}" y2="${sy(hi)}" stroke="#ff8a3d" stroke-dasharray="4 4"/>
      ${pts}
      <text x="${(W + P) / 2}" y="${H - 6}" fill="#c6cdf2" font-size="12" text-anchor="middle">WPM stimato</text>
      <text x="12" y="${H / 2}" fill="#c6cdf2" font-size="12" text-anchor="middle" transform="rotate(-90 12 ${H / 2})">Tuo PB reale</text>
    </svg>`;
  }

  function renderAbout() {
    const R = state.results, d = R.diagnostics;
    $('#aboutBody').innerHTML = `
      <div class="card about">
        <h3 style="margin-top:0">Come vengono calcolate le stime</h3>
        <ol>
          <li><b>Replay.</b> Ogni replay viene ricostruito tasto per tasto (stesso formato del decoder ufficiale di TypeGG). Per ogni carattere misuro il tempo tra quando hai finito il carattere precedente e quando hai scritto giusto questo, <i>compreso il tempo perso negli errori</i>.</li>
          <li><b>Il tuo stile.</b> Da questi tempi imparo il tuo costo personale per ogni carattere, coppia e terna di tasti e per le parole che hai già scritto. Ogni gara ha un suo fattore "forma" così una giornata storta non sporca le statistiche.</li>
          <li><b>Calibrazione.</b> Confronto la previsione con i tuoi record personali e correggo per lunghezza del testo, numero di tentativi, data e difficoltà ufficiale. Il risultato è una stima del <b>PB che puoi realisticamente fare</b> dopo ${nf(R.meta.planned)} tentativi; l'intervallo mostrato è ±1 deviazione tipica.</li>
          <li><b>pp.</b> Su TypeGG i pp di un testo crescono come <code>K·WPM<sup>γ</sup></code> (γ ≈ ${nf(d.gamma, 3)} sui dati reali). K lo prendo dal tuo PB, dai record dei migliori giocatori o, per i primi testi della lista, dalla classifica del testo${R.meta.isGgPlus ? ' / dal calcolatore pp ufficiale (GG+)' : ''}. Altrimenti lo stimo da difficoltà e lunghezza (errore ~1%).</li>
          <li><b>pp totali.</b> Il guadagno è calcolato con la formula ufficiale: somma dei tuoi 250 migliori pp pesati 0,99·0,97<sup>i</sup> + 0,01, considerando l'incertezza della stima.</li>
        </ol>
        <h3>Affidabilità di questa analisi</h3>
        <div class="diag">
          <div><span class="muted small">Modalità</span><b>${d.mode === 'replay' ? 'Replay personali' : 'Base (solo PB)'}</b></div>
          <div><span class="muted small">Replay decodificati</span><b>${nf(d.decoded)} / ${nf(d.replays)}</b></div>
          <div><span class="muted small">WPM ricostruito = WPM ufficiale (±1,5%)</span><b>${d.checked ? pct(d.agree / d.checked, 1) : '–'}</b></div>
          <div><span class="muted small">Errore mediano sui tuoi PB</span><b>${Number.isFinite(d.calib.mape) ? pct(d.calib.mape, 1) : '–'}</b></div>
          <div><span class="muted small">Deviazione tipica (log)</span><b>${nf(d.calib.sigma, 3)}</b></div>
          <div><span class="muted small">Esponente pp γ</span><b>${nf(d.gamma, 3)}</b></div>
          <div><span class="muted small">Errore modello K</span><b>${Number.isFinite(d.kfit.rmse) ? pct(d.kfit.rmse, 2) : 'predefinito'}</b></div>
          <div><span class="muted small">pp esatti verificati</span><b>${nf(d.exactK)}</b></div>
          <div><span class="muted small">Testi stimati</span><b>${nf(d.quotesPredicted)}</b></div>
        </div>
        <h3>Stima contro realtà</h3>
        <p class="muted">Ogni punto è un tuo record: in orizzontale la stima (calcolata senza usare quella gara), in verticale il WPM reale. Più i punti stanno sulla diagonale, più le stime sono affidabili.</p>
        ${scatterSvg(d.calibRows)}
        <h3>Privacy</h3>
        <p>Username, API key e risultati restano nel tuo browser. L'estensione parla solo con <code>api.typegg.io</code>. Non è affiliata a TypeGG.</p>
      </div>`;
  }

  // ---------------------------------------------------------------- events & init
  function bind() {
    $('#settingsForm').addEventListener('submit', e => { e.preventDefault(); analyze(); });
    $('#runBtn').addEventListener('click', analyze);
    $('#toggleKey').addEventListener('click', () => {
      const i = $('#apiKey');
      i.type = i.type === 'password' ? 'text' : 'password';
      $('#toggleKey').textContent = i.type === 'password' ? 'Mostra' : 'Nascondi';
    });
    $('#clearCache').addEventListener('click', async () => {
      await store.idbClear();
      await store.local.remove(['tgcPredictions', 'tgcSummary']);
      state.results = null;
      renderAll();
      alertBox('Cache svuotata. La prossima analisi riscaricherà tutto.', 'info');
    });
    $$('#tabs button').forEach(b => b.addEventListener('click', () => selectTab(b.dataset.tab)));
    $$('.filters').forEach(box => {
      const kind = box.dataset.list;
      let t = null;
      box.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(() => { state.shown[kind] = PAGE; renderList(kind); }, 120);
      });
    });
    $$('[data-more]').forEach(b => b.addEventListener('click', () => {
      const kind = b.dataset.more;
      state.shown[kind] += PAGE;
      renderList(kind);
    }));
    window.addEventListener('hashchange', () => {
      const t = location.hash.slice(1);
      if (['speed', 'pp', 'style', 'about'].includes(t) && state.results) selectTab(t);
    });
  }

  async function init() {
    bind();
    const { tgcSettings } = await store.local.get(['tgcSettings']);
    if (tgcSettings) state.settings = Object.assign(state.settings, tgcSettings);
    fillForm();
    const h = location.hash.slice(1);
    if (['speed', 'pp', 'style', 'about'].includes(h)) state.tab = h;
    const results = await store.idbGet('results').catch(() => null);
    if (results && results.meta && results.meta.universe) {
      const cache = await store.idbGet('quotes-' + results.meta.universe);
      state.quotesById = new Map((cache ? cache.quotes : []).map(q => [q.quoteId, q]));
      state.results = results;
    }
    if (!state.settings.username) $('#settingsBox').open = true;
    renderAll();
  }

  init();
})();
