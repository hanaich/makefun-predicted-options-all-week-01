// Live runner for Senja Options Desk (predicted-options-all-week-01).
//
// One cycle: read account/positions from predicted.gg, reconcile tracked
// credit verticals against real positions, apply exit rules, then open new
// verticals in empty slots (SPY/QQQ OCC during the NYSE session, Deribit
// BTC/ETH 24/7) sized by the risk budgets in strategy.mjs. Opening buys the
// protective wing first and closing buys back the short first, so a refused
// leg can never leave the book naked. Every race order is a single-leg
// option tagged mf1.<commit8>.<n>; the only non-option order this account
// ever sends is the never-filling bind order (bot/bind.mjs).
//
// Quotes: Deribit legs use Deribit's public ticker (real bid/ask/greeks).
// predicted.gg serves no market data and free US option chains are not
// reliably reachable, so US legs are priced theoretically (Black-Scholes on
// Yahoo spot + VIX-implied vol) over the strikes/expiries the venue lists;
// the venue itself enforces the real spread rules at fill time, and we only
// pick liquid SPY/QQQ strikes near the money where spreads are tightest.
// Position marks from the venue drive exits.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required), PREDICTED_API_URL, BOT_STATE_FILE,
// DRY_RUN=1 (read-only plan, no orders), ONCE=1, POLL_INTERVAL_SEC.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  RACE, bsDelta, bsPrice, exitDecision, formatQty, ivScale, minutesIntoSession,
  parseOptionSymbol, quoteGate, riskScale, selectVertical, sizeVertical,
  trendAllows, usSessionOpen,
} from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const CLOSES_AT = Date.parse(RACE.closesAt);
const FLATTEN_FROM = CLOSES_AT - 75 * 60e3;      // 2027-01-04T20:15Z
const NO_NEW_US_FROM = Date.parse('2027-01-04T18:00:00Z');
const NO_NEW_FROM = CLOSES_AT - 6 * 3600e3;
const US_EXPIRIES = ['2027-01-08', '2027-01-15'];
const DERIBIT_EXPIRY = '8JAN27';
const SLOTS = [
  { id: 'SPY-put', venue: 'us', underlying: 'SPY', type: 'put' },
  { id: 'SPY-call', venue: 'us', underlying: 'SPY', type: 'call' },
  { id: 'QQQ-put', venue: 'us', underlying: 'QQQ', type: 'put' },
  { id: 'QQQ-call', venue: 'us', underlying: 'QQQ', type: 'call' },
  { id: 'BTC-put', venue: 'deribit', underlying: 'BTC', type: 'put' },
  { id: 'BTC-call', venue: 'deribit', underlying: 'BTC', type: 'call' },
  { id: 'ETH-put', venue: 'deribit', underlying: 'ETH', type: 'put' },
  { id: 'ETH-call', venue: 'deribit', underlying: 'ETH', type: 'call' },
];

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(30_000),
        headers: { accept: 'application/json', connection: 'close', ...(init.headers ?? {}) },
      });
      const body = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${body.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return JSON.parse(body);
    } catch (err) {
      lastErr = err;
      if (err.status && err.status >= 400 && err.status < 500 && err.status !== 429) throw err;
      if (attempt < tries) await new Promise((r) => setTimeout(r, (err.status === 429 ? 2000 : 800) * attempt));
    }
  }
  throw lastErr;
}

