'use strict';
/**
 * LongTail Radar — "The market that never sleeps"
 * Static dashboard for the CoinGecko Long Tail Hackathon (Track 1: Analytics, data and media).
 *
 * Live data only — no mock data, no hardcoded prices. Every number comes from:
 *   - api.coingecko.com   (tokenized-stock markets + 7-day hourly charts)
 *   - api.geckoterminal.com (Solana new pools + trending pools)
 * No API key is needed for the public endpoints used here, and none is sent.
 *
 * Rate-limit discipline (public CoinGecko API: ~10-30 calls/min):
 *   - market_chart is fetched for the TOP 15 coins by market cap only.
 *   - Chart requests are staggered in batches of 3 with a delay between batches.
 *   - The NYSE-close anchor price only changes once a day: it is cached in
 *     memory + localStorage and refreshed at most every 10 minutes.
 *   - On HTTP 429 the app shows partial data + a friendly message and retries
 *     with backoff instead of hammering the API.
 */

// == NYSE CLOSE LOGIC (pure, testable) ==
// NYSE closes at 16:00 Eastern, Monday-Friday. That is 21:00 UTC in EST
// (Nov-Mar) and 20:00 UTC in EDT (Mar-Nov). Holidays are NOT modelled:
// on a market holiday the anchor falls back to the previous trading day's
// close, which the hourly chart still covers.
function nyOffsetMinutes(instant) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const part of dtf.formatToParts(instant)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return Math.round((asUtc - instant.getTime()) / 60000);
}

// Returns a Date (UTC) of the most recent NYSE close at or before `now`.
// Walks back day by day, skipping weekends.
function lastNYSEClose(now) {
  const ref = now instanceof Date ? now : new Date(now);
  for (let back = 0; back < 8; back++) {
    const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate() - back));
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue; // Sunday / Saturday
    const probe = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0));
    const offsetMin = nyOffsetMinutes(probe);
    const closeUtc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 16, 0, 0) - offsetMin * 60000);
    if (closeUtc <= ref) return closeUtc;
  }
  return null;
}

// Returns true when the NYSE is in session right now (Mon-Fri 09:30-16:00 ET),
// judged from the Eastern wall clock rather than from the last close, so a
// weekday afternoon before today's close still counts as open.
function isNYSEOpen(now) {
  const ref = now instanceof Date ? now : new Date(now);
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23',
    weekday: 'short', hour: '2-digit', minute: '2-digit',
  });
  const p = {};
  for (const part of dtf.formatToParts(ref)) {
    if (part.type !== 'literal') p[part.type] = part.value;
  }
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const mins = Number(p.hour) * 60 + Number(p.minute);
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}
// == end NYSE ==

const CG_BASE = 'https://api.coingecko.com/api/v3';
const GT_BASE = 'https://api.geckoterminal.com/api/v2';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const REFRESH_MS = 60 * 1000;
const ANCHOR_CACHE_MS = 10 * 60 * 1000;
const ANCHOR_STORE_KEY = 'longtail-radar-anchors-v1';
const TOP_CHARTS = 15;
const CHART_BATCH = 3;
const CHART_BATCH_DELAY_MS = 1500;
const MAX_RETRIES = 3;

const state = {
  markets: [],
  charts: new Map(),      // coin id -> [[ts, price], ...]
  anchors: new Map(),     // coin id -> { price, closeISO, fetchedAt }
  pools: [],
  trending: [],
  lastUpdated: null,
  rateLimited: false,
  retryCount: 0,
  refreshTimer: null,
  retryTimer: null,
};

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- formatting helpers ---------------- */

const fmtUSD = (n, digits) => {
  if (n == null) return '—';
  n = Number(n); // GeckoTerminal returns some numerics as strings
  if (Number.isNaN(n)) return '—';
  return n.toLocaleString('en-US', {
    style: 'currency', currency: 'USD',
    minimumFractionDigits: digits ?? (n < 1 ? 4 : 2),
    maximumFractionDigits: digits ?? (n < 1 ? 4 : 2),
  });
};

