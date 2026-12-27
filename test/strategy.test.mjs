// Deterministic unit tests for the pure strategy math. No network, no keys.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bsDelta, bsPrice, bsThetaPerDay, exitDecision, formatQty, ivScale, mppm,
  normCdf, occSymbol, parseOptionSymbol, quoteGate, riskScale, selectVertical,
  sizeVertical, trendAllows, usSessionOpen,
} from '../bot/strategy.mjs';
import { computeBindNonce, toLowerBase32 } from '../bot/bind.mjs';

test('normCdf anchors', () => {
  assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normCdf(1.96) - 0.975) < 5e-4);
  assert.ok(Math.abs(normCdf(-1.96) - 0.025) < 5e-4);
});

test('Black-Scholes put-call parity and delta bounds', () => {
  const S = 740, K = 700, T = 12 / 365, sigma = 0.16, r = 0.04;
  const call = bsPrice(S, K, T, sigma, 'call', r);
  const put = bsPrice(S, K, T, sigma, 'put', r);
  assert.ok(Math.abs((call - put) - (S - K * Math.exp(-r * T))) < 1e-6);
  const dc = bsDelta(S, S, T, sigma, 'call', r);
  const dp = bsDelta(S, S, T, sigma, 'put', r);
  assert.ok(dc > 0.5 && dc < 0.6 && dp < -0.4 && dp > -0.5);
  assert.ok(Math.abs(dc - dp - 1) < 1e-9);
  assert.ok(bsThetaPerDay(S, S, T, sigma, 'call', r) < 0);
  // A 0.20-delta SPY put 12 days out sits ~2.5% below spot at 16% vol.
  const deltaAt = (k) => Math.abs(bsDelta(S, k, T, sigma, 'put', r));
  assert.ok(deltaAt(720) < 0.20 && deltaAt(730) > 0.20);
});

test('OCC symbol round-trip and Deribit parsing', () => {
  assert.equal(occSymbol('SPY', '2027-01-08', 'put', 690), 'SPY270108P00690000');
  assert.equal(occSymbol('AAPL', '2027-01-15', 'call', 200), 'AAPL270115C00200000');
  const occ = parseOptionSymbol('SPY270108P00690000');
  assert.deepEqual(
    { venue: occ.venue, underlying: occ.underlying, type: occ.type, strike: occ.strike, multiplier: occ.multiplier },
    { venue: 'us', underlying: 'SPY', type: 'put', strike: 690, multiplier: 100 },
  );
  const btc = parseOptionSymbol('BTC_USDC-8JAN27-45000-P');
  assert.equal(btc.venue, 'deribit');
  assert.equal(btc.qtyStep, 0.01);
  assert.equal(btc.expiry.toISOString(), '2027-01-08T08:00:00.000Z');
  assert.equal(parseOptionSymbol('ETH_USDC-8JAN27-1600-C').qtyStep, 0.1);
  assert.equal(parseOptionSymbol('BTC-USD'), null);
  assert.equal(parseOptionSymbol('SPY'), null);
});

test('spread gate follows venue fill rules', () => {
  assert.equal(quoteGate(1.00, 1.04).ok, true);          // 3.9% of mid
  assert.equal(quoteGate(0.05, 0.15).ok, false);         // venue allows, we refuse the penalty zone
  assert.equal(quoteGate(1.00, 1.08).ok, false);         // >5% penalty zone
  assert.equal(quoteGate(1.00, 1.20).ok, false);         // >10% refused
  assert.equal(quoteGate(0, 1).ok, false);
  assert.equal(quoteGate(2, 1).ok, false);
});

function fakeChain() {
  // SPY-like put chain, spot 740: executable quotes around BS-ish mids.
  const rows = [
    [690, 0.05, 0.007], [695, 0.10, 0.013], [705, 0.37, 0.042], [710, 0.66, 0.069],
    [720, 1.80, 0.158], [725, 2.78, 0.222], [735, 5.88, 0.385],
  ];
  return rows.map(([strike, mid, delta]) => ({
    symbol: occSymbol('SPY', '2027-01-08', 'put', strike),
    strike, type: 'put', bid: mid - 0.03, ask: mid + 0.03, delta: -delta,
  }));
}

test('vertical selection uses executable credit and delta targets', () => {
  const v = selectVertical(fakeChain(), 'put');
  assert.ok(v, 'expected a vertical');
  assert.ok(Math.abs(v.short.delta) <= 0.28);
  assert.ok(v.wing.strike < v.short.strike);
  assert.ok(Math.abs(v.credit - (v.short.bid - v.wing.ask)) < 1e-9);
  assert.ok(v.creditFrac >= 0.10 && v.creditFrac <= 0.50);
  assert.ok(Math.abs(v.maxLossPerUnit - (v.width - v.credit)) < 1e-9);
});

test('vertical selection rejects wide spreads and thin credit', () => {
  const wide = fakeChain().map((c) => ({ ...c, bid: c.bid * 0.8, ask: c.ask * 1.25 }));
  assert.equal(selectVertical(wide, 'put'), null);
  const thin = fakeChain().map((c) => ({ ...c, bid: 0.10, ask: 0.12 }));
  assert.equal(selectVertical(thin, 'put'), null);
});

