import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_CFG, kellyFrac, marketKey, mppm, planOrders, scoreCandidate, trueProb } from '../bot/strategy.mjs';
import { computeBindNonce, toLowerBase32 } from '../bot/bind.mjs';
import { contractSymbol } from '../bot/bot.mjs';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const cand = (over = {}) => ({
  symbol: 'WILL_X_HAPPEN_YES.POLYMARKET', market: 'WILL_X_HAPPEN',
  bid: 0.9, ask: 0.91, volume24h: 50000, endsAtMs: Date.parse('2027-01-01T00:00:00Z'),
  closeOnly: false, ...over,
});
const baseInput = (over = {}) => ({
  nowMs: NOW, equity: 100000, cash: 100000, positions: new Map(),
  candidates: [cand()], arbs: [], dayReturnFrac: 0, fillsSoFar: 20,
  cooldowns: new Set(), ...over,
});

test('mppm: flat is par, steady gains beat volatile gains, ruin floors', () => {
  assert.equal(mppm([0, 0, 0]), 0);
  assert.ok(mppm([0.001, 0.001, 0.001]) > 0);
  assert.ok(mppm([0.001, 0.001, 0.001]) > mppm([0.03, -0.028, 0.001]));
  assert.equal(mppm([-1]), -100);
});

test('trueProb/kelly: small shrinking edge, capped', () => {
  assert.ok(trueProb(0.9) > 0.9 && trueProb(0.9) < 0.92);
  assert.ok(kellyFrac(0.9) > 0 && kellyFrac(0.9) <= DEFAULT_CFG.maxPosFrac);
  assert.equal(kellyFrac(0.999), 0);
});

test('scoreCandidate guardrails', () => {
  assert.ok(scoreCandidate(cand(), NOW) > 0);
  assert.equal(scoreCandidate(cand({ ask: 0.99, bid: 0.98 }), NOW), null); // too certain, no edge
  assert.equal(scoreCandidate(cand({ ask: 0.5, bid: 0.49 }), NOW), null); // lottery zone
  assert.equal(scoreCandidate(cand({ ask: 0.91, bid: 0.85 }), NOW), null); // wide spread
  assert.equal(scoreCandidate(cand({ volume24h: 100 }), NOW), null); // thin
  assert.equal(scoreCandidate(cand({ closeOnly: true }), NOW), null);
  assert.equal(scoreCandidate(cand({ endsAtMs: NOW + 3600e3 }), NOW), null); // ending <2h
  assert.equal(scoreCandidate(cand({ ask: 0.9, bid: 0.89, endsAtMs: NOW + 6 * 3600e3 }), NOW), null); // late + not certain
});

test('harvest buy respects per-position cap and tags reason', () => {
  const { orders } = planOrders(baseInput());
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.ok(orders[0].notional <= 100000 * DEFAULT_CFG.maxPosFrac);
  assert.ok(orders[0].notional >= DEFAULT_CFG.minNotional);
});

test('keeper floors clips until fills target met', () => {
  const weak = cand({ ask: 0.97, bid: 0.96 });
  const { orders } = planOrders(baseInput({ candidates: [weak], fillsSoFar: 3 }));
  assert.equal(orders.length, 1);
  assert.ok(orders[0].notional >= DEFAULT_CFG.keeperNotional);
  assert.equal(orders[0].reason, 'harvest-keeper');
});

test('one side per market; held market skipped', () => {
  const yes = cand();
  const no = cand({ symbol: 'WILL_X_HAPPEN_NO.POLYMARKET', bid: 0.9, ask: 0.91 });
  const { orders } = planOrders(baseInput({ candidates: [yes, no] }));
  assert.equal(orders.length, 1);
  const held = planOrders(baseInput({ positions: new Map([['WILL_X_HAPPEN_NO.POLYMARKET', { qty: 100, entryPrice: 0.9 }]]) }));
  assert.equal(held.orders.length, 0);
});

