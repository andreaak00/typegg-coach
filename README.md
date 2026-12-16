# TypeGG Coach

A Chrome extension that analyses your own replays on [TypeGG](https://typegg.io) and tells you
**which texts you are likely to type fastest** and **where a new personal best would add the most pp**.

> Unofficial project, not affiliated with TypeGG. It only talks to the official public API (`api.typegg.io`).

## What it does

- **Fastest texts** – for every quote in the catalogue it predicts your WPM, an interval around it
  and the probability of beating your current record.
- **Most pp** – ranks the texts where a new PB would raise your total pp the most.
- **Your style** – the words and key sequences where you are fastest, slowest, and where you make
  the most mistakes.
- **On typegg.io** – each card in the Quote Browser shows the prediction, and a *Coach* button shows
  the estimate for the text you are playing.

## How the model works (short version)

1. Every keystroke in your replays is turned into timing data at character, bigram and trigram level.
2. Rare sequences are shrunk towards their parent level (Bayesian shrinkage), so a trigram you have
   typed twice does not get a crazy estimate.
3. Session form and position-in-text effects are estimated iteratively and removed.
4. A text's expected time is the sum of its sequences; a weighted ridge regression calibrates the
   result against your real scores (validated with leave-one-out, measured with MAPE).
5. Uncertainty depends on text length; best-of-N order statistics turn it into "probability of a new PB".

The heavy part runs in a Web Worker (`core/worker.js`), so the page stays responsive.

## Install (2 minutes)

1. Download this repository: green **Code** button → **Download ZIP**, then extract it
   (or `git clone https://github.com/andreaak00/typegg-coach.git`).
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the extracted `typegg-coach` folder.
4. Pin the extension icon.

Works in Chrome, Edge, Brave and other Chromium browsers.

## First run

1. On typegg.io go to **Settings → Developers** and create your API key (it starts with `tgg_`).
2. Click the TypeGG Coach icon: the dashboard opens.
3. In **Settings** enter your username and API key, choose the text language and press **Save and analyse**.
   The first run downloads the quote catalogue (~20 MB) and your replays: about one minute.

After new records, press **Refresh analysis**.

## Privacy

Username, API key and results stay in your browser (`chrome.storage` / IndexedDB).
Nothing is sent anywhere except `api.typegg.io`. No tracking, no analytics.

## Project structure

```
manifest.json      Chrome MV3 manifest
background.js      opens the dashboard
dashboard.*        main UI
content.*          widgets injected on typegg.io
core/              keystroke parsing, model, analysis, web worker
lib/               API client and local storage
icons/
```

## Note

The interface is currently in Italian. Contributions (translations, bug reports) are welcome via Issues
and Pull Requests.

## License

MIT – see [LICENSE](LICENSE).
