/*
 * TypeGG Coach — keystroke replay decoder.
 *
 * Decodes TypeGG's compact keystroke format ([version, text, sticky, encoded])
 * and replays it to find, for every character of the text, the moment it was
 * first typed correctly. From that we get a "net" time per character (which
 * includes the time lost on mistakes) and the positions where errors happened.
 *
 * The decoding logic is a port of the reference decoder in the official
 * TypeGG Discord bot (typegg-io/eggert-bot, utils/keystroke_codec.py).
 */
(function (root) {
  'use strict';

  const NEWLINE_GLYPH = '⏎'; // ⏎

  function normC(c) {
    return c === NEWLINE_GLYPH || c === '\r' ? '\n' : c;
  }

  function isBreak(c) {
    return c === ' ' || c === '\n' || c === NEWLINE_GLYPH;
  }

  function isDigit(c) {
    return c !== undefined && c >= '0' && c <= '9';
  }

  // Go's strconv.Atoi semantics: optional sign + digits, else null.
  function atoi(s) {
    if (!/^[+-]?\d+$/.test(s)) return null;
    return parseInt(s, 10);
  }

  function clampSplice(arr, start, end, insert) {
    if (start < 0) start = 0;
    if (end > arr.length) end = arr.length;
    if (start > end) {
      // insert-only when start beyond end (used by insertAt) is handled below
      return arr;
    }
    const out = arr.slice(0, start);
    if (insert) for (const c of insert) out.push(c);
    for (let i = end; i < arr.length; i++) out.push(arr[i]);
    return out;
  }

  function insertAt(arr, pos, key) {
    if (pos < 0) pos = 0;
    if (pos > arr.length) pos = arr.length;
    return clampSplice(arr, pos, pos, Array.from(key));
  }

  function deleteRange(arr, start, end) {
    if (start < 0) start = 0;
    if (end > arr.length) end = arr.length;
    if (start >= end) return arr;
    return clampSplice(arr, start, end, null);
  }

  function replaceRange(arr, start, end, key) {
    if (start < 0) start = 0;
    if (end > arr.length) end = arr.length;
    if (start > end) start = end;
    return clampSplice(arr, start, end, Array.from(key));
  }

  // Consume every whole word (including its trailing space/newline) that the
  // input buffer matches. Returns [newInput, newCompleted].
  function wordComplete(input, text, completed) {
    while (input.length > 0 && completed < text.length) {
      let brk = -1;
      for (let i = completed; i < text.length; i++) {
        if (isBreak(text[i])) { brk = i - completed; break; }
      }
      if (brk < 0) break;
      const wlen = brk + 1;
      if (input.length < wlen) break;
      let ok = true;
      for (let i = 0; i < wlen; i++) {
        if (normC(input[i]) !== normC(text[completed + i])) { ok = false; break; }
      }
      if (!ok) break;
      input = input.slice(wlen);
      completed += wlen;
    }
    return [input, completed];
  }

  // Read a key starting at i: a lone '|' is the key itself, otherwise read up
  // to the next '|'.
  function readKey(runes, i) {
    if (i >= runes.length) return ['', i];
    if (runes[i] === '|') return ['|', i + 1];
    const start = i;
    while (i < runes.length && runes[i] !== '|') i++;
    return [runes.slice(start, i).join(''), i];
  }

  /**
   * Decode + replay. Returns:
   *  {
   *    text: string[] (code points),
   *    sticky: boolean,
   *    reach: Float64Array  // time (ms from race start) each char was first correct, NaN if never
   *    errors: Uint16Array  // number of times an error started while this char was expected
   *    keystrokes: number,
   *    complete: boolean    // whole text reached
   *  }
   */
  function replay(raw) {
    if (!Array.isArray(raw) || raw.length < 4) throw new Error('Formato keystroke non valido');
    const version = raw[0];
    if (version !== 1 && version !== 2) throw new Error('Versione codec sconosciuta: ' + version);
    const text = Array.from(String(raw[1]).replace(/\r\n/g, '\n'));
    const sticky = raw[2] !== 0 && raw[2] !== false;
    const enc = raw[3] || '';
    const L = text.length;
    const normText = text.map(normC);

    const reach = new Float64Array(L).fill(NaN);
    const errors = new Uint16Array(L);
    let maxP = 0;

    const runes = Array.from(enc);
    let i = 0;
    let t = 0;
    let input = [];
    let completed = 0;
    let expectedNext = 0;
    let count = 0;
    let dirty = false;

    function correctPrefix() {
      let p = completed;
      for (let j = 0; j < input.length; j++) {
        if (completed + j >= L) break;
        if (normC(input[j]) !== normText[completed + j]) break;
        p++;
      }
      return p;
    }

    while (i < runes.length) {
      let num = '';
      while (i < runes.length && isDigit(runes[i])) { num += runes[i]; i++; }
      if (i >= runes.length) break;
      if (num === '') {
        // malformed: skip to next number
        while (i < runes.length && !isDigit(runes[i])) i++;
        continue;
      }
      const dt = parseInt(num, 10);
      t += dt;

      // modifiers (v2)
      if (i + 1 < runes.length) {
        const m = runes[i], n = runes[i + 1];
        if ('LRSCV'.includes(m) && (n === '+' || n === '>')) i++;
        else if ('XM'.includes(m) && (n === '<' || n === '-' || n === '=')) i++;
      }

      const code = runes[i];
      i++;
      let inserted = false;
      let valid = true;

      if (code === '^') {
        let compPos = expectedNext;
        if (i < runes.length && isDigit(runes[i])) {
          let j = i;
          while (j < runes.length && isDigit(runes[j])) j++;
          if (j < runes.length && runes[j] === ',') {
            compPos = parseInt(runes.slice(i, j).join(''), 10);
            i = j + 1;
          }
        }
        let key = '';
        while (i < runes.length && runes[i] !== ':') { key += runes[i]; i++; }
        i++;
        key = key.normalize('NFC');
        while (i < runes.length && runes[i] !== ':') i++; // steps
        i++;
        while (i < runes.length && runes[i] !== '|') i++; // times
        input = insertAt(input, compPos, key);
        inserted = true;
      } else if (code === '+') {
        if (i >= runes.length) break;
        const r = readKey(runes, i); i = r[1];
        input = insertAt(input, expectedNext, r[0]);
        inserted = true;
      } else if (code === '>') {
        let ps = '';
        while (i < runes.length && runes[i] !== ',') { ps += runes[i]; i++; }
        i++;
        const pos = atoi(ps);
        if (pos === null) { valid = false; }
        else {
          if (i >= runes.length) break;
          const r = readKey(runes, i); i = r[1];
          input = insertAt(input, pos, r[0]);
          inserted = true;
        }
      } else if (code === '<') {
        const ds = expectedNext - 1;
        if (ds >= 0) input = deleteRange(input, ds, ds + 1);
      } else if (code === '-') {
        let ss = '';
        while (i < runes.length && isDigit(runes[i])) { ss += runes[i]; i++; }
        const ds = atoi(ss);
        if (ds === null) { valid = false; }
        else {
          let de = expectedNext;
          if (i < runes.length && runes[i] === ',') {
            i++;
            let es = '';
            while (i < runes.length && isDigit(runes[i])) { es += runes[i]; i++; }
            de = atoi(es);
            if (de === null) valid = false;
          }
          if (valid) input = deleteRange(input, ds, de);
        }
      } else if (code === '=') {
        let ss = '';
        while (i < runes.length && isDigit(runes[i])) { ss += runes[i]; i++; }
        i++; // skip ','
        const rs = atoi(ss);
        if (rs === null) { valid = false; }
        else {
          let look = i;
          while (look < runes.length && isDigit(runes[look])) look++;
          let key, re;
          if (look > i && look < runes.length && runes[look] === ',') {
            let es = '';
            while (i < runes.length && isDigit(runes[i])) { es += runes[i]; i++; }
            i++;
            if (i >= runes.length) break;
            const r = readKey(runes, i); i = r[1]; key = r[0];
            re = atoi(es);
            if (re === null) valid = false;
          } else {
            if (i >= runes.length) break;
            const r = readKey(runes, i); i = r[1]; key = r[0];
            re = expectedNext;
          }
          if (valid) { input = replaceRange(input, rs, re, key); inserted = key.length > 0; }
        }
      } else if (code === '~') {
        let ps = '';
        if (i < runes.length && runes[i] === '-') { ps += '-'; i++; }
        while (i < runes.length && isDigit(runes[i])) { ps += runes[i]; i++; }
        if (atoi(ps) === null) valid = false;
        // redundant: no change
      } else {
        valid = false;
      }

      if (valid) {
        count++;
        const r = wordComplete(input, text, completed);
        input = r[0]; completed = r[1];
        expectedNext = input.length;

        const p = correctPrefix();
        const nowDirty = p < completed + input.length;
        if (inserted && nowDirty && !dirty && p < L) errors[p]++;
        dirty = nowDirty;
        if (p > maxP) {
          for (let k = maxP; k < p; k++) reach[k] = t;
          maxP = p;
        }
      }

      if (i < runes.length && runes[i] === '|') i++;
    }

    return { text, sticky, reach, errors, keystrokes: count, complete: maxP >= L && L > 0 };
  }

  /**
   * Per-character net times (ms) for positions 1..L-1: time between the
   * previous char and this one being first typed correctly. Index 0 is NaN.
   */
  function netDeltas(rep) {
    const L = rep.text.length;
    const d = new Float64Array(L).fill(NaN);
    for (let k = 1; k < L; k++) {
      const a = rep.reach[k - 1], b = rep.reach[k];
      if (!Number.isNaN(a) && !Number.isNaN(b)) d[k] = Math.max(0, b - a);
    }
    return d;
  }

  /** WPM as TypeGG computes it: (L-1)/5 characters over first→last char time. */
  function replayWpm(rep) {
    const L = rep.text.length;
    if (L < 2 || !rep.complete) return NaN;
    const T = rep.reach[L - 1] - rep.reach[0];
    return T > 0 ? ((L - 1) * 12000) / T : NaN;
  }

  const api = { replay, netDeltas, replayWpm, normC, isBreak, wordComplete };
  root.TGC = root.TGC || {};
  root.TGC.keystrokes = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