test('arb buys both legs when asks sum below 0.995', () => {
  const arb = {
    market: 'WILL_Y_HAPPEN',
    yes: { symbol: 'WILL_Y_HAPPEN_YES.POLYMARKET', bid: 0.59, ask: 0.6 },
    no: { symbol: 'WILL_Y_HAPPEN_NO.POLYMARKET', bid: 0.38, ask: 0.39 },
  };
  const { orders } = planOrders(baseInput({ candidates: [], arbs: [arb] }));
  assert.equal(orders.length, 2);
  assert.deepEqual(orders.map((o) => o.reason), ['arb-yes', 'arb-no']);
  // Equal contract counts: notional/ask roughly equal on both legs.
  assert.ok(Math.abs(orders[0].notional / 0.6 - orders[1].notional / 0.39) < 5);
  const noArb = planOrders(baseInput({ candidates: [], arbs: [{ ...arb, no: { ...arb.no, ask: 0.41, bid: 0.4 } }] }));
  assert.equal(noArb.orders.length, 0);
});

test('exits: take-profit and thesis-break sell full qty, block new buys', () => {
  const pos = new Map([['WILL_X_HAPPEN_YES.POLYMARKET', { qty: 500, entryPrice: 0.91 }]]);
  const tp = planOrders(baseInput({ positions: pos, candidates: [cand({ bid: 0.991, ask: 0.995 })] }));
  assert.deepEqual(tp.orders.map((o) => [o.side, o.qty, o.reason]), [['sell', 500, 'take-profit']]);
  const stop = planOrders(baseInput({ positions: pos, candidates: [cand({ bid: 0.7, ask: 0.71 })] }));
  assert.equal(stop.orders[0].reason, 'thesis-break');
  const hold = planOrders(baseInput({ positions: pos, candidates: [cand({ bid: 0.92, ask: 0.93 })] }));
  assert.equal(hold.orders.length, 0);
});

test('day brake and deadline guard stop new buys', () => {
  assert.equal(planOrders(baseInput({ dayReturnFrac: -0.025 })).orders.length, 0);
  assert.equal(planOrders(baseInput({ nowMs: Date.parse('2027-01-02T22:00:00Z') })).orders.length, 0);
});

test('gross cap and cooldown respected', () => {
  const positions = new Map();
  for (let i = 0; i < 16; i++) positions.set(`M${i}_YES.POLYMARKET`, { qty: 3200, entryPrice: 0.9 }); // ~46% gross
  const cands = [...positions.keys()].map((s) => cand({ symbol: s, market: marketKey(s) }));
  cands.push(cand({ symbol: 'NEW_YES.POLYMARKET', market: 'NEW' }));
  assert.equal(planOrders(baseInput({ positions, candidates: cands })).orders.length, 0);
  assert.equal(planOrders(baseInput({ cooldowns: new Set(['WILL_X_HAPPEN_YES.POLYMARKET']) })).orders.length, 0);
});

test('theme cap: at most 2 correlated Cuba contracts', () => {
  const cands = ['CUBA_A_NO.POLYMARKET', 'CUBA_B_NO.POLYMARKET', 'CUBA_C_NO.POLYMARKET', 'OTHER_D_YES.POLYMARKET']
    .map((s) => cand({ symbol: s, market: marketKey(s) }));
  const { orders } = planOrders(baseInput({ candidates: cands }));
  assert.equal(orders.filter((o) => o.symbol.includes('CUBA')).length, 2);
  assert.equal(orders.length, 3);
});

test('bind nonce format and determinism; base32 alphabet', () => {
  const n = computeBindNonce('predicted-predictions-week-01', 'acct-1', 'agt_x');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, computeBindNonce('predicted-predictions-week-01', 'acct-1', 'agt_x'));
  assert.notEqual(n, computeBindNonce('predicted-predictions-week-01', 'acct-1', 'agt_y'));
  assert.equal(toLowerBase32(Buffer.from([0xff, 0xff])), '777q');
});

test('contractSymbol derivation matches venue shape and caps length', () => {
  assert.equal(contractSymbol('will-x-happen', 'YES', '123'), 'WILL_X_HAPPEN_YES.POLYMARKET');
  const long = contractSymbol('a'.repeat(120), 'NO', '456');
  assert.ok(long.length <= 64 && long.endsWith('_NO.POLYMARKET'));
});
