/* TypeGG Coach — content script for typegg.io: estimate badges on quote cards + floating panel. */
(() => {
  'use strict';
  if (window.__tgcLoaded) return;
  window.__tgcLoaded = true;

  let preds = {};
  let summary = null;
  let panelOpen = false;

  const nf = (x, d = 0) => (Number.isFinite(x) ? x.toLocaleString('it-IT', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // compact prediction: [wpm, pp, gain, pBeat, lo, hi, myWpm, myPp]
  function pred(id) {
    const p = preds[id];
    if (!p) return null;
    return { w: p[0], pp: p[1], gain: p[2], pBeat: p[3], lo: p[4], hi: p[5], myWpm: p[6], myPp: p[7] };
  }

  function quoteIdFromPath(path) {
    const m = /^\/solo\/([a-z0-9_]+)/i.exec(path || location.pathname);
    return m ? m[1] : null;
  }

  // ---------------------------------------------------------------- card badges
  function badgeHtml(p) {
    if (!p) return '<span class="tgc-b-brand">Coach</span><span class="tgc-b-muted">nessuna stima per questo testo</span>';
    const gain = p.gain >= 0.05 ? `<span class="tgc-b-gain">+${nf(p.gain, 1)} pp totali</span>` : '';
    const pb = p.myWpm ? `<span class="tgc-b-muted">PB ${nf(p.myWpm, 1)}</span>` : '<span class="tgc-b-new">mai giocato</span>';
    return `<span class="tgc-b-brand">Coach</span><span class="tgc-b-wpm">≈ ${nf(p.w, 0)} wpm</span>` +
      `<span class="tgc-b-muted">${nf(p.lo, 0)}–${nf(p.hi, 0)}</span>` +
      (p.pp > 0 ? `<span class="tgc-b-pp">${nf(p.pp, 0)} pp</span>` : '') + gain + pb;
  }

  function decorateCards() {
    if (!summary) return;
    const anchors = document.querySelectorAll('a[href*="/solo/"]');
    for (const a of anchors) {
      const id = quoteIdFromPath(new URL(a.getAttribute('href'), location.origin).pathname);
      if (!id) continue;
      const isCard = a.classList.contains('qb-quote') || a.offsetHeight > 120;
      if (!isCard) continue;
      let b = a.querySelector(':scope > .tgc-badge');
      if (b && b.dataset.id === id && b.dataset.v === String(summary.updatedAt)) continue;
      if (!b) {
        b = document.createElement('div');
        b.className = 'tgc-badge';
        a.appendChild(b);
      }
      b.dataset.id = id;
      b.dataset.v = String(summary.updatedAt);
      b.innerHTML = badgeHtml(pred(id));
    }
  }

  // ---------------------------------------------------------------- floating panel (shadow DOM)
  const host = document.createElement('div');
  host.id = 'tgc-root';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: "DM Sans", system-ui, -apple-system, "Segoe UI", sans-serif; }
      .wrap { position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
      .pill {
        display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none;
        background: #0a1036ee; color: #e8ecff; border: 1px solid #263380; border-radius: 999px;
        padding: 7px 12px 7px 8px; font-size: 13px; font-weight: 600; box-shadow: 0 6px 22px #0008; backdrop-filter: blur(6px);
      }
      .pill:hover { border-color: #35d0ff; }
      .dot { width: 22px; height: 22px; border-radius: 50%; background: linear-gradient(135deg, #35d0ff, #ff8a3d); display: grid; place-items: center; color: #001226; font-weight: 800; font-size: 12px; }
      .gain { color: #3ee08f; }
      .panel {
        width: 330px; max-height: min(70vh, 560px); overflow: auto; background: #0a1036f7; color: #e8ecff;
        border: 1px solid #263380; border-radius: 16px; padding: 14px; box-shadow: 0 12px 40px #000a; font-size: 13px;
      }
      .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
      .title { font-weight: 750; font-size: 14px; }
      .x { background: none; border: 0; color: #8d97c7; font-size: 18px; cursor: pointer; line-height: 1; }
      .muted { color: #8d97c7; }
      .cur { background: #050a2a; border: 1px solid #1c2660; border-radius: 12px; padding: 10px 12px; margin-bottom: 12px; }
      .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; margin-top: 6px; }
      .k { font-size: 11px; color: #8d97c7; text-transform: uppercase; letter-spacing: .5px; }
      .v { font-size: 17px; font-weight: 750; font-variant-numeric: tabular-nums; }
      h4 { margin: 10px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .6px; color: #8d97c7; }
      ol { margin: 0; padding: 0; list-style: none; }
      li a { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 6px 8px; border-radius: 8px; color: #e8ecff; text-decoration: none; }
      li a:hover { background: #111a52; }
      .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .n { font-variant-numeric: tabular-nums; color: #35d0ff; font-weight: 650; }
      .n.g { color: #3ee08f; }
      .btn { margin-top: 12px; width: 100%; padding: 9px; border-radius: 10px; border: 1px solid #1a8fe0; background: linear-gradient(180deg, #2bb8ff, #1a8fe0); color: #001226; font-weight: 700; cursor: pointer; font-size: 13px; }
      .note { font-size: 11px; color: #8d97c7; margin-top: 8px; }
    </style>
    <div class="wrap">
      <div class="panel" hidden></div>
      <div class="pill" role="button" tabindex="-1"><span class="dot">C</span><span class="pill-text">Coach</span></div>
    </div>`;
  const $panel = shadow.querySelector('.panel');
  const $pill = shadow.querySelector('.pill');
  const $pillText = shadow.querySelector('.pill-text');

  $pill.addEventListener('mousedown', e => e.preventDefault()); // don't steal focus from the typing box
  $pill.addEventListener('click', () => { panelOpen = !panelOpen; renderPanel(); });
  $panel.addEventListener('mousedown', e => { if (!e.target.closest('a')) e.preventDefault(); });
  $panel.addEventListener('click', e => {
    if (e.target.closest('.x')) { panelOpen = false; renderPanel(); }
    if (e.target.closest('.btn')) chrome.runtime.sendMessage({ type: 'tgc-open-dashboard', hash: e.target.closest('.btn').dataset.hash || '' });
  });

  function renderPill() {
    const id = quoteIdFromPath();
    const p = id ? pred(id) : null;
    if (p) {
      $pillText.innerHTML = `≈ ${nf(p.w, 0)} wpm` + (p.gain >= 0.05 ? ` · <span class="gain">+${nf(p.gain, 1)} pp</span>` : (p.pp > 0 ? ` · ${nf(p.pp, 0)} pp` : ''));
    } else {
      $pillText.textContent = 'Coach';
    }
  }

  function listHtml(items, kind) {
    if (!items || !items.length) return '<p class="muted">Nessun dato.</p>';
    return '<ol>' + items.slice(0, 5).map(it => {
      const val = kind === 'pp' ? `<span class="n g">+${nf(it.gain, 1)}</span>` : `<span class="n">${nf(it.w, 0)}</span>`;
      return `<li><a href="https://typegg.io/solo/${encodeURIComponent(it.id)}"><span class="t">${esc(it.title || it.id)}</span>${val}</a></li>`;
    }).join('') + '</ol>';
  }

  function renderPanel() {
    renderPill();
    $panel.hidden = !panelOpen;
    if (!panelOpen) return;
    if (!summary) {
      $panel.innerHTML = `<div class="head"><span class="title">TypeGG Coach</span><button class="x" title="Chiudi">×</button></div>
        <p>Nessuna analisi ancora. Apri la dashboard, inserisci username e API key e avvia l'analisi.</p>
        <button class="btn">Apri dashboard</button>`;
      return;
    }
    const id = quoteIdFromPath();
    const p = id ? pred(id) : null;
    let cur = '';
    if (id) {
      cur = p ? `<div class="cur"><div class="muted">Questo testo</div>
          <div class="grid">
            <div><div class="k">WPM stimato</div><div class="v">${nf(p.w, 1)}</div><div class="muted">${nf(p.lo, 0)}–${nf(p.hi, 0)}</div></div>
            <div><div class="k">pp stimati</div><div class="v">${p.pp > 0 ? nf(p.pp, 1) : '–'}</div></div>
            <div><div class="k">+ pp totali</div><div class="v" style="color:#3ee08f">+${nf(p.gain, 2)}</div></div>
            <div><div class="k">Tuo PB</div><div class="v">${p.myWpm ? nf(p.myWpm, 1) : '–'}</div><div class="muted">${p.myPp ? nf(p.myPp, 1) + ' pp' : 'mai giocato'}</div></div>
          </div>
          <div class="note">Probabilità di battere il tuo record (${nf(summary.bestWpm, 1)} WPM): <b>${nf(p.pBeat * 100, 0)}%</b></div>
        </div>`
        : `<div class="cur muted">Nessuna stima per questo testo (forse è nuovo o in un'altra lingua). Rilancia l'analisi dalla dashboard.</div>`;
    }
    const age = Math.round((Date.now() - summary.updatedAt) / 3600000);
    $panel.innerHTML = `<div class="head"><span class="title">TypeGG Coach</span><button class="x" title="Chiudi">×</button></div>
      ${cur}
      <h4>Più veloci per te</h4>${listHtml(summary.topSpeed, 'speed')}
      <h4>Più pp per te</h4>${listHtml(summary.topPp, 'pp')}
      <button class="btn" data-hash="speed">Apri dashboard completa</button>
      <div class="note">Analisi di ${esc(summary.username)} · ${age < 1 ? 'meno di un\'ora fa' : age < 48 ? age + ' ore fa' : Math.round(age / 24) + ' giorni fa'}${summary.mode === 'base' ? ' · modalità base' : ''}</div>`;
  }

  // ---------------------------------------------------------------- data & lifecycle
  function load() {
    chrome.storage.local.get(['tgcPredictions', 'tgcSummary'], r => {
      preds = r.tgcPredictions || {};
      summary = r.tgcSummary || null;
      renderPanel();
      decorateCards();
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.tgcPredictions || changes.tgcSummary)) load();
  });

  function mount() {
    if (!document.body) return setTimeout(mount, 100);
    document.body.appendChild(host);
    load();
    let lastPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastPath) { lastPath = location.pathname; renderPanel(); }
      if (!host.isConnected) document.body.appendChild(host);
    }, 400);
    let t = null;
    new MutationObserver(() => { clearTimeout(t); t = setTimeout(decorateCards, 250); })
      .observe(document.body, { childList: true, subtree: true });
  }
  mount();
})();
