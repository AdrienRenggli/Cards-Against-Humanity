# Cards Against Humanity — Multiplayer Web App

> **Disclaimer & Content Warning**
>
> - **No Affiliation:** This is an independent, non-commercial fan project. I am in no way affiliated with, endorsed by, or sponsored by **Cards Against Humanity LLC**. Visit their official website at [cardsagainsthumanity.com](https://www.cardsagainsthumanity.com/).
> - **Mature Content & Language:** Like the original game, the cards in this project cover sensitive, offensive, and taboo topics and include explicit, harsh language. It is intended strictly for adult players who are comfortable with dark humor.
> - **Support the Real Company:** Cards Against Humanity is genuinely a great company—if you enjoy the game, please support them by buying an official copy from [cardsagainsthumanity.com](https://www.cardsagainsthumanity.com/). They also make a free print-and-play PDF of the game available for anyone to download, and their official website links to free online versions as well.

---

A minimalist, real-time multiplayer implementation of Cards Against Humanity designed to be played on each player's own device. Built with a zero-dependency static frontend and synchronized over WebSockets using **Cloudflare Workers** and **Durable Objects**.

Play it [here](https://adrien.renggli.dev/Cards-Against-Humanity/).

## Features

- **Official-Inspired Minimalist UI:** Stark monochrome palette (`#000` / `#FFF`), bold grotesque typography, physical card proportions, and responsive mobile-first layout.
- **Multiple Concurrent Game Pools:** Create or join isolated rooms using a **6-digit numeric code** or a shareable invite link (`?room=123456`).
- **Real-Time Sync:** Powered by Cloudflare Durable Objects with the **WebSocket Hibernation API** for low latency and minimal compute usage.
- **Full Game Loop:**
  - Private 10-card hands per player (only your hand is sent to your device).
  - Support for both **Pick 1** and ordered **Pick 2** Black Cards.
  - Anonymous, shuffled submissions during Card Czar judging.
  - Configurable winning score (`5`, `7`, `10`, or `15` points).
  - Host & Czar controls (remove players, reveal submissions early, rematch).
  - Automatic reconnection and per-tab session persistence (`sessionStorage`).

## Architecture

- **Frontend (`docs/`):** Three files for the static SPA (vanilla HTML/CSS/JS, no build step or bundler required).
- **Backend (`src/index.js`):** Cloudflare Worker that routes `/ws/<6-digit-code>` connections to an isolated `GameRoom` Durable Object instance backed by SQLite storage.
- **Deck (`src/deck.js`):** Modular Black and White card arrays with automatic discard reshuffling.

## Project Structure

```text
Cards-Against-Humanity/
├── wrangler.jsonc      # Cloudflare Worker, Static Assets, and Durable Object config
├── src/
│   ├── index.js        # Worker router + GameRoom Durable Object
│   └── deck.js         # Black prompt cards and White answer cards
└── public/
    └── index.html      # Static web client
```

## Prerequisites

- [Node.js](https://nodejs.org/) (Current, Active, or Maintenance LTS)
- A free [Cloudflare](https://dash.cloudflare.com/) account (SQLite-backed Durable Objects and Static Assets are included on the Workers Free plan)

## Local Development

1. **Install Wrangler:**
   ```bash
   npm init -y
   npm install -D wrangler
   ```

2. **Start the local dev server:**
   ```bash
   npx wrangler dev
   ```

3. **Test multiplayer locally:**
   Open `http://localhost:8787` in two or more browser tabs. Each tab generates its own `sessionStorage` player ID, allowing you to create a 6-digit pool in one tab and join it from the others immediately.

## Deployment

### Option A: All-in-One on Cloudflare Workers (Recommended)

Deploy both the static frontend (`./public`) and the WebSocket backend together:

```bash
npx wrangler login
npx wrangler deploy
```

Wrangler will provision the `GameRoom` Durable Object migration and output your live URL:
`https://cah-party.<your-subdomain>.workers.dev`

To inspect live server logs after deployment:
```bash
npx wrangler tail
```

### Option B: Frontend on GitHub Pages + Backend on Cloudflare

1. Deploy the Worker backend first with `npx wrangler deploy` and copy its `https://...workers.dev` URL.
2. In `public/index.html`, set `WORKER_ORIGIN` near the top of the `<script>` tag (no trailing slash):
   ```js
   const WORKER_ORIGIN = "https://cards-against-humanity.<your-subdomain>.workers.dev";
   ```
3. Push `index.html` to your GitHub repository (either at the root of `main` or inside `/docs`).
4. Go to **Repository Settings → Pages**, set **Source** to **Deploy from a branch**, select `main` and `/` (or `/docs`), and save.
5. *(Optional)* Add the `"assets"` block from `wrangler.jsonc` and re-run `npx wrangler deploy` so Cloudflare serves the WebSocket API, and the page. 

## Customizing the Deck

Edit `src/deck.js` to add, remove, or translate cards:

```js
export const BLACK_CARDS = [
  { text: "What's my secret power?", pick: 1 },
  { text: "Step 1: _. Step 2: _. Step 3: Profit.", pick: 2 }
];

export const WHITE_CARDS = [
  "A disappointing birthday party.",
  "Vigorous jazz hands."
];
```

Use `_` in black cards to render inline blanks and set `pick` to match the number of blanks. Redeploy with `npx wrangler deploy` for changes to take effect.

## Disclaimer

This is an unofficial, non-commercial fan project and is not affiliated with, endorsed by, or sponsored by Cards Against Humanity LLC.

## License

- **Source Code (`index.html`, `styles.css`, `app.js`, `src/index.js`, `wrangler.jsonc`):** Licensed under the [MIT License](./LICENSE).
- **Card Content (`src/deck.js`):** Adapted from [Cards Against Humanity](https://www.cardsagainsthumanity.com/) and licensed under the [Creative Commons Attribution-NonCommercial-ShareAlike 2.0 Generic License (CC BY-NC-SA 2.0)](https://creativecommons.org/licenses/by-nc-sa/2.0/). Commercial use is strictly prohibited.
