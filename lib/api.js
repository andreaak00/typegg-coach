/* TypeGG Coach — minimal client for the official TypeGG public API (https://api.typegg.io/v1/docs). */
(function (root) {
  'use strict';

  const BASE = 'https://api.typegg.io/v1';
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  class TypeGGApi {
    constructor(apiKey) {
      this.key = (apiKey || '').trim();
      this.requests = 0;
    }

    _headers(json) {
      const h = { Accept: 'application/json' };
      if (this.key) h.Authorization = 'Bearer ' + this.key;
      if (json) h['Content-Type'] = 'application/json';
      return h;
    }

    async _fetch(url, init, attempt = 0) {
      this.requests++;
      let res;
      try {
        res = await fetch(url, init);
      } catch (e) {
        if (attempt < 4) { await sleep(1000 * 2 ** attempt); return this._fetch(url, init, attempt + 1); }
        throw new ApiError(0, 'Rete non raggiungibile: ' + e.message);
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 6) {
          const ra = parseFloat(res.headers.get('Retry-After'));
          await sleep(Number.isFinite(ra) ? ra * 1000 : 1500 * 2 ** attempt);
          return this._fetch(url, init, attempt + 1);
        }
      }
      if (!res.ok) {
        let msg = res.statusText;
        try { const j = await res.json(); msg = j.message || msg; } catch (e) { /* ignore */ }
        if (res.status === 401) msg = 'API key non valida o revocata (401).';
        throw new ApiError(res.status, msg);
      }
      return res.json();
    }

    get(path, params) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      const url = BASE + path + (qs.toString() ? '?' + qs : '');
      return this._fetch(url, { headers: this._headers(false) });
    }

    post(path, body) {
      return this._fetch(BASE + path, { method: 'POST', headers: this._headers(true), body: JSON.stringify(body) });
    }

    /** Fetch pages until `max` items or the last page. onPage(items, page, totalPages). */
    async paginate(path, params, key, { max = Infinity, perPage = 1000, onPage, stop } = {}) {
      const out = [];
      for (let page = 1; ; page++) {
        const r = await this.get(path, Object.assign({}, params, { page, perPage: Math.min(perPage, Math.max(1, max - out.length)) }));
        const items = r[key] || [];
        out.push(...items);
        if (onPage) onPage(items, page, r.totalPages || page, r.totalCount);
        if (!items.length || page >= (r.totalPages || page) || out.length >= max) break;
        if (stop && stop(items)) break;
      }
      return out.slice(0, max);
    }
  }

  root.TGC = root.TGC || {};
  root.TGC.TypeGGApi = TypeGGApi;
  root.TGC.ApiError = ApiError;
})(typeof self !== 'undefined' ? self : globalThis);