const fmtCompactUSD = (n) => {
  if (n == null) return '—';
  n = Number(n); // GeckoTerminal returns some numerics as strings
  if (Number.isNaN(n)) return '—';
  if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (Math.abs(n) >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return fmtUSD(n, 0);
};

const fmtPct = (n) => {
  if (n == null) return '—';
  n = Number(n); // GeckoTerminal returns price_change_percentage as strings ("2.45"), and String has no toFixed — this threw and killed the whole radar render
  if (Number.isNaN(n)) return '—';
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
};

const fmtSignedPct = (n) => fmtPct(n);

function timeAgo(ts, now) {
  const s = Math.max(0, Math.floor(((now || Date.now()) - ts) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}

function hoursSince(ts, now) {
  return Math.max(0, ((now || Date.now()) - ts) / 3600000);
}

function fmtDateTimeUTC(d) {
  return d.toLocaleString('en-US', {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }) + ' UTC';
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/* ---------------- fetch helpers ---------------- */

class RateLimitError extends Error {
  constructor(message) { super(message); this.name = 'RateLimitError'; }
}

async function fetchJSON(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (res.status === 429) throw new RateLimitError('CoinGecko rate limit reached (HTTP 429).');
  if (!res.ok) throw new Error('Request failed: HTTP ' + res.status + ' for ' + url);
  return res.json();
}

/* ---------------- anchor cache ---------------- */

function loadAnchorStore() {
  try {
    const raw = localStorage.getItem(ANCHOR_STORE_KEY);
    if (!raw) return { closeISO: null, coins: {} };
    return JSON.parse(raw);
  } catch (e) { return { closeISO: null, coins: {} }; }
}

function saveAnchorStore(store) {
  try { localStorage.setItem(ANCHOR_STORE_KEY, JSON.stringify(store)); } catch (e) { /* storage unavailable */ }
}

// Price closest to (at or before) the NYSE close, from an hourly [ts, price] series.
function anchorPriceFromChart(prices, closeTs) {
  let best = null;
  for (const [ts, price] of prices) {
    if (ts <= closeTs) best = price;
    else break;
  }
  if (best == null && prices.length) best = prices[0][1];
  return best;
}

/* ---------------- Gap Board ---------------- */

async function loadGapBoard(close) {
  const statusEl = $('gap-status');
  const bodyEl = $('gap-body');
  statusEl.className = 'status';
  statusEl.innerHTML = '<span class="spinner"></span>Loading tokenized stocks…';
  bodyEl.innerHTML = '';

  let markets;
  try {
    markets = await fetchJSON(
      CG_BASE + '/coins/markets?vs_currency=usd&category=tokenized-stock'
      + '&order=market_cap_desc&per_page=50&price_change_percentage=24h'
    );
  } catch (err) {
    return handlePanelError('gap', err, loadGapBoard, close);
  }

  state.markets = markets;
  const closeTs = close.getTime();
  const closeISO = close.toISOString();
  const store = loadAnchorStore();
  const storeValid = store.closeISO === closeISO
    && (Date.now() - (store.fetchedAt || 0)) < ANCHOR_CACHE_MS * 6; // same-day close: cache is stable
  const cachedAnchors = storeValid ? store.coins : {};

  const top = markets.slice(0, TOP_CHARTS);
  const needCharts = top.filter((c) => {
    const cached = state.anchors.get(c.id);
    return !(cached && cached.closeISO === closeISO)
      && !(cachedAnchors[c.id] != null);
  });

  // Restore cached anchors into memory.
  for (const c of top) {
    if (cachedAnchors[c.id] != null) {
      state.anchors.set(c.id, { price: cachedAnchors[c.id], closeISO, fetchedAt: store.fetchedAt || Date.now() });
    }
  }

  // Staggered chart fetches (3 at a time, pause between batches).
  let chartErrors = 0;
  for (let i = 0; i < needCharts.length; i += CHART_BATCH) {
    const batch = needCharts.slice(i, i + CHART_BATCH);
    const results = await Promise.allSettled(batch.map(async (coin) => {
      const chart = await fetchJSON(
        CG_BASE + '/coins/' + encodeURIComponent(coin.id)
        + '/market_chart?vs_currency=usd&days=7&interval=hourly'
      );
      return { coin, chart };
    }));
    for (const r of results) {
      if (r.status === 'fulfilled') {
        const { coin, chart } = r.value;
        const prices = chart.prices || [];
        state.charts.set(coin.id, prices);
        const anchor = anchorPriceFromChart(prices, closeTs);
        if (anchor != null) {
          state.anchors.set(coin.id, { price: anchor, closeISO, fetchedAt: Date.now() });
          cachedAnchors[coin.id] = anchor;
        }
      } else {
        chartErrors++;
        if (r.reason instanceof RateLimitError) {
          state.rateLimited = true;
          saveAnchorStore({ closeISO, coins: cachedAnchors, fetchedAt: Date.now() });
          renderGapBoard(close);
          return handleRateLimit('gap');
        }
      }
    }
    if (i + CHART_BATCH < needCharts.length) await sleep(CHART_BATCH_DELAY_MS);
  }
  saveAnchorStore({ closeISO, coins: cachedAnchors, fetchedAt: Date.now() });

  renderGapBoard(close);
  statusEl.className = 'status';
  statusEl.innerHTML = '';
  if (chartErrors > 0) {
    statusEl.className = 'status warn';
    statusEl.textContent = 'Some charts could not be loaded (' + chartErrors + ' failed). '
      + 'Those rows show the live price without a gap value and will retry on the next refresh.';
  }
}

function renderGapBoard(close) {
  const bodyEl = $('gap-body');
  const now = Date.now();
  const rows = state.markets.slice(0, TOP_CHARTS).map((coin) => {
    const anchor = state.anchors.get(coin.id);
    const gap = anchor && anchor.price
      ? ((coin.current_price - anchor.price) / anchor.price) * 100 : null;
    return { coin, anchor: anchor ? anchor.price : null, gap };
  });
  rows.sort((a, b) => Math.abs(b.gap ?? -Infinity) - Math.abs(a.gap ?? -Infinity));

  $('gap-count').textContent = rows.length + ' tokens · top 15 by market cap';
  $('anchor-label').textContent = '· anchor: ' + fmtDateTimeUTC(close);

  bodyEl.innerHTML = rows.map((r, i) => {
    const c = r.coin;
    const gapCls = r.gap == null ? 'flat' : r.gap > 0.05 ? 'up' : r.gap < -0.05 ? 'down' : 'flat';
    const chg24 = c.price_change_percentage_24h;
    const chgCls = chg24 == null ? 'pct-flat' : chg24 >= 0 ? 'pct-up' : 'pct-down';
    return '<tr data-coin-id="' + esc(c.id) + '" tabindex="0">'
      + '<td>' + (i + 1) + '</td>'
      + '<td><span class="token-cell">'
      + (c.image ? '<img src="' + esc(c.image) + '" alt="" loading="lazy" />' : '')
      + '<span><span class="token-name">' + esc(c.name) + '</span><br />'
      + '<span class="token-symbol">' + esc(c.symbol) + '</span></span></span></td>'
      + '<td class="num"><strong>' + fmtUSD(c.current_price) + '</strong></td>'
      + '<td class="num">' + (r.anchor != null ? fmtUSD(r.anchor) : '—') + '</td>'
      + '<td class="num"><span class="gap-badge ' + gapCls + '">' + (r.gap == null ? 'n/a' : fmtSignedPct(r.gap)) + '</span></td>'
      + '<td class="num"><span class="' + chgCls + '">' + fmtPct(chg24) + '</span></td>'
      + '<td class="num">' + hoursSince(close.getTime(), now).toFixed(1) + ' h</td>'
      + '</tr>';
  }).join('');

  bodyEl.querySelectorAll('tr').forEach((tr) => {
    tr.addEventListener('click', () => openStockDrawer(tr.dataset.coinId));
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openStockDrawer(tr.dataset.coinId); }
    });
  });
}

/* ---------------- Quality Score ---------------- */

// Transparent 0-100 score. See the explainer in index.html.
function qualityScore(pool) {
  const a = pool.attributes || {};
  const liq = Number(a.reserve_in_usd) || 0;
  const vol = Number((a.volume_usd || {}).h24) || 0;
  const tx = (a.transactions || {}).h24 || {};
  const buys = Number(tx.buys) || 0;
  const sells = Number(tx.sells) || 0;
  const created = a.pool_created_at ? new Date(a.pool_created_at).getTime() : null;
  const ageH = created ? (Date.now() - created) / 3600000 : null;

  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const liqPts = 40 * clamp01((Math.log10(liq + 1) - 2) / 4);
  const volPts = 30 * clamp01((Math.log10(vol + 1) - 2) / 4);
  let ratioPts = 0;
  if (buys + sells > 0) ratioPts = 20 * clamp01(((buys / (buys + sells)) - 0.3) / 0.4);
  let agePts = 0;
  if (ageH != null) {
    if (ageH < 1) agePts = 5;
    else if (ageH <= 48) agePts = 10;
    else if (ageH <= 168) agePts = 10 * (1 - (ageH - 48) / 120);
    else agePts = 0;
  }
  const total = Math.round(liqPts + volPts + ratioPts + agePts);
  return {
    total,
    parts: {
      liquidity: Math.round(liqPts), volume: Math.round(volPts),
      buys: Math.round(ratioPts), age: Math.round(agePts),
    },
    buys, sells, ageH,
  };
}

function poolMint(pool) {
  try {
    const id = pool.relationships.base_token.data.id || '';
    return id.replace(/^solana_/, '');
  } catch (e) { return ''; }
}

/* ---------------- Fresh-Pool Radar ---------------- */

async function loadRadar() {
  const statusEl = $('radar-status');
  statusEl.className = 'status';
  statusEl.innerHTML = '<span class="spinner"></span>Loading fresh Solana pools…';
  try {
    const res = await fetchJSON(GT_BASE + '/networks/solana/new_pools?page=1');
    state.pools = res.data || [];
    renderRadar();
    statusEl.className = 'status';
    statusEl.innerHTML = '';
  } catch (err) {
    handlePanelError('radar', err, loadRadar);
  }
}

function renderRadar() {
  const grid = $('pool-grid');
  const minLiq = Number($('min-liq').value) || 0;
  const hideNoFdv = $('hide-no-fdv').checked;

  let pools = state.pools.map((p) => ({ pool: p, score: qualityScore(p) }));
  pools = pools.filter(({ pool }) => {
    const a = pool.attributes || {};
    if (hideNoFdv && (a.fdv_usd == null || Number(a.fdv_usd) <= 0)) return false;
    if ((Number(a.reserve_in_usd) || 0) < minLiq) return false;
    return true;
  });
  pools.sort((x, y) => y.score.total - x.score.total);

  if (!pools.length) {
    grid.innerHTML = '<p class="status">No pools match the current filters. Try lowering the minimum liquidity.</p>';
    return;
  }

  grid.innerHTML = pools.map(({ pool, score }) => {
    const a = pool.attributes || {};
    const chg24 = (a.price_change_percentage || {}).h24;
    const chgCls = chg24 == null ? 'pct-flat' : chg24 >= 0 ? 'pct-up' : 'pct-down';
    const chipCls = score.total >= 60 ? 'high' : score.total >= 35 ? 'mid' : 'low';
    const dex = (pool.relationships && pool.relationships.dex && pool.relationships.dex.data
      && pool.relationships.dex.data.id) || 'DEX';
    return '<article class="pool-card" data-pool-addr="' + esc(a.address || '') + '" tabindex="0">'
      + '<div class="pool-top"><div><div class="pool-name">' + esc(a.name || 'Unnamed pool') + '</div>'
      + '<div class="pool-dex">' + esc(dex) + ' · ' + esc(a.address ? a.address.slice(0, 6) + '…' + a.address.slice(-4) : '') + '</div></div>'
      + '<span class="score-chip ' + chipCls + '" title="Quality Score: liquidity ' + score.parts.liquidity
      + '/40 · volume ' + score.parts.volume + '/30 · buys ' + score.parts.buys + '/20 · age ' + score.parts.age + '/10">'
      + 'Score ' + score.total + '</span></div>'
      + '<dl class="pool-stats">'
      + '<dt>Price</dt><dd>' + fmtUSD(Number(a.base_token_price_usd)) + '</dd>'
      + '<dt>24h change</dt><dd><span class="' + chgCls + '">' + fmtPct(Number(chg24)) + '</span></dd>'
      + '<dt>Liquidity</dt><dd>' + fmtCompactUSD(Number(a.reserve_in_usd)) + '</dd>'
      + '<dt>FDV</dt><dd>' + fmtCompactUSD(Number(a.fdv_usd)) + '</dd>'
      + '<dt>24h volume</dt><dd>' + fmtCompactUSD(Number((a.volume_usd || {}).h24)) + '</dd>'
      + '<dt>Buys / sells (24h)</dt><dd>' + score.buys + ' / ' + score.sells + '</dd>'
      + '</dl>'
      + '<div class="pool-age">Created ' + (a.pool_created_at ? timeAgo(new Date(a.pool_created_at).getTime()) : '—') + ' · click for details</div>'
      + '</article>';
  }).join('');

  grid.querySelectorAll('.pool-card').forEach((card) => {
    const open = () => openPoolDrawer(card.dataset.poolAddr);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
}

/* ---------------- Breadth Gauge ---------------- */

async function loadBreadth() {
  const statusEl = $('breadth-status');
  statusEl.className = 'status';
  statusEl.innerHTML = '<span class="spinner"></span>Loading trending pools…';
  try {
    const res = await fetchJSON(GT_BASE + '/networks/solana/trending_pools?page=1');
    state.trending = res.data || [];
    renderBreadth();
    statusEl.className = 'status';
    statusEl.innerHTML = '';
  } catch (err) {
    handlePanelError('breadth', err, loadBreadth);
  }
}

function renderBreadth() {
  const changes = state.trending
    .map((p) => Number((p.attributes.price_change_percentage || {}).h24))
    .filter((n) => !Number.isNaN(n));
  const volumes = state.trending
    .map((p) => Number((p.attributes.volume_usd || {}).h24) || 0);

  const up = changes.filter((c) => c > 0).length;
  const upPct = changes.length ? (up / changes.length) * 100 : null;
  const sorted = [...changes].sort((a, b) => a - b);
  const median = sorted.length
    ? (sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : null;
  const totalVol = volumes.reduce((s, v) => s + v, 0);

  const upEl = $('breadth-up-pct');
  upEl.textContent = upPct == null ? '—' : upPct.toFixed(0) + '%';
  upEl.className = 'gauge-value ' + (upPct == null ? '' : upPct >= 50 ? 'up' : 'down');
  $('breadth-bar').style.width = (upPct == null ? 0 : upPct) + '%';

  const medEl = $('breadth-median');
  medEl.textContent = fmtSignedPct(median);
  medEl.className = 'gauge-value ' + (median == null ? '' : median >= 0 ? 'up' : 'down');

  $('breadth-volume').textContent = fmtCompactUSD(totalVol);
  $('breadth-count').textContent = String(state.trending.length);

  let verdict = '';
  if (upPct != null) {
    if (upPct >= 65 && (median || 0) > 0) verdict = 'Broad strength: most trending pools are up and the typical pool is gaining.';
    else if (upPct <= 35 && (median || 0) < 0) verdict = 'Broad weakness: most trending pools are down and the typical pool is losing.';
    else verdict = 'Mixed breadth: the long tail is split — gains and losses are roughly balanced.';
  }
  $('breadth-verdict').textContent = verdict;
}

/* ---------------- Error handling / rate limits ---------------- */

function handlePanelError(panel, err, retryFn, ...args) {
  const map = {
    gap: 'gap-status', radar: 'radar-status', breadth: 'breadth-status',
  };
  const el = $(map[panel]);
  if (err instanceof RateLimitError) return handleRateLimit(panel);
  el.className = 'status error';
  el.innerHTML = esc(err.message || 'Failed to load data.')
    + ' Showing the last good data if any.'
    + ' <button type="button" class="btn btn-sm" data-retry="' + panel + '">Retry</button>';
  el.querySelector('[data-retry]').addEventListener('click', () => retryFn(...args));
  return false;
}

function handleRateLimit(panel) {
  const map = {
    gap: 'gap-status', radar: 'radar-status', breadth: 'breadth-status',
  };
  const el = $(map[panel]);
  state.rateLimited = true;
  const waitSec = Math.min(120, 30 * Math.pow(2, state.retryCount));
  el.className = 'status warn';
  el.innerHTML = 'Rate limit reached (CoinGecko public API allows ~10–30 calls/min). '
    + 'Showing partial data — no requests will be sent for ' + waitSec + 's, then it retries automatically.';
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    state.retryCount++;
    state.rateLimited = false;
    refreshAll();
  }, waitSec * 1000);
  return false;
}

/* ---------------- Detail drawer ---------------- */

function openDrawer(title, html) {
  $('drawer-title').textContent = title;
  $('drawer-body').innerHTML = html;
  $('drawer').hidden = false;
  $('drawer-backdrop').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeDrawer() {
  $('drawer').hidden = true;
  $('drawer-backdrop').hidden = true;
  document.body.style.overflow = '';
}

function mintRowHTML(mint) {
  if (!mint) return '';
  return '<h3>Token mint (Solana)</h3>'
    + '<div class="mint-row"><code>' + esc(mint) + '</code>'
    + '<button type="button" class="btn btn-sm" data-copy="' + esc(mint) + '">Copy</button></div>';
}

function linksRowHTML(links) {
  return '<h3>Links</h3><div class="link-row">'
    + links.map((l) => '<a class="btn btn-sm" href="' + esc(l.href) + '" target="_blank" rel="noopener">' + esc(l.label) + ' ↗</a>').join('')
    + '</div><p class="panel-foot">Data by CoinGecko API.</p>';
}

function chartSVG(prices, closeTs) {
  if (!prices || prices.length < 2) return '<p class="status">No chart data available for this token.</p>';
  const W = 420, H = 150, PAD = 8;
  const vals = prices.map((p) => p[1]);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = (max - min) || 1;
  const x = (i) => PAD + (i / (prices.length - 1)) * (W - PAD * 2);
  const y = (v) => PAD + (1 - (v - min) / span) * (H - PAD * 2);
  const line = prices.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(p[1]).toFixed(1)).join(' ');
  const area = line + ' L' + x(prices.length - 1).toFixed(1) + ',' + (H - PAD) + ' L' + x(0).toFixed(1) + ',' + (H - PAD) + ' Z';
  const last = prices[prices.length - 1][1];
  const first = prices[0][1];
  const up = last >= first;
  const stroke = up ? '#34d399' : '#f87171';
  let anchorMark = '';
  if (closeTs) {
    const idx = prices.findIndex((p) => p[0] > closeTs);
    const ai = idx <= 0 ? prices.length - 1 : idx - 1;
    anchorMark = '<circle cx="' + x(ai).toFixed(1) + '" cy="' + y(prices[ai][1]).toFixed(1)
      + '" r="4" fill="#fbbf24" stroke="#0b0f17" stroke-width="1.5"><title>Last NYSE close</title></circle>';
  }
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="7-day price chart">'
    + '<defs><linearGradient id="cg" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0%" stop-color="' + stroke + '" stop-opacity="0.25"/>'
    + '<stop offset="100%" stop-color="' + stroke + '" stop-opacity="0"/></linearGradient></defs>'
    + '<path d="' + area + '" fill="url(#cg)"/>'
    + '<path d="' + line + '" fill="none" stroke="' + stroke + '" stroke-width="2"/>'
    + anchorMark
    + '<circle cx="' + x(prices.length - 1).toFixed(1) + '" cy="' + y(last).toFixed(1) + '" r="3.5" fill="' + stroke + '"/>'
    + '</svg>'
    + '<div class="chart-caption"><span>7 days ago: ' + fmtUSD(first) + '</span>'
    + '<span>Now: ' + fmtUSD(last) + '</span></div>';
}

async function openStockDrawer(coinId) {
  const coin = state.markets.find((c) => c.id === coinId);
  if (!coin) return;
  const close = lastNYSEClose(new Date());
  const anchor = state.anchors.get(coinId);
  const gap = anchor && anchor.price
    ? ((coin.current_price - anchor.price) / anchor.price) * 100 : null;
  const prices = state.charts.get(coinId) || [];

  openDrawer(coin.name + ' (' + coin.symbol.toUpperCase() + ')',
    '<p class="status"><span class="spinner"></span>Loading token details…</p>');

  // Mint address (Solana) comes from the coin detail endpoint, fetched on demand.
  let mint = '';
  try {
    const detail = await fetchJSON(CG_BASE + '/coins/' + encodeURIComponent(coinId)
      + '?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false');
    mint = (detail.platforms && detail.platforms.solana) || '';
  } catch (e) { /* mint stays empty; links below degrade gracefully */ }

  const links = [
    { label: 'CoinGecko', href: 'https://www.coingecko.com/en/coins/' + encodeURIComponent(coinId) },
  ];
  if (mint) {
    links.push({ label: 'Solscan', href: 'https://solscan.io/token/' + mint });
    links.push({
      label: 'Swap on Jupiter',
      href: 'https://jup.ag/swap?inputMint=' + SOL_MINT + '&outputMint=' + mint,
    });
  }

  openDrawer(coin.name + ' (' + coin.symbol.toUpperCase() + ')',
    '<h3>7-day price (hourly)</h3>'
    + '<div class="chart-wrap">' + chartSVG(prices, close ? close.getTime() : null) + '</div>'
    + '<p class="panel-foot">Gold dot = last NYSE close (' + (close ? fmtDateTimeUTC(close) : '—') + '). Data by CoinGecko API.</p>'
    + '<h3>Gap vs. last NYSE close</h3>'
    + '<dl class="kv">'
    + '<dt>Live price</dt><dd>' + fmtUSD(coin.current_price) + '</dd>'
    + '<dt>Anchor (NYSE close)</dt><dd>' + (anchor ? fmtUSD(anchor.price) : '—') + '</dd>'
    + '<dt>Gap</dt><dd>' + (gap == null ? '—' : fmtSignedPct(gap)) + '</dd>'
    + '<dt>24h change</dt><dd>' + fmtPct(coin.price_change_percentage_24h) + '</dd>'
    + '<dt>Market cap</dt><dd>' + fmtCompactUSD(coin.market_cap) + '</dd>'
    + '<dt>24h volume</dt><dd>' + fmtCompactUSD(coin.total_volume) + '</dd>'
    + '<dt>Hours since close</dt><dd>' + (close ? hoursSince(close.getTime()).toFixed(1) + ' h' : '—') + '</dd>'
    + '</dl>'
    + mintRowHTML(mint)
    + linksRowHTML(links));
}

function openPoolDrawer(address) {
  const entry = state.pools.find((p) => (p.attributes || {}).address === address);
  if (!entry) return;
  const a = entry.attributes || {};
  const score = qualityScore(entry);
  const mint = poolMint(entry);
  const chg = a.price_change_percentage || {};
  const vol = a.volume_usd || {};
  const tx = (a.transactions || {}).h24 || {};

  const links = [
    { label: 'GeckoTerminal', href: 'https://www.geckoterminal.com/solana/pools/' + encodeURIComponent(a.address) },
  ];
  if (mint) {
    links.push({ label: 'Solscan', href: 'https://solscan.io/token/' + mint });
    links.push({
      label: 'Swap on Jupiter',
      href: 'https://jup.ag/swap?inputMint=' + SOL_MINT + '&outputMint=' + mint,
    });
  }

  openDrawer(a.name || 'Pool',
    '<h3>Quality Score — ' + score.total + ' / 100</h3>'
    + '<dl class="kv">'
    + '<dt>Liquidity (max 40)</dt><dd>' + score.parts.liquidity + '</dd>'
    + '<dt>24h volume (max 30)</dt><dd>' + score.parts.volume + '</dd>'
    + '<dt>Buy/sell balance (max 20)</dt><dd>' + score.parts.buys + '</dd>'
    + '<dt>Pool age (max 10)</dt><dd>' + score.parts.age + '</dd>'
    + '</dl>'
    + '<h3>Pool stats</h3>'
    + '<dl class="kv">'
    + '<dt>Price</dt><dd>' + fmtUSD(Number(a.base_token_price_usd)) + '</dd>'
    + '<dt>FDV</dt><dd>' + fmtCompactUSD(Number(a.fdv_usd)) + '</dd>'
    + '<dt>Liquidity (reserve)</dt><dd>' + fmtCompactUSD(Number(a.reserve_in_usd)) + '</dd>'
    + '<dt>24h volume</dt><dd>' + fmtCompactUSD(Number(vol.h24)) + '</dd>'
    + '<dt>Price change 5m / 1h / 24h</dt><dd>' + fmtPct(Number(chg.m5)) + ' / ' + fmtPct(Number(chg.h1)) + ' / ' + fmtPct(Number(chg.h24)) + '</dd>'
    + '<dt>Buys / sells (24h)</dt><dd>' + (tx.buys ?? '—') + ' / ' + (tx.sells ?? '—') + '</dd>'
    + '<dt>Created</dt><dd>' + (a.pool_created_at ? new Date(a.pool_created_at).toLocaleString('en-US') : '—') + '</dd>'
    + '</dl>'
    + mintRowHTML(mint)
    + linksRowHTML(links));
}

/* ---------------- market status ---------------- */

function renderMarketStatus(now) {
  const el = $('market-status');
  const close = lastNYSEClose(now);
  const open = isNYSEOpen(now);
  if (open) {
    el.textContent = 'NYSE OPEN — gap board tracks the live session';
    el.className = 'market-status open';
  } else if (close) {
    el.textContent = 'NYSE CLOSED — last close ' + fmtDateTimeUTC(close);
    el.className = 'market-status closed';
  } else {
    el.textContent = 'NYSE status unknown';
    el.className = 'market-status';
  }
}

/* ---------------- refresh orchestration ---------------- */

async function refreshAll() {
  const now = new Date();
  renderMarketStatus(now);
  await Promise.allSettled([
    loadGapBoard(lastNYSEClose(now)),
    loadRadar(),
    loadBreadth(),
  ]);
  state.lastUpdated = new Date();
  $('last-updated').textContent = state.lastUpdated.toLocaleTimeString('en-US', { hour12: false });
}

function scheduleRefresh() {
  clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(() => {
    if (!state.rateLimited) refreshAll();
  }, REFRESH_MS);
}

/* ---------------- init ---------------- */

document.addEventListener('DOMContentLoaded', () => {
  $('refresh-btn').addEventListener('click', () => {
    if (state.rateLimited) return;
    refreshAll();
  });
  $('min-liq').addEventListener('change', renderRadar);
  $('hide-no-fdv').addEventListener('change', renderRadar);
  $('drawer-close').addEventListener('click', closeDrawer);
  $('drawer-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDrawer();
  });
  // Copy buttons inside the drawer (delegated, drawer content is dynamic).
  $('drawer-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy]');
    if (!btn) return;
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      btn.textContent = 'Copied ✓';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    } catch (err) {
      btn.textContent = 'Copy failed';
    }
  });
  renderMarketStatus(new Date());
  refreshAll();
  scheduleRefresh();
});
