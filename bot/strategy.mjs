// Pure strategy math for Senja Options Desk (predicted-options-all-week-01).
//
// Race objective: annualized MPPM(gamma=10) over five NYSE trading-day splits
// (252 periods/year), paid places only above the cash-par floor (MPPM > 0),
// liquidation/ruin floored at -100. With gamma=10 the measure is roughly
// 252 * (mean daily return - 5 * daily variance), so variance and left tails
// cost far more than raw return earns. The strategy therefore harvests theta
// with DEFINED-RISK credit verticals only (never naked, never long lottery
// premium): sell a ~0.18-delta option, buy a ~0.07-delta wing in the same
// expiry, keep the worst case a small, pre-committed fraction of equity, take
// profit at half the credit, and stop out long before max loss. Every number
// below is chosen so a single bad day cannot dominate the five splits.
//
// This module is pure (no I/O): bot.mjs feeds it quotes and positions, tests
// pin the math. Venues: US listed OCC options (multiplier 100, whole
// contracts, NYSE regular session) and Deribit USDC BTC/ETH options
// (multiplier 1 coin, 0.01 BTC / 0.1 ETH steps, 24/7, European cash-settled).

export const RACE = Object.freeze({
  slug: 'predicted-options-all-week-01',
  opensAt: '2026-12-27T18:38:00Z',
  closesAt: '2027-01-04T21:30:00Z',
  genesisAfter: '2026-12-27T10:00:00Z',
  gamma: 10,
  periodsPerYear: 252,
  minWindowFills: 10,
  minTaggedShare: 0.8,
});

// ---------------------------------------------------------------------------
// Black-Scholes (European approximation; US legs are American but we never
// hold into expiry and pick expiries after the deadline, so early-exercise
// value is negligible for strike selection).
// ---------------------------------------------------------------------------

/** Standard normal CDF via the Abramowitz-Stegun erf approximation. */
export function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const pdf = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  const upper = 1 - pdf * poly;
  return x >= 0 ? upper : 1 - upper;
}

function d1d2(spot, strike, years, sigma, rate = 0.04) {
  const vol = sigma * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (rate + 0.5 * sigma * sigma) * years) / vol;
  return [d1, d1 - vol];
}

/** Black-Scholes price per share/coin. type: 'call' | 'put'. */
export function bsPrice(spot, strike, years, sigma, type, rate = 0.04) {
  if (!(spot > 0 && strike > 0 && years > 0 && sigma > 0)) return 0;
  const [d1, d2] = d1d2(spot, strike, years, sigma, rate);
  const disc = Math.exp(-rate * years);
  if (type === 'call') return spot * normCdf(d1) - strike * disc * normCdf(d2);
  return strike * disc * normCdf(-d2) - spot * normCdf(-d1);
}

/** Black-Scholes delta (call in [0,1], put in [-1,0]). */
export function bsDelta(spot, strike, years, sigma, type, rate = 0.04) {
  if (!(spot > 0 && strike > 0 && years > 0 && sigma > 0)) return 0;
  const [d1] = d1d2(spot, strike, years, sigma, rate);
  return type === 'call' ? normCdf(d1) : normCdf(d1) - 1;
}

/** Theta per calendar day (negative for long options), per share/coin. */
export function bsThetaPerDay(spot, strike, years, sigma, type, rate = 0.04) {
  if (!(spot > 0 && strike > 0 && years > 0 && sigma > 0)) return 0;
  const [d1, d2] = d1d2(spot, strike, years, sigma, rate);
  const pdf = Math.exp(-0.5 * d1 * d1) / Math.sqrt(2 * Math.PI);
  const decay = -(spot * pdf * sigma) / (2 * Math.sqrt(years));
  const carry = type === 'call'
    ? -rate * strike * Math.exp(-rate * years) * normCdf(d2)
    : rate * strike * Math.exp(-rate * years) * normCdf(-d2);
  return (decay + carry) / 365;
}

// ---------------------------------------------------------------------------
// Symbols
// ---------------------------------------------------------------------------

