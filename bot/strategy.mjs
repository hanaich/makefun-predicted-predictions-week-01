// Arunika Probability Desk — pure strategy core (no I/O, fully unit-tested).
//
// Scoring is annualized MPPM(gamma=10) over UTC daily splits: variance is
// punished roughly (gamma/2)*sigma^2, so this desk harvests many small,
// diversified, near-certain edges instead of a few lottery tickets:
//   1. YES+NO arbitrage when both asks sum below $1 (locked settlement).
//   2. Favorite harvest: liquid contracts at 0.86-0.97 with tight spreads,
//      sized by a conservative fractional-Kelly rule under hard caps.
//   3. Disciplined exits: bank >=0.99, cut thesis breaks, otherwise hold
//      (the deadline mark counts; selling early only pays the spread).

export const RACE_END_MS = Date.parse('2027-01-02T23:47:00Z');

export const DEFAULT_CFG = {
  maxPosFrac: 0.03, // per contract, of equity
  maxGrossFrac: 0.45, // all open contracts together
  maxArbFrac: 0.2, // both legs of all arbitrages together
  maxPositions: 18,
  maxNewPerCycle: 4,
  minNotional: 250,
  keeperNotional: 500,
  harvestMinAsk: 0.86,
  harvestMaxAsk: 0.97,
  maxSpread: 0.03,
  minVolume24h: 5000,
  arbMaxSum: 0.995,
  takeProfitBid: 0.99,
  stopDrop: 0.12,
  stopFloorBid: 0.72,
  dayBrakeFrac: -0.02, // halt new buys
  dayTrimFrac: -0.035, // trim gross hard
  kellyFraction: 0.25,
  fillsTarget: 12,
};

/** Annualized MPPM for daily returns (rf = 0), gamma = 10 by default. */
export function mppm(dailyReturns, gamma = 10) {
  if (!dailyReturns.length) return 0;
  if (dailyReturns.some((r) => 1 + r <= 0)) return -100;
  const mean = dailyReturns.reduce((a, r) => a + (1 + r) ** (1 - gamma), 0) / dailyReturns.length;
  const value = Math.max(-100, (365 / (1 - gamma)) * Math.log(mean));
  return value === 0 ? 0 : value; // normalize -0 at cash par
}

/**
 * Conservative true-probability estimate for a favorite. The favorite-longshot
 * bias leaves high-probability contracts slightly underpriced; a power curve
 * p^0.92 nudges 0.90 -> ~0.908 and 0.97 -> ~0.972, i.e. a small edge that
 * shrinks as price approaches certainty. Never trust it beyond the caps.
 */
export function trueProb(ask) {
  return Math.min(0.995, ask ** 0.92);
}

/** Fractional-Kelly bankroll fraction for buying at `ask`, capped. */
export function kellyFrac(ask, cfg = DEFAULT_CFG) {
  const p = trueProb(ask);
  const edge = p - ask;
  if (edge <= 0 || ask >= 1) return 0;
  const full = edge / (1 - ask);
  return Math.min(cfg.maxPosFrac, cfg.kellyFraction * full);
}

/**
 * Score one harvest candidate; returns null when a guardrail rejects it.
 * Candidate: {symbol, market, bid, ask, volume24h, endsAtMs, closeOnly}
 */
