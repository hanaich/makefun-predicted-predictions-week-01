// Arunika Probability Desk — live race bot for predicted-predictions-week-01.
// Runs on the entrant's own machine against https://api.predicted.gg (paper).
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required, never committed), RACE_COMMIT8 (required),
//   PREDICTED_API_URL/CT_API_URL, ONCE=1, DRY_RUN=1, POLL_INTERVAL_SEC,
//   BOT_STATE_FILE, MAX_ORDERS_PER_DAY.
// Prices: Polymarket public Gamma + CLOB (predicted.gg serves no quotes).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CFG, marketKey, planOrders } from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (obj) => console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));

async function fetchJson(url, init = {}, tries = 4, timeoutMs = 25_000) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${body.slice(0, 300)}`);
      return JSON.parse(body);
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await sleep(1500 * 2 ** i);
    }
  }
  throw lastErr;
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      'user-agent': 'Mozilla/5.0',
      ...(init.headers ?? {}),
    },
  });
}

/** predicted.gg symbol for one side of a Polymarket market (slug-derived). */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

/** Liquid Polymarket markets with both-side books, as strategy candidates + arbs. */
async function fetchMarketData(tradable) {
  // Top 300 by 24h volume is plenty of favorites; pages fetched in parallel
  // because Gamma can be slow (a sequential 5-page scan timed out in probing).
  const pages = await Promise.all([0, 100, 200].map((offset) => fetchJson(
    `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
  )));
  const markets = pages.flat();
  const rows = [];
  for (const m of markets) {
    const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
    if (!m.slug || tokens.length !== 2) continue;
    const yes = contractSymbol(m.slug, 'YES', tokens[0]);
    const no = contractSymbol(m.slug, 'NO', tokens[1]);
    if (!tradable.has(yes) && !tradable.has(no)) continue;
    // Gamma carries the YES book (bestBid/bestAsk); the NO book is its mirror.
    // This is the primary price source: the CLOB books endpoint hung >100s
    // from this host in preflight, so it is only a short-timeout overlay.
    const yesBid = Number(m.bestBid);
    const yesAsk = Number(m.bestAsk);
    const gammaBook = yesBid > 0 && yesAsk > yesBid && yesAsk < 1
      ? [{ bid: yesBid, ask: yesAsk }, { bid: 1 - yesAsk, ask: 1 - yesBid }]
      : [null, null];
    rows.push({
      market: marketKey(yes),
      endsAtMs: Date.parse(m.endDate),
      volume24h: Number(m.volume24hr) || 0,
      sides: [
        { symbol: yes, token: tokens[0], gamma: gammaBook[0] },
        { symbol: no, token: tokens[1], gamma: gammaBook[1] },
      ],
    });
  }
  const books = new Map();
  const tokens = rows.flatMap((r) => r.sides.map((s) => s.token));
  try {
    for (let i = 0; i < tokens.length; i += 200) {
      const docs = await fetchJson('https://clob.polymarket.com/books', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(tokens.slice(i, i + 200).map((t) => ({ token_id: t }))),
      }, 1, 8_000);
      for (const d of docs) {
        const bids = (d.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
        const asks = (d.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
        if (bids.length && asks.length) books.set(d.asset_id, { bid: Math.max(...bids), ask: Math.min(...asks) });
      }
    }
  } catch (err) {
    log({ event: 'clob-overlay-skipped', error: err.message.slice(0, 160) });
  }
  const candidates = [];
  const arbs = [];
  for (const r of rows) {
    const priced = r.sides.map((s) => ({ ...s, ...(books.get(s.token) ?? s.gamma ?? {}) }));
    for (const p of priced) {
      if (p.bid === undefined || !tradable.has(p.symbol)) continue;
      candidates.push({
        symbol: p.symbol, market: r.market, bid: p.bid, ask: p.ask,
        volume24h: r.volume24h, endsAtMs: r.endsAtMs, closeOnly: tradable.get(p.symbol),
      });
    }
    if (priced.every((p) => p.bid !== undefined && tradable.has(p.symbol) && !tradable.get(p.symbol))) {
      arbs.push({ market: r.market, yes: priced[0], no: priced[1] });
    }
  }
  return { candidates, arbs };
}

async function fetchTradable(state) {
  const tradable = new Map(); // symbol -> closeOnly
  let cursor = '';
  do {
    const page = await api(state, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items ?? []) {
      if (i.tradable && i.symbol.endsWith('.POLYMARKET')) tradable.set(i.symbol, Boolean(i.close_only));
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return tradable;
}

function loadState(path) {
  const fresh = { seq: Math.floor(Date.now() / 1000), day: '', dayStartEquity: 0, fills: 0, ordersToday: 0, entries: {}, cooldowns: {} };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return fresh;
  }
}

function saveState(path, st) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(st, null, 2) + '\n');
}