test('sizing respects per-spread, total and order caps', () => {
  const v = selectVertical(fakeChain(), 'put');
  const qty = sizeVertical({ equity: 100_000, vertical: v, multiplier: 100, qtyStep: 1 });
  assert.ok(qty >= 1);
  assert.ok(qty * v.maxLossPerUnit * 100 <= 100_000 * 0.011 + 1e-6);
  assert.ok(qty * v.width * 100 <= 100_000 * 0.20 + 1e-6);
  // Book already at the total risk cap: no new size.
  assert.equal(sizeVertical({ equity: 100_000, vertical: v, multiplier: 100, qtyStep: 1, openRiskFrac: 0.055 }), 0);
  // Halved risk scale never increases size; zero scale means flat.
  const half = sizeVertical({ equity: 100_000, vertical: v, multiplier: 100, qtyStep: 1, riskScale: 0.5 });
  assert.ok(half <= qty);
  assert.equal(sizeVertical({ equity: 100_000, vertical: v, multiplier: 100, qtyStep: 1, riskScale: 0 }), 0);
  // Deribit coin steps.
  const btcQty = sizeVertical({
    equity: 100_000, multiplier: 1, qtyStep: 0.01,
    vertical: { width: 2500, credit: 600, maxLossPerUnit: 1900, wing: { ask: 300 } },
  });
  assert.ok(Math.abs(btcQty * 100 - Math.round(btcQty * 100)) < 1e-9);
  assert.ok(btcQty * 1900 <= 1100 + 1e-6);
  assert.equal(formatQty(0.456, 0.01, 2), '0.45');
  assert.equal(formatQty(3.9, 1, 0), '3');
});

test('exit rules: profit, stop, delta, strike, flatten', () => {
  const base = { credit: 1.6, maxLossPerUnit: 8.4, shortDelta: -0.18, spot: 740, shortStrike: 700, type: 'put' };
  assert.equal(exitDecision({ ...base, value: 1.2 }).close, false);
  assert.equal(exitDecision({ ...base, value: 0.8 }).reason, 'profit target');
  assert.equal(exitDecision({ ...base, value: 1.6 + 8.4 * 0.45 }).reason, 'stop loss');
  assert.equal(exitDecision({ ...base, value: 2.0, shortDelta: -0.45 }).reason, 'short delta stop');
  assert.equal(exitDecision({ ...base, value: 2.0, spot: 702 }).reason, 'spot at short strike');
  assert.equal(exitDecision({ ...base, value: 1.2, flatten: true }).reason, 'flatten window');
  assert.equal(exitDecision({ ...base, value: -1 }).close, false);
});

test('risk brakes scale down and flatten on drawdown', () => {
  const closesAt = Date.parse('2027-01-04T21:30:00Z');
  const now = Date.parse('2026-12-29T15:00:00Z');
  const calm = { peakEquity: 100_000, dayStartEquity: 100_000, now, closesAt };
  assert.equal(riskScale({ ...calm, equity: 100_000 }), 1);
  // Drawdown brakes isolated from the day-loss brake via dayStartEquity.
  assert.equal(riskScale({ ...calm, equity: 98_800, dayStartEquity: 98_800 }), 0.65);
  assert.equal(riskScale({ ...calm, equity: 97_900, dayStartEquity: 97_900 }), 0.35);
  assert.equal(riskScale({ ...calm, equity: 96_400, dayStartEquity: 96_400 }), 0);
  assert.equal(riskScale({ ...calm, equity: 98_700 }), 0); // -1.3% day loss flattens
  assert.equal(riskScale({ ...calm, equity: 100_000, now: closesAt - 3 * 3600e3 }), 0.4);
});

test('trend and IV filters', () => {
  assert.equal(trendAllows('call', 0.05), false);
  assert.equal(trendAllows('put', 0.05), true);
  assert.equal(trendAllows('put', -0.05), false);
  assert.equal(trendAllows('call', -0.05), true);
  assert.equal(ivScale(15), 1);
  assert.equal(ivScale(28), 0.7);
  assert.equal(ivScale(38), 0.4);
  assert.equal(ivScale(60), 0);
  assert.equal(ivScale(63, 'deribit'), 1);   // normal crypto IV
  assert.equal(ivScale(80, 'deribit'), 0.7);
  assert.equal(ivScale(120, 'deribit'), 0);
});

test('NYSE session calendar across the race week', () => {
  assert.equal(usSessionOpen(new Date('2026-12-28T15:00:00Z')), true);  // Mon 10:00 ET
  assert.equal(usSessionOpen(new Date('2026-12-28T14:00:00Z')), false); // Mon 09:00 ET
  assert.equal(usSessionOpen(new Date('2026-12-31T20:59:00Z')), true);  // Thu 15:59 ET
  assert.equal(usSessionOpen(new Date('2027-01-01T15:00:00Z')), false); // New Year holiday
  assert.equal(usSessionOpen(new Date('2027-01-02T15:00:00Z')), false); // Saturday
  assert.equal(usSessionOpen(new Date('2027-01-04T20:30:00Z')), true);  // final session
  assert.equal(usSessionOpen(new Date('2027-01-04T21:30:00Z')), false); // deadline, after close
});

test('MPPM gamma=10 punishes variance at equal mean', () => {
  assert.equal(mppm([0, 0, 0, 0, 0]), 0);
  const steady = mppm([0.002, 0.002, 0.002, 0.002, 0.002]);
  const wild = mppm([0.012, -0.008, 0.012, -0.008, 0.002]); // same mean
  assert.ok(steady > 0.45 && steady < 0.55);
  assert.ok(wild < steady);
  assert.equal(mppm([-1, 0.01]), -100);
  // One -1.5% day among four +0.2% days is already below par at gamma=10.
  assert.ok(mppm([0.002, 0.002, 0.002, 0.002, -0.015]) < 0);
});

test('bind nonce format and determinism', () => {
  const nonce = computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_x');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_x'));
  assert.notEqual(nonce, computeBindNonce('predicted-options-all-week-01', 'acct-1', 'agt_y'));
  assert.equal(toLowerBase32(Buffer.from([0xff, 0xff])), '777q');
});