export function scoreCandidate(c, nowMs, cfg = DEFAULT_CFG) {
  if (!c || c.closeOnly) return null;
  if (!(c.ask >= cfg.harvestMinAsk && c.ask <= cfg.harvestMaxAsk)) return null;
  if (!(c.bid > 0) || c.ask - c.bid > cfg.maxSpread) return null;
  if (!(c.volume24h >= cfg.minVolume24h)) return null;
  const hoursToEnd = (c.endsAtMs - nowMs) / 3_600_000;
  if (!(hoursToEnd >= 2)) return null; // dispute/close-only risk near the bell
  if (hoursToEnd < 12 && c.ask < 0.93) return null; // late entries must be near-certain
  const edge = trueProb(c.ask) - c.ask;
  if (edge <= 0) return null;
  // Prefer: bigger edge, tighter spread, deeper volume, resolution inside the
  // race (settles to $1 in-window) over far-future marks.
  // Entry spread is already paid in the ask; this only prices exit liquidity risk.
  const spreadPenalty = (c.ask - c.bid) * 0.3;
  const volumeBonus = Math.min(0.004, Math.log10(Math.max(10, c.volume24h)) * 0.0006);
  const timingBonus = c.endsAtMs <= RACE_END_MS ? 0.003 : c.endsAtMs <= RACE_END_MS + 7 * 86_400_000 ? 0.001 : -0.002;
  return edge - spreadPenalty + volumeBonus + timingBonus;
}

/** Group key so one underlying event cannot dominate the book. */
export function marketKey(symbol) {
  return String(symbol).replace(/_(YES|NO)\.[A-Z]+$/, '');
}

// Correlated clusters dominate the favorite board (several Cuba / Iran /
// Bitcoin contracts resolve on the same news). Cap positions per theme so one
// headline cannot sink a whole daily split.
const THEMES = ['CUBA', 'IRAN', 'ISRAEL', 'BITCOIN', 'BTC', 'ETHEREUM', 'NBA', 'NFL', 'UKRAINE', 'RUSSIA', 'TAIWAN', 'CHINA', 'TRUMP', 'FED', 'GOOGLE', 'OPENAI'];
export function themeOf(symbol) {
  const s = String(symbol);
  return THEMES.find((t) => s.includes(t)) ?? marketKey(s).split('_').slice(0, 2).join('_');
}
export const MAX_PER_THEME = 2;

/**
 * Plan one cycle. Pure: same inputs -> same orders.
 * input: {nowMs, equity, cash, positions: Map<symbol,{qty,entryPrice}>,
 *         candidates: [...], arbs: [{market, yes, no}], dayReturnFrac,
 *         fillsSoFar, cooldowns: Set<symbol>}
 * returns {orders: [{symbol, side, notional?, qty?, reason}], notes: []}
 */