const OCC_RE = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
const DERIBIT_RE = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-([0-9]+(?:d[0-9]+)?)-([CP])$/;
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

/** OCC symbol, e.g. occSymbol('SPY','2027-01-08','put',690) -> 'SPY270108P00690000'. */
export function occSymbol(underlying, expiryISO, type, strike) {
  const [y, m, d] = expiryISO.split('-').map(Number);
  const yy = String(y % 100).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  const cp = type === 'call' ? 'C' : 'P';
  const k = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${yy}${mm}${dd}${cp}${k}`;
}

export function parseOptionSymbol(symbol) {
  const occ = OCC_RE.exec(symbol);
  if (occ) {
    const [, underlying, yy, mm, dd, cp, k] = occ;
    return {
      venue: 'us', underlying, type: cp === 'C' ? 'call' : 'put',
      strike: Number(k) / 1000, multiplier: 100,
      expiry: new Date(Date.UTC(2000 + Number(yy), Number(mm) - 1, Number(dd), 21, 0)),
      qtyStep: 1, qtyDecimals: 0, minQty: 1,
    };
  }
  const der = DERIBIT_RE.exec(symbol);
  if (der) {
    const [, coin, dd, mon, yy, k, cp] = der;
    return {
      venue: 'deribit', underlying: coin, type: cp === 'C' ? 'call' : 'put',
      strike: Number(k.replace('d', '.')), multiplier: 1,
      expiry: new Date(Date.UTC(2000 + Number(yy), MONTHS[mon], Number(dd), 8, 0)),
      qtyStep: coin === 'BTC' ? 0.01 : 0.1,
      qtyDecimals: coin === 'BTC' ? 2 : 1,
      minQty: coin === 'BTC' ? 0.01 : 0.1,
    };
  }
  return null;
}

export function isOptionSymbol(symbol) {
  return parseOptionSymbol(symbol) !== null;
}

// ---------------------------------------------------------------------------
// Quote gates (venue fill rules): an option never fills at mid; a quoted
// spread over 10% of mid is refused (<= $0.10 always allowed); a spread over
// 5% of mid pays an extra 10% of the spread. We only trade inside 5% so the
// penalty never applies, and prefer <= 3.5%.
// ---------------------------------------------------------------------------

export function quoteGate(bid, ask) {
  if (!(bid > 0 && ask > bid)) return { ok: false, reason: 'no two-sided quote', mid: 0, spreadPct: Infinity };
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  const spreadPct = spread / mid;
  if (spread > 0.10 && spreadPct > 0.10) return { ok: false, reason: 'spread over 10% of mid', mid, spreadPct };
  // The >5% penalty has no small-spread exemption in the rules, so we stay
  // out of that zone unless the absolute spread is trivial (<= $0.02).
  if (spread > 0.02 && spreadPct > 0.05) return { ok: false, reason: 'spread over 5% penalty zone', mid, spreadPct };
  return { ok: true, reason: 'tight', mid, spreadPct };
}

// ---------------------------------------------------------------------------
// Vertical selection. Chain entries: {symbol, strike, type, bid, ask, delta}
// for ONE expiry/underlying. A put credit vertical sells the higher strike,
// buys the lower; a call credit vertical sells the lower, buys the higher.
// Credit is measured at executable prices (short bid - long ask), never mid,
// so the plan already pays both spreads.
// ---------------------------------------------------------------------------

export const DEFAULTS = Object.freeze({
  shortDelta: 0.20,     // sell leg target |delta|
  wingDelta: 0.08,      // protective wing target |delta|
  maxShortDelta: 0.28,  // never sell closer than this
  minCreditFrac: 0.10,  // credit >= 10% of width at executable prices
  maxCreditFrac: 0.50,  // richer than this means the market prices real danger
  perSpreadRiskFrac: 0.011,  // max loss per spread <= 1.1% of equity
  totalRiskFrac: 0.055,      // summed max loss <= 5.5% of equity
  maxOrderFrac: 0.20,        // one order <= 20% equity (venue cap is 25%)
  profitTakeFrac: 0.5,      // close when spread value <= 50% of credit
  stopLossFrac: 0.45,        // close when loss reaches 45% of max loss
  deltaStop: 0.42,           // close when short |delta| reaches this
  strikeBufferPct: 0.004,    // close when spot within 0.4% of short strike
});

export function selectVertical(chain, type, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const legs = chain
    .filter((c) => c.type === type && quoteGate(c.bid, c.ask).ok && Number.isFinite(c.delta))
    .sort((a, b) => a.strike - b.strike);
  let best = null;
  for (const short of legs) {
    const sd = Math.abs(short.delta);
    if (sd > o.maxShortDelta || sd < 0.08) continue;
    for (const wing of legs) {
      const wd = Math.abs(wing.delta);
      if (wd >= sd || wd < 0.02) continue;
      if (type === 'put' && !(wing.strike < short.strike)) continue;
      if (type === 'call' && !(wing.strike > short.strike)) continue;
      const width = Math.abs(short.strike - wing.strike);
      if (!(width > 0)) continue;
      const credit = short.bid - wing.ask;
      if (!(credit > 0)) continue;
      const creditFrac = credit / width;
      if (creditFrac < o.minCreditFrac || creditFrac > o.maxCreditFrac) continue;
      // Score: closeness to delta targets, richer credit, tighter spreads.
      const spreadCost = (short.ask - short.bid) + (wing.ask - wing.bid);
      const score =
        -Math.abs(sd - o.shortDelta) * 4 -
        Math.abs(wd - o.wingDelta) * 2 +
        creditFrac * 1.5 -
        (spreadCost / width) * 2;
      const candidate = {
        type, short, wing, width, credit, creditFrac,
        maxLossPerUnit: width - credit, score,
      };
      if (!best || candidate.score > best.score) best = candidate;
    }
  }
  return best;
}

/**
 * Contracts/coins for one spread: bounded by per-spread risk budget, the
 * remaining total risk budget, and the single-order equity cap (wing premium
 * is the cash an opening order can require; the short leg is covered by the
 * wing, but we also cap width notional so margin can never surprise us).
 */
export function sizeVertical({ equity, vertical, multiplier, qtyStep, openRiskFrac = 0, riskScale = 1, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  if (!(equity > 0) || !vertical || !(riskScale > 0)) return 0;
  const maxLossPerContract = vertical.maxLossPerUnit * multiplier;
  const widthPerContract = vertical.width * multiplier;
  const wingCostPerContract = Math.max(vertical.wing.ask, 0) * multiplier;
  const perSpreadBudget = equity * o.perSpreadRiskFrac * riskScale;
  const totalBudget = equity * Math.max(0, o.totalRiskFrac * riskScale - openRiskFrac);
  const budget = Math.min(perSpreadBudget, totalBudget);
  let qty = Math.min(
    budget / maxLossPerContract,
    (equity * o.maxOrderFrac) / Math.max(widthPerContract, wingCostPerContract, 1),
  );
  qty = Math.floor(qty / qtyStep + 1e-9) * qtyStep;
  return Number(qty.toFixed(6));
}

/** Round a quantity down to the venue step and format it as an order string. */
export function formatQty(qty, qtyStep, decimals) {
  const floored = Math.floor(qty / qtyStep + 1e-9) * qtyStep;
  return floored.toFixed(decimals);
}

// ---------------------------------------------------------------------------
// Exit decisions for one open spread. value = current cost to close per unit
// (short mark - wing mark). All thresholds are fractions of the original
// executable credit / max loss, so they scale with size automatically.
// ---------------------------------------------------------------------------

export function exitDecision({ value, credit, maxLossPerUnit, shortDelta, spot, shortStrike, type, flatten = false, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  if (flatten) return { close: true, reason: 'flatten window' };
  if (!(value >= 0) || !(credit > 0)) return { close: false, reason: 'no mark' };
  if (value <= credit * (1 - o.profitTakeFrac)) return { close: true, reason: 'profit target' };
  if (value - credit >= maxLossPerUnit * o.stopLossFrac) return { close: true, reason: 'stop loss' };
  if (Number.isFinite(shortDelta) && Math.abs(shortDelta) >= o.deltaStop) {
    return { close: true, reason: 'short delta stop' };
  }
  if (spot > 0 && shortStrike > 0) {
    const distance = type === 'put' ? (spot - shortStrike) / spot : (shortStrike - spot) / spot;
    if (distance <= o.strikeBufferPct) return { close: true, reason: 'spot at short strike' };
  }
  return { close: false, reason: 'hold' };
}

// ---------------------------------------------------------------------------
// Portfolio brakes. gamma=10 makes drawdown days disproportionately costly,
// so size scales down fast and the book flattens well before ruin territory.
// ---------------------------------------------------------------------------

export function riskScale({ equity, peakEquity, dayStartEquity, now, closesAt }) {
  if (!(equity > 0)) return 0;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const dayLoss = dayStartEquity > 0 ? 1 - equity / dayStartEquity : 0;
  if (drawdown >= 0.035 || dayLoss >= 0.012) return 0;          // flat
  let scale = 1;
  if (drawdown >= 0.02) scale = Math.min(scale, 0.35);
  else if (drawdown >= 0.01) scale = Math.min(scale, 0.65);
  if (dayLoss >= 0.007) scale = Math.min(scale, 0.5);
  const msLeft = closesAt - now;
  if (msLeft <= 6 * 3600e3) scale = Math.min(scale, 0.4);       // final hours
  else if (msLeft <= 24 * 3600e3) scale = Math.min(scale, 0.7);
  return scale;
}

/** Trend filter: do not sell calls into a strong uptrend or puts into a crash. */
export function trendAllows(type, fiveDayReturn) {
  if (!Number.isFinite(fiveDayReturn)) return true;
  if (type === 'call' && fiveDayReturn > 0.03) return false;
  if (type === 'put' && fiveDayReturn < -0.03) return false;
  return true;
}

/**
 * IV regime scale. Equity VIX ~16 is calm and 45 is crisis; Deribit BTC/ETH
 * mark IV sits near 60% in normal markets, so crypto thresholds are higher.
 */
export function ivScale(ivPct, venue = 'us') {
  if (!Number.isFinite(ivPct) || ivPct <= 0) return 1;
  const [calm, hot, crisis] = venue === 'deribit' ? [75, 90, 115] : [24, 32, 45];
  if (ivPct >= crisis) return 0;  // crisis vol: spreads gap, stand aside
  if (ivPct >= hot) return 0.4;
  if (ivPct >= calm) return 0.7;
  return 1;
}

// ---------------------------------------------------------------------------
// NYSE regular session: 09:30-16:00 America/New_York, Mon-Fri, holidays off.
// Race sessions: Mon 2026-12-28 .. Thu 2026-12-31 and Mon 2027-01-04
// (Fri 2027-01-01 is the New Year holiday).
// ---------------------------------------------------------------------------

const NYSE_HOLIDAYS = new Set(['2026-12-25', '2027-01-01', '2027-01-18']);

export function nyParts(date) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    weekday: parts.weekday,
    iso: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

export function usSessionOpen(date) {
  const { weekday, iso, minutes } = nyParts(date);
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  if (NYSE_HOLIDAYS.has(iso)) return false;
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** Minutes since the NYSE open (negative before it), for entry timing. */
export function minutesIntoSession(date) {
  return nyParts(date).minutes - (9 * 60 + 30);
}

// ---------------------------------------------------------------------------
// Scoring mirror (for logging/tests): annualized MPPM at gamma over daily
// simple returns, exactly the race formula.
// ---------------------------------------------------------------------------

export function mppm(dailyReturns, gamma = RACE.gamma, periods = RACE.periodsPerYear) {
  if (!dailyReturns.length) return 0;
  if (dailyReturns.some((r) => 1 + r <= 0)) return -100;
  const meanG = dailyReturns.reduce((acc, r) => acc + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  const value = Math.max(-100, (periods / (1 - gamma)) * Math.log(meanG));
  return value === 0 ? 0 : value; // normalize -0 at par
}