class Venue {
  constructor(baseUrl, apiKey) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }
  call(path, init = {}) {
    return fetchJson(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  }
  account() { return this.call('/v1/account'); }
  positions() { return this.call('/v1/positions'); }
  instruments(underlying, cursor) {
    const q = new URLSearchParams({ underlying, asset_class: 'option', limit: '500' });
    if (cursor) q.set('cursor', cursor);
    return this.call(`/v1/instruments?${q}`);
  }
  placeOrder(order) {
    return this.call('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  }
  recentOrders(limit = 20) {
    return this.call(`/v1/orders?limit=${limit}`);
  }
}

// State lives outside the repo: order counter, open spreads, equity anchors,
// instrument cache, refused-symbol blacklist, fill estimate.
function loadState(path) {
  const fresh = {
    seq: Math.floor(Date.now() / 1000), spreads: [], peakEquity: 0,
    dayKey: '', dayStartEquity: 0, chainCache: {}, blacklist: {},
    fills: 0, cycles: 0,
  };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// Market data
// ---------------------------------------------------------------------------

/** Yahoo chart: spot, 5-day return. Works keyless; failure degrades to null. */
async function yahooSpot(symbol) {
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d`;
  const doc = await fetchJson(url, { headers: { 'user-agent': 'Mozilla/5.0' } }, 2);
  const result = doc?.chart?.result?.[0];
  const spot = Number(result?.meta?.regularMarketPrice);
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((c) => Number.isFinite(c));
  if (!(spot > 0) || closes.length < 6) return null;
  const fiveDay = closes[closes.length - 1] / closes[closes.length - 6] - 1;
  return { spot, fiveDay };
}

async function deribitTicker(symbol) {
  const url = `https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(symbol)}`;
  const doc = await fetchJson(url, {}, 2);
  const r = doc?.result;
  if (!r) return null;
  return {
    bid: Number(r.best_bid_price), ask: Number(r.best_ask_price),
    mark: Number(r.mark_price), index: Number(r.index_price),
    delta: Number(r.greeks?.delta), markIv: Number(r.mark_iv),
  };
}

let deribitNamesCache = null;
async function deribitInstruments(coin) {
  if (!deribitNamesCache) {
    const url = 'https://www.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=option&expired=false';
    const doc = await fetchJson(url, {}, 2);
    deribitNamesCache = (doc?.result ?? []).map((i) => i.instrument_name);
  }
  return deribitNamesCache.filter((name) => name.startsWith(`${coin}_USDC-${DERIBIT_EXPIRY}-`));
}

/** Venue-listed US strikes for our expiries, cached in state for 20h. */
async function usChainSymbols(venue, state, underlying, now) {
  const cached = state.chainCache[underlying];
  if (cached && now - cached.at < 20 * 3600e3 && cached.symbols.length) return cached.symbols;
  const symbols = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const doc = await venue.instruments(underlying, cursor);
    for (const item of doc.items ?? []) {
      if (US_EXPIRIES.includes(item.expiration) && item.status === 'active') symbols.push(item.symbol);
    }
    cursor = doc.next_cursor;
    if (!doc.has_more || !cursor) break;
  }
  if (symbols.length) state.chainCache[underlying] = { at: now, symbols };
  return symbols;
}

/**
 * Theoretical US chain for one expiry: BS mid from spot+VIX vol, synthetic
 * tight bid/ask for selection only (venue enforces the real spread). Strikes
 * far from spot are dropped so selection stays in liquid territory.
 */
function theoreticalChain(symbols, expiryISO, spot, sigma, now) {
  const years = Math.max((Date.parse(`${expiryISO}T21:00:00Z`) - now) / (365.25 * 86400e3), 1 / 365);
  const chain = [];
  for (const symbol of symbols) {
    const parsed = parseOptionSymbol(symbol);
    if (!parsed || parsed.venue !== 'us') continue;
    const expISO = parsed.expiry.toISOString().slice(0, 10);
    if (expISO !== expiryISO) continue;
    if (Math.abs(parsed.strike / spot - 1) > 0.16) continue;
    const mid = bsPrice(spot, parsed.strike, years, sigma, parsed.type);
    if (!(mid >= 0.35)) continue; // premium floor: spreads stay a small % of mid
    const half = Math.max(0.02, mid * 0.015);
    chain.push({
      symbol, strike: parsed.strike, type: parsed.type,
      bid: mid - half, ask: mid + half,
      delta: bsDelta(spot, parsed.strike, years, sigma, parsed.type),
      theoretical: true,
    });
  }
  return chain;
}

/** Real Deribit chain for one coin/type from public tickers near the money. */
async function deribitChain(coin, type) {
  const names = (await deribitInstruments(coin)).filter((n) => n.endsWith(type === 'call' ? '-C' : '-P'));
  const parsed = names.map((symbol) => ({ symbol, ...parseOptionSymbol(symbol) })).filter((p) => p.strike > 0);
  if (!parsed.length) return { chain: [], index: 0, markIv: NaN };
  const probe = await deribitTicker(parsed[Math.floor(parsed.length / 2)].symbol);
  const index = probe?.index ?? 0;
  if (!(index > 0)) return { chain: [], index: 0, markIv: NaN };
  const near = parsed
    .filter((p) => Math.abs(p.strike / index - 1) <= 0.35)
    .sort((a, b) => Math.abs(a.strike - index) - Math.abs(b.strike - index))
    .slice(0, 26);
  const chain = [];
  let markIv = NaN;
  // Parallel ticker fetches in small batches; one bad ticker never blocks.
  for (let i = 0; i < near.length; i += 4) {
    if (i > 0) await new Promise((r) => setTimeout(r, 300)); // Deribit public rate limit
    const batch = near.slice(i, i + 4);
    const tickers = await Promise.all(batch.map((leg) => deribitTicker(leg.symbol).catch(() => null)));
    batch.forEach((leg, j) => {
      const t = tickers[j];
      if (!t || !quoteGate(t.bid, t.ask).ok || !Number.isFinite(t.delta)) return;
      if (Math.abs(t.delta) > 0.45) return;
      chain.push({ symbol: leg.symbol, strike: leg.strike, type, bid: t.bid, ask: t.ask, delta: t.delta, mark: t.mark });
      if (Number.isFinite(t.markIv)) markIv = t.markIv;
    });
  }
  return { chain, index, markIv };
}

// ---------------------------------------------------------------------------
// Order execution: tagged, options-only, seq persisted before every POST so a
// crash/restart can never reuse a client_order_id.
// ---------------------------------------------------------------------------

function makeExecutor(ctx) {
  return async function execute(side, symbol, qtyText) {
    const parsed = parseOptionSymbol(symbol);
    if (!parsed) throw new Error(`refusing non-option symbol ${symbol}`);
    ctx.state.seq += 1;
    const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
    saveState(ctx.statePath, ctx.state);
    if (ctx.dryRun) {
      console.log(`DRY ${side} ${qtyText} ${symbol} id=${clientOrderId}`);
      return { dry: true, filled: true, status: 'dry' };
    }
    const accepted = await ctx.venue.placeOrder({
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'option',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'day',
    });
    // The POST response reports filled_qty 0 even though the market order
    // fills ~1s later (verified 2026-12-29: 100/100 recent orders filled).
    // Trusting the immediate response made openSpread abort after the wing
    // leg, so every cycle bought a wing, flattened it as an orphan next
    // cycle, and bled fees. Poll the orders list for this client_order_id
    // until it fills or reaches a terminal non-fill status.
    const terminal = new Set(['rejected', 'cancelled', 'canceled', 'expired']);
    let order = accepted.order ?? {};
    for (let i = 0; i < 10 && !(Number(order.filled_qty ?? 0) > 0)
      && order.status !== 'filled' && !terminal.has(order.status); i += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const doc = await ctx.venue.recentOrders(20);
        const found = (doc.items ?? []).find((o) => o.client_order_id === clientOrderId);
        if (found) order = found;
      } catch { /* keep polling; a failed read is not a failed fill */ }
    }
    const filledQty = Number(order.filled_qty ?? 0);
    const filled = filledQty > 0 || order.status === 'filled';
    if (filled) ctx.state.fills += 1;
    console.log(`${side} ${qtyText} ${symbol} id=${clientOrderId} status=${order.status} filled=${filledQty}`);
    saveState(ctx.statePath, ctx.state);
    return { dry: false, filled, status: order.status, filledQty };
  };
}

async function openSpread(ctx, slot, vertical, qty) {
  const parsed = parseOptionSymbol(vertical.short.symbol);
  const qtyText = formatQty(qty, parsed.qtyStep, parsed.qtyDecimals);
  if (Number(qtyText) < parsed.minQty) return false;
  // Wing first: if the short leg is then refused we hold a cheap long option
  // (defined risk), which the next cycle's reconcile will flatten.
  const wing = await ctx.execute('buy', vertical.wing.symbol, qtyText);
  if (!wing.filled) return false;
  const short = await ctx.execute('sell', vertical.short.symbol, qtyText);
  if (!short.filled) return false;
  if (ctx.dryRun) return true; // plan only: never persist phantom spreads
  ctx.state.spreads.push({
    slot: slot.id, venue: slot.venue, underlying: slot.underlying, type: slot.type,
    shortSymbol: vertical.short.symbol, wingSymbol: vertical.wing.symbol,
    shortStrike: vertical.short.strike, qty: Number(qtyText),
    credit: vertical.credit, width: vertical.width,
    maxLossPerUnit: vertical.maxLossPerUnit, multiplier: parsed.multiplier,
    openedAt: new Date(ctx.now).toISOString(),
  });
  saveState(ctx.statePath, ctx.state);
  return true;
}

async function closeSpread(ctx, spread, reason) {
  const parsed = parseOptionSymbol(spread.shortSymbol);
  const qtyText = formatQty(spread.qty, parsed.qtyStep, parsed.qtyDecimals);
  console.log(`close ${spread.slot} ${spread.shortSymbol}/${spread.wingSymbol} x${qtyText}: ${reason}`);
  const short = await ctx.execute('buy', spread.shortSymbol, qtyText); // cover short first
  if (!short.filled) return false;
  const wing = await ctx.execute('sell', spread.wingSymbol, qtyText);
  if (!wing.filled) return false;
  ctx.state.spreads = ctx.state.spreads.filter((s) => s !== spread);
  saveState(ctx.statePath, ctx.state);
  return true;
}

/** Flatten any option position not explained by a tracked spread. */
async function reconcileOrphans(ctx, positions) {
  const tracked = new Map();
  for (const s of ctx.state.spreads) {
    tracked.set(s.shortSymbol, (tracked.get(s.shortSymbol) ?? 0) - s.qty);
    tracked.set(s.wingSymbol, (tracked.get(s.wingSymbol) ?? 0) + s.qty);
  }
  for (const [symbol, pos] of positions) {
    if (!parseOptionSymbol(symbol)) continue; // bind order is not a position
    const expected = tracked.get(symbol) ?? 0;
    const excess = pos.qty - expected;
    if (Math.abs(excess) < 1e-9) continue;
    const parsed = parseOptionSymbol(symbol);
    if (parsed.venue === 'us' && !usSessionOpen(new Date(ctx.now))) continue;
    const qtyText = formatQty(Math.abs(excess), parsed.qtyStep, parsed.qtyDecimals);
    if (Number(qtyText) < parsed.minQty) continue;
    console.log(`orphan ${symbol} qty=${pos.qty} expected=${expected}: flattening excess ${excess}`);
    try {
      await ctx.execute(excess > 0 ? 'sell' : 'buy', symbol, qtyText);
    } catch (err) {
      console.error(`orphan flatten refused ${symbol}: ${err.message}`);
    }
  }
  // Drop tracked spreads whose legs are both gone (closed/expired elsewhere).
  ctx.state.spreads = ctx.state.spreads.filter(
    (s) => positions.has(s.shortSymbol) || positions.has(s.wingSymbol) || ctx.dryRun,
  );
}

// ---------------------------------------------------------------------------
// One cycle
// ---------------------------------------------------------------------------

async function cycle(ctx) {
  const now = Date.now();
  ctx.now = now;
  const date = new Date(now);
  const [account, posDoc] = await Promise.all([ctx.venue.account(), ctx.venue.positions()]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty), mark: p.mark_price != null ? Number(p.mark_price) : null,
  }]));

  const dayKey = date.toISOString().slice(0, 10);
  if (ctx.state.dayKey !== dayKey) {
    ctx.state.dayKey = dayKey;
    ctx.state.dayStartEquity = equity;
  }
  ctx.state.peakEquity = Math.max(ctx.state.peakEquity || equity, equity);
  ctx.state.cycles += 1;

  const flatten = now >= FLATTEN_FROM;
  const scale = riskScale({
    equity, peakEquity: ctx.state.peakEquity,
    dayStartEquity: ctx.state.dayStartEquity, now, closesAt: CLOSES_AT,
  });
  console.log(
    `cycle equity=${equity.toFixed(2)} spreads=${ctx.state.spreads.length} ` +
    `fills=${ctx.state.fills} riskScale=${scale} usOpen=${usSessionOpen(date)} flatten=${flatten} dry=${ctx.dryRun}`,
  );

  await reconcileOrphans(ctx, positions);

  // Exits first: marks from the venue, spot/delta refreshed where cheap.
  for (const spread of [...ctx.state.spreads]) {
    const shortPos = positions.get(spread.shortSymbol);
    const wingPos = positions.get(spread.wingSymbol);
    let value = null;
    let shortDelta = NaN;
    let spot = 0;
    if (spread.venue === 'deribit') {
      const [st, wt] = await Promise.all([
        deribitTicker(spread.shortSymbol).catch(() => null),
        deribitTicker(spread.wingSymbol).catch(() => null),
      ]);
      if (st && wt) {
        value = ((st.bid + st.ask) / 2) - ((wt.bid + wt.ask) / 2);
        shortDelta = st.delta;
        spot = st.index;
      }
    } else if (shortPos?.mark != null && wingPos?.mark != null) {
      value = shortPos.mark - wingPos.mark;
    }
    const decision = exitDecision({
      value: value ?? -1, credit: spread.credit, maxLossPerUnit: spread.maxLossPerUnit,
      shortDelta, spot, shortStrike: spread.shortStrike, type: spread.type,
      flatten: flatten || scale === 0,
    });
    if (decision.close && (spread.venue === 'deribit' || usSessionOpen(date))) {
      try {
        await closeSpread(ctx, spread, decision.reason);
      } catch (err) {
        console.error(`close refused ${spread.slot}: ${err.message}`);
      }
    }
  }

  // Entries: empty slots only, inside the risk budget, never into flatten.
  // Correlated tails: put spreads (SPY+QQQ+BTC+ETH) all bleed in the same
  // risk-off day, so same-direction risk counts double against the budget.
  const riskFracFor = (type) => ctx.state.spreads.reduce(
    (acc, s) => acc + ((s.maxLossPerUnit * s.multiplier * s.qty) / equity) * (s.type === type ? 2 : 1), 0,
  );
  const canEnter = !flatten && scale > 0 && now < NO_NEW_FROM;
  if (canEnter) {
    const vix = await yahooSpot('^VIX').catch(() => null);
    const usIvScale = ivScale(vix?.spot);
    for (const slot of SLOTS) {
      if (ctx.state.spreads.some((s) => s.slot === slot.id)) continue;
      try {
        if (slot.venue === 'us') {
          if (!usSessionOpen(date) || now >= NO_NEW_US_FROM) continue;
          const mins = minutesIntoSession(date);
          if (mins < 10 || mins > 360) continue; // skip open auction + last half hour
          const spotInfo = await yahooSpot(slot.underlying);
          if (!spotInfo || !trendAllows(slot.type, spotInfo.fiveDay)) continue;
          const sigma = Math.min(0.6, Math.max(0.08, (vix?.spot ?? 16) / 100)) *
            (slot.underlying === 'QQQ' ? 1.18 : 1);
          const symbols = await usChainSymbols(ctx.venue, ctx.state, slot.underlying, now);
          let vertical = null;
          for (const expiry of US_EXPIRIES) {
            vertical = selectVertical(
              theoreticalChain(symbols, expiry, spotInfo.spot, sigma, now), slot.type,
            );
            if (vertical) break;
          }
          if (!vertical) { console.log(`${slot.id}: no vertical passes gates`); continue; }
          const qty = sizeVertical({
            equity, vertical, multiplier: 100, qtyStep: 1,
            openRiskFrac: riskFracFor(slot.type), riskScale: scale * usIvScale,
          });
          console.log(
            `${slot.id}: ${vertical.short.symbol}/${vertical.wing.symbol} credit=${vertical.credit.toFixed(2)} ` +
            `width=${vertical.width} qty=${qty} spot=${spotInfo.spot}`,
          );
          if (qty >= 1) await openSpread(ctx, slot, vertical, qty);
        } else {
          const { chain, index, markIv } = await deribitChain(slot.underlying, slot.type);
          const vertical = selectVertical(chain, slot.type);
          if (!vertical) { console.log(`${slot.id}: no vertical passes gates (index=${index} chain=${chain.length})`); continue; }
          const parsed = parseOptionSymbol(vertical.short.symbol);
          const qty = sizeVertical({
            equity, vertical, multiplier: 1, qtyStep: parsed.qtyStep,
            openRiskFrac: riskFracFor(slot.type), riskScale: scale * ivScale(markIv, 'deribit'),
          });
          console.log(
            `${slot.id}: ${vertical.short.symbol}/${vertical.wing.symbol} credit=${vertical.credit.toFixed(2)} ` +
            `width=${vertical.width} qty=${qty} index=${index} iv=${markIv}`,
          );
          if (qty >= parsed.minQty) await openSpread(ctx, slot, vertical, qty);
        }
      } catch (err) {
        console.error(`${slot.id} entry error: ${err.message}`);
      }
    }
  }

  if (ctx.state.fills < RACE.minWindowFills && now > Date.parse('2027-01-04T14:00:00Z')) {
    console.log(`WARNING fills=${ctx.state.fills} below gate ${RACE.minWindowFills} on final day`);
  }
  saveState(ctx.statePath, ctx.state);
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const ctx = {
    venue: new Venue(process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg', requiredEnv('CT_API_KEY')),
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    statePath: resolve(process.env.BOT_STATE_FILE?.trim() || 'bot-state.json'),
    now: Date.now(),
  };
  ctx.state = loadState(ctx.statePath);
  ctx.execute = makeExecutor(ctx);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '900'));
  console.log(`Senja Options Desk bot commit8=${commit8} dry=${ctx.dryRun} state=${ctx.statePath}`);
  for (;;) {
    try {
      await cycle(ctx);
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