export function planOrders(input, cfg = DEFAULT_CFG) {
  const { nowMs, equity, positions, candidates, arbs, dayReturnFrac, fillsSoFar, cooldowns } = input;
  const orders = [];
  const notes = [];
  if (!(equity > 0)) return { orders, notes: ['no-equity'] };
  const priceOf = new Map(candidates.map((c) => [c.symbol, c]));
  let gross = 0;
  for (const [symbol, pos] of positions) {
    const c = priceOf.get(symbol);
    gross += pos.qty * (c ? (c.bid + c.ask) / 2 : pos.entryPrice ?? 0);
  }
  const grossFrac = gross / equity;
  const heldMarkets = new Set([...positions.keys()].map(marketKey));

  // --- Exits first: bank near-certain winners, cut broken theses. ---
  for (const [symbol, pos] of positions) {
    const c = priceOf.get(symbol);
    if (!c || !(pos.qty > 0)) continue;
    const entry = pos.entryPrice ?? c.ask;
    if (c.bid >= cfg.takeProfitBid) {
      orders.push({ symbol, side: 'sell', qty: pos.qty, reason: 'take-profit' });
      notes.push(`exit ${symbol} take-profit bid=${c.bid}`);
    } else if (c.bid <= entry - cfg.stopDrop || c.bid < cfg.stopFloorBid) {
      orders.push({ symbol, side: 'sell', qty: pos.qty, reason: 'thesis-break' });
      notes.push(`exit ${symbol} thesis-break bid=${c.bid} entry=${entry}`);
    } else if (dayReturnFrac <= cfg.dayTrimFrac && grossFrac > 0.15) {
      orders.push({ symbol, side: 'sell', qty: pos.qty / 2, reason: 'day-trim' });
      notes.push(`exit ${symbol} day-trim`);
    }
  }
  if (orders.length) return { orders, notes }; // let exits settle before adding risk

  // --- No-trade guardrails for new buys. ---
  if (nowMs >= RACE_END_MS - 3 * 3_600_000) return { orders, notes: ['deadline-guard'] };
  if (dayReturnFrac <= cfg.dayBrakeFrac) return { orders, notes: ['day-brake'] };
  if (positions.size >= cfg.maxPositions) return { orders, notes: ['position-cap'] };
  if (grossFrac >= cfg.maxGrossFrac) return { orders, notes: ['gross-cap'] };

  let budget = equity * cfg.maxGrossFrac - gross;
  let added = 0;
  const tryBuy = (symbol, notional, reason) => {
    const capped = Math.min(notional, budget, equity * 0.25); // venue: one order <= 25% equity
    if (capped < cfg.minNotional || added >= cfg.maxNewPerCycle) return false;
    orders.push({ symbol, side: 'buy', notional: Math.floor(capped), reason });
    budget -= capped;
    added += 1;
    return true;
  };

  // --- 1) Arbitrage: both sides below $1 locks settlement value. ---
  let arbBudget = equity * cfg.maxArbFrac;
  for (const arb of [...arbs].sort((a, b) => a.yes.ask + a.no.ask - (b.yes.ask + b.no.ask))) {
    const sum = arb.yes.ask + arb.no.ask;
    if (sum > cfg.arbMaxSum) continue;
    if (heldMarkets.has(arb.market) || cooldowns.has(arb.yes.symbol) || cooldowns.has(arb.no.symbol)) continue;
    if (arb.yes.ask - arb.yes.bid > cfg.maxSpread || arb.no.ask - arb.no.bid > cfg.maxSpread) continue;
    const pairNotional = Math.min(arbBudget, equity * cfg.maxPosFrac * 2);
    if (pairNotional < cfg.minNotional * 2) break;
    // Equal contract counts on both legs: split notional by ask share.
    const yesNotional = (pairNotional * arb.yes.ask) / sum;
    const noNotional = (pairNotional * arb.no.ask) / sum;
    if (tryBuy(arb.yes.symbol, yesNotional, 'arb-yes') && tryBuy(arb.no.symbol, noNotional, 'arb-no')) {
      arbBudget -= pairNotional;
      heldMarkets.add(arb.market);
      notes.push(`arb ${arb.market} sum=${sum.toFixed(3)}`);
    }
  }

  // --- 2) Favorite harvest, best score first, one side per market. ---
  const scored = candidates
    .map((c) => ({ c, score: scoreCandidate(c, nowMs, cfg) }))
    .filter((x) => x.score !== null && x.score > 0)
    .sort((a, b) => b.score - a.score);
  const keeper = fillsSoFar < cfg.fillsTarget;
  const themeCount = new Map();
  for (const symbol of positions.keys()) themeCount.set(themeOf(symbol), (themeCount.get(themeOf(symbol)) ?? 0) + 1);
  for (const { c, score } of scored) {
    if (added >= cfg.maxNewPerCycle || budget < cfg.minNotional) break;
    if (heldMarkets.has(marketKey(c.symbol)) || cooldowns.has(c.symbol)) continue;
    if ((themeCount.get(themeOf(c.symbol)) ?? 0) >= MAX_PER_THEME) continue;
    if (positions.size + added >= cfg.maxPositions) break;
    let notional = equity * kellyFrac(c.ask, cfg);
    if (keeper) notional = Math.max(notional, cfg.keeperNotional); // reach >=10 fills early, small clips
    if (tryBuy(c.symbol, notional, keeper ? 'harvest-keeper' : 'harvest')) {
      heldMarkets.add(marketKey(c.symbol));
      themeCount.set(themeOf(c.symbol), (themeCount.get(themeOf(c.symbol)) ?? 0) + 1);
      notes.push(`harvest ${c.symbol} ask=${c.ask} score=${score.toFixed(4)}`);
    }
  }
  return { orders, notes };
}
