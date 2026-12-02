# LongTail Radar — The market that never sleeps

A live dashboard for the **CoinGecko Long Tail Hackathon** (Superteam Earn), **Track 1: Analytics, data and media**.

Tokenized stocks trade 24/7 on Solana while the NYSE sleeps. LongTail Radar answers one question every weekend and every night:

> **How far has each tokenized stock drifted from the last NYSE close — and which fresh Solana pools are heating up right now?**

## The problem

Tokenized stocks (xStocks, bStocks, and others) keep trading around the clock on Solana, while the underlying shares only trade when the NYSE is open (Monday–Friday, 09:30–16:00 ET). Overnight and over the weekend, a **gap** forms between the token price and the last NYSE close — and traders usually only discover it on Monday morning, when the gap has already become reality. No dashboard showed that gap forming live.

## Features

1. **Overnight Gap Board** — live price vs. the last NYSE close (the anchor) for the top 15 tokenized stocks by market cap, sorted by largest absolute gap. The anchor is the hourly price closest to (at or before) the last NYSE close, taken from each token's 7-day hourly chart.
2. **Solana Fresh-Pool Radar** — the newest Solana pools from GeckoTerminal, ranked by a transparent **Quality Score (0–100)**: liquidity (40) + 24h volume (30) + buy/sell balance (20) + pool age (10). Filters: minimum liquidity, hide pools without FDV.
3. **Long-Tail Breadth Gauge** — from trending pools: share of pools up in 24h, median 24h change, combined 24h volume, and a plain-language verdict on long-tail health.
4. **Detail drawer** — click any token or pool for a 7-day price chart (SVG, from live `market_chart` data), gap stats, the Solana mint address with a copy button, and links to Solscan, Jupiter Swap, and GeckoTerminal / CoinGecko.
5. **Auto-refresh every 60 seconds**, a "last updated" timestamp, friendly loading / error / rate-limit states, and partial data instead of a blank page when the API throttles.
6. **"Data by CoinGecko API" attribution** in the header, in every data panel, and in the footer.

## What makes it different

This is **not** a generic screener and **not** a side-by-side issuer comparison (the two reference recipes in the Builder Kit). It is a **time-anchored monitor**: the whole product is built around one moment in time — the last NYSE close — plus a radar for pools that did not exist yesterday. That is the differentiator.

## How Solana is used

Solana is not a label here — it is where all the data lives:

- **Every tokenized stock** on the Gap Board is an SPL token on Solana (xStocks, bStocks, and others). The CoinGecko `tokenized-stock` category is queried for its Solana-traded tokens.
- **Every pool** in the Fresh-Pool Radar is a DEX pool on the Solana network (`networks/solana` on GeckoTerminal — Raydium, Orca, Pump.fun, and others).
- **Every action link** points to Solana-native tooling: Solscan (Solana explorer) for the mint address and Jupiter (Solana DEX aggregator) to swap.
- The Solana mint address of each token is shown in the detail drawer with a copy button.

## CoinGecko endpoints used

| Endpoint | Used for |
|---|---|
| `GET https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=tokenized-stock&order=market_cap_desc&per_page=50&price_change_percentage=24h` | Tokenized-stock list, live prices, 24h change |
| `GET https://api.coingecko.com/api/v3/coins/{id}/market_chart?vs_currency=usd&days=7&interval=hourly` | 7-day chart + NYSE-close anchor price |
| `GET https://api.coingecko.com/api/v3/coins/{id}` | Solana mint address for the detail drawer (on demand only) |
| `GET https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1` | Fresh Solana pools |
| `GET https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1` | Trending pools for the breadth gauge |

All endpoints are public and need **no API key**. The demo runs fully keyless. An optional key can be added later via `env.example` — never commit a real key.

## Rate-limit discipline

The public CoinGecko API allows roughly 10–30 calls per minute, so the app is deliberately frugal:

- `market_chart` is fetched for the **top 15 coins by market cap only** (not all 50).
- Chart requests are **staggered** (3 at a time, 1.5 s between batches).
- The NYSE-close anchor only changes once a day, so anchors are **cached in memory + localStorage** and refreshed at most every 10 minutes.
- On HTTP 429 the app shows partial data, a friendly message, and **retries automatically with backoff** — it never spams the API.

## How to run locally

No build step, no backend, no dependencies.

```bash
cd longtail-radar
python3 -m http.server 8000
# open http://localhost:8000 in your browser
```

(Any static file server works — `npx serve`, `python -m SimpleHTTPServer`, etc. Opening `index.html` directly with `file://` also works in most browsers, but a local server is recommended because `fetch` to the APIs is cleaner over HTTP.)

## How to deploy to GitHub Pages

1. Push this folder's contents to a public GitHub repository (repo root, or a `docs/` folder).
2. In the repo: **Settings → Pages → Build and deployment → Deploy from a branch**, select the branch and folder.
3. The site is live at `https://<username>.github.io/<repo>/` — no build, no secrets, no server.

## Project structure

```
longtail-radar/
├── index.html    # page structure (all UI text in English)
├── styles.css    # dark dashboard theme
├── app.js        # all logic: NYSE-close math, fetching, scoring, drawer
├── README.md     # this file
├── LICENSE       # MIT
├── .gitignore    # ignores .env and node_modules
└── env.example   # placeholder for optional future API-key support
```

## Attribution

Data by CoinGecko API. On-chain pool data by GeckoTerminal. Prices are live market data, not investment advice.

## License

MIT — see [LICENSE](LICENSE).
