/* global importScripts, TGC */
importScripts('keystrokes.js', 'model.js', 'analyze.js');

const analyzer = new TGC.analyze.Analyzer();
let lastPost = 0;

self.onmessage = (e) => {
  const { id, type, payload } = e.data || {};
  const progress = (stage, f) => {
    const now = Date.now();
    if (now - lastPost > 120) { lastPost = now; self.postMessage({ id, progress: { stage, f } }); }
  };
  try {
    let result;
    if (type === 'build') result = analyzer.build(payload, progress);
    else if (type === 'pp') result = analyzer.ppPass(payload.exactK || {}, progress);
    else if (type === 'candidates') result = analyzer.refineCandidates(payload.n || 40);
    else throw new Error('Messaggio sconosciuto: ' + type);
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: String((err && err.stack) || err) });
  }
};