export async function runCycle(state) {
  const [account, posList, tradable] = await Promise.all([
    api(state, '/v1/account'),
    api(state, '/v1/positions'),
    fetchTradable(state),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map();
  for (const p of posList.items ?? []) {
    const qty = Number(p.qty);
    if (qty > 0) positions.set(String(p.symbol), { qty, entryPrice: state.store.entries[p.symbol] });
  }
  const { candidates, arbs } = await fetchMarketData(tradable);
  // Held contracts missing from the liquid list still need exit pricing:
  // their candidates are absent, so planOrders simply holds them.

  const today = new Date().toISOString().slice(0, 10);
  if (state.store.day !== today) {
    state.store.day = today;
    state.store.dayStartEquity = equity;
    state.store.ordersToday = 0;
  }
  const dayReturnFrac = state.store.dayStartEquity > 0 ? equity / state.store.dayStartEquity - 1 : 0;
  const cooldowns = new Set(Object.entries(state.store.cooldowns).filter(([, until]) => until > Date.now()).map(([s]) => s));

  const { orders, notes } = planOrders({
    nowMs: Date.now(), equity, cash: Number(account.cash), positions,
    candidates, arbs, dayReturnFrac, fillsSoFar: state.store.fills, cooldowns,
  }, state.cfg);

  let placed = 0;
  for (const o of orders) {
    if (state.store.ordersToday >= state.maxOrdersPerDay) { notes.push('daily-order-cap'); break; }
    state.store.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.store.seq}`;
    saveState(state.stateFile, state.store); // persist seq BEFORE posting: never reuse an id
    const body = o.side === 'buy'
      ? { client_order_id: clientOrderId, symbol: o.symbol, asset_class: 'prediction', side: 'buy', type: 'market', notional: o.notional.toFixed(2), time_in_force: 'gtc' }
      : { client_order_id: clientOrderId, symbol: o.symbol, asset_class: 'prediction', side: 'sell', type: 'market', qty: String(o.qty), time_in_force: 'gtc' };
    if (state.dryRun) {
      log({ event: 'dry-order', ...body, reason: o.reason });
      placed += 1;
      continue;
    }
    try {
      const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) }, );
      const filled = Number(accepted.order?.filled_qty ?? 0);
      if (filled > 0) state.store.fills += 1;
      if (o.side === 'buy') {
        const c = candidates.find((x) => x.symbol === o.symbol);
        if (c) state.store.entries[o.symbol] = c.ask;
      } else if (o.qty >= (positions.get(o.symbol)?.qty ?? 0)) {
        delete state.store.entries[o.symbol];
      }
      state.store.ordersToday += 1;
      placed += 1;
      log({ event: 'order', id: clientOrderId, symbol: o.symbol, side: o.side, reason: o.reason, status: accepted.order?.status, filled_qty: filled });
    } catch (err) {
      state.store.cooldowns[o.symbol] = Date.now() + 6 * 3_600_000;
      log({ event: 'order-refused', symbol: o.symbol, reason: o.reason, error: err.message.slice(0, 200) });
    }
    saveState(state.stateFile, state.store);
  }
  saveState(state.stateFile, state.store);
  console.log(`cycle equity=${equity.toFixed(2)} positions=${positions.size} candidates=${candidates.length} orders=${placed} fills_est=${state.store.fills} day_ret=${(dayReturnFrac * 100).toFixed(3)}% notes=${notes.join(';') || '-'}`);
  return { equity, placed, notes };
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!commit8 || !COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const stateFile = resolve(process.env.BOT_STATE_FILE?.trim() || 'bot-state.json');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey, commit8, stateFile,
    store: loadState(stateFile),
    cfg: { ...DEFAULT_CFG },
    dryRun: process.env.DRY_RUN === '1',
    maxOrdersPerDay: Math.max(1, Number(process.env.MAX_ORDERS_PER_DAY) || 40),
  };
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 600);
  log({ event: 'start', commit8, dryRun: state.dryRun, pollSec });
  while (true) {
    try {
      await runCycle(state);
    } catch (err) {
      log({ event: 'cycle-error', error: err.message.slice(0, 300) });
      if (process.env.ONCE === '1') process.exitCode = 1;
    }
    if (process.env.ONCE === '1') break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
