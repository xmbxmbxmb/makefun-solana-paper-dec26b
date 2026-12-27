import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const WINDOW_BARS = 72;
const HISTORY_RETURNS = 24;
const DEFENSE_GROSS_BPS = 2_000;
const RECOVERY_GROSS_BPS = 6_500;
const FULL_GROSS_BPS = 10_000;
const DRAWDOWN_SCALE_START_BPS = 1_000;
const DRAWDOWN_HALT_BPS = 1_600;
const DRAWDOWN_COOLDOWN_BARS = 12;
const SWITCH_BUFFER = 0.015;

type Regime = 'full' | 'defense' | 'recovery';
type SymbolHistory = { prices: bigint[]; hourlyReturns: number[] };
type Metrics = {
  symbol: string;
  score: number;
  observations: number;
  ret1: number | null;
  ret3: number | null;
  ret6: number | null;
  ret8: number | null;
  ret12: number | null;
  ret24: number | null;
  pullback12: number;
};

const history = new Map<string, SymbolHistory>();
let regime: Regime = 'full';
let recoveryAge = 0;
let peakEquity: bigint | null = null;
let haltedUntil = -1;
let filledBuyCount = 0;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

function breadth(values: Array<number | null>, predicate: (value: number) => boolean): number | null {
  const available = values.filter((value): value is number => value !== null);
  if (available.length === 0) return null;
  return available.filter(predicate).length / available.length;
}

function returnOver(prices: bigint[], bars: number): number | null {
  if (prices.length <= bars) return null;
  const now = prices[prices.length - 1]!;
  const then = prices[prices.length - 1 - bars]!;
  if (now <= 0n || then <= 0n) return null;
  return Math.log(Number(now) / Number(then));
}

function updateHistory(batch: Batch): void {
  for (const bar of batch.bars) {
    const price = BigInt(bar.c);
    const item = history.get(bar.symbol) ?? { prices: [], hourlyReturns: [] };
    const previous = item.prices[item.prices.length - 1];
    if (previous !== undefined && previous > 0n && price > 0n) {
      item.hourlyReturns.push(Math.log(Number(price) / Number(previous)));
      if (item.hourlyReturns.length > HISTORY_RETURNS) item.hourlyReturns.shift();
    }
    item.prices.push(price);
    if (item.prices.length > HISTORY_RETURNS + 1) item.prices.shift();
    history.set(bar.symbol, item);
  }
}

function buildMetrics(state: BarsState): Metrics[] {
  const result: Metrics[] = [];
  for (const entry of state.hello.symbols) {
    const item = history.get(entry.symbol);
    if (!item || item.prices.length === 0) continue;
    const ret1 = returnOver(item.prices, 1);
    const ret3 = returnOver(item.prices, 3);
    const ret6 = returnOver(item.prices, 6);
    const ret8 = returnOver(item.prices, 8);
    const ret12 = returnOver(item.prices, 12);
    const ret24 = returnOver(item.prices, 24);
    const recentPrices = item.prices.slice(-13);
    const high12 = recentPrices.reduce((high, price) => price > high ? price : high, recentPrices[0]!);
    const last = item.prices[item.prices.length - 1]!;
    const pullback12 = high12 > 0n ? Math.log(Number(last) / Number(high12)) : 0;
    const upside = item.hourlyReturns.reduce((sum, value) => sum + Math.max(0, value), 0);
    const momentum24 = ret24 ?? ret12 ?? ret8 ?? ret6 ?? ret3 ?? 0;
    const momentum8 = ret8 ?? ret6 ?? ret3 ?? ret1 ?? 0;
    const score = 0.5 * momentum24 + 0.3 * momentum8 + 0.2 * upside;
    result.push({
      symbol: entry.symbol,
      score,
      observations: item.hourlyReturns.length,
      ret1,
      ret3,
      ret6,
      ret8,
      ret12,
      ret24,
      pullback12,
    });
  }
  return result;
}

function marketReadings(metrics: Metrics[]) {
  const med1 = median(metrics.flatMap((m) => m.ret1 === null ? [] : [m.ret1]));
  const med3 = median(metrics.flatMap((m) => m.ret3 === null ? [] : [m.ret3]));
  const med6 = median(metrics.flatMap((m) => m.ret6 === null ? [] : [m.ret6]));
  const med12 = median(metrics.flatMap((m) => m.ret12 === null ? [] : [m.ret12]));
  const breadth1 = breadth(metrics.map((m) => m.ret1), (r) => r > 0);
  const breadth3 = breadth(metrics.map((m) => m.ret3), (r) => r > 0);
  const breadth6 = breadth(metrics.map((m) => m.ret6), (r) => r > 0);
  const breadth12 = breadth(metrics.map((m) => m.ret12), (r) => r > 0);
  const abs1 = median(metrics.flatMap((m) => m.ret1 === null ? [] : [Math.abs(m.ret1)])) ?? 0;
  return { med1, med3, med6, med12, breadth1, breadth3, breadth6, breadth12, abs1 };
}

function stepRegime(state: BarsState, metrics: Metrics[]): boolean {
  const m = marketReadings(metrics);
  const roundTripCost = 2 * (state.hello.fees.fee_bps + state.hello.fees.slippage_bps) / 10_000;
  const slideNoise = Math.max(0.035, 2 * Math.sqrt(12) * m.abs1 + roundTripCost);
  const weak6And12 = (m.breadth6 ?? 1) <= 0.35 && (m.breadth12 ?? 1) <= 0.35;
  const shock = (m.med1 !== null && m.med1 <= -0.04)
    || (m.med3 !== null && m.med3 <= -0.07)
    || (m.med12 !== null && m.med12 <= -slideNoise && weak6And12 && m.med3 !== null && m.med3 < 0);
  const impulse1 = m.med1 !== null && m.med1 >= 0.012 && (m.breadth1 ?? 0) >= 0.55;
  const turnaround3 = m.med3 !== null && m.med3 >= 0.012 && (m.breadth3 ?? 0) >= 0.55;
  const rebound6 = m.med6 !== null && m.med6 >= 0.025 && (m.breadth6 ?? 0) >= 0.55;
  const rebound = impulse1 || turnaround3 || rebound6;

  if (regime === 'full') {
    if (shock) {
      regime = 'defense';
      recoveryAge = 0;
    }
  } else if (regime === 'defense') {
    if (rebound) {
      regime = 'recovery';
      recoveryAge = 0;
    }
  } else {
    if (shock || (m.med3 !== null && m.med3 <= -0.025) || (m.med1 !== null && m.med1 <= -0.025)) {
      regime = 'defense';
      recoveryAge = 0;
    } else {
      recoveryAge++;
      const followThrough = m.med3 !== null && m.med3 > 0.005 && (m.breadth6 ?? 0) >= 0.55;
      if (recoveryAge >= 6 && (impulse1 || followThrough)) {
        regime = 'full';
        recoveryAge = 0;
      }
    }
  }
  return rebound || (m.med3 !== null && m.med3 > 0 && (m.breadth6 ?? 0) >= 0.55);
}

function positiveDepth(state: BarsState, symbol: string): boolean {
  const depth = state.depthAt(symbol);
  return depth !== null && depth.length > 0 && depth.every((hop) => hop > 0n);
}

function impactSizedLimit(state: BarsState, symbol: string): bigint | null {
  if (!positiveDepth(state, symbol) || state.equity <= 0n) return null;
  const impactAtEquity = state.impactBps(symbol, state.equity);
  if (impactAtEquity === null) return null;
  const limit = (state.equity * 5n) / (impactAtEquity + 1n);
  return limit > state.equity ? state.equity : limit;
}

function valueToQty(state: BarsState, symbol: string, value: bigint): bigint {
  const spec = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!spec || close === null || close <= 0n || value <= 0n) return 0n;
  const numerator = value * 10n ** BigInt(spec.qty_scale + spec.price_scale);
  return numerator / (close * 10n ** BigInt(state.hello.capital.quote_scale));
}

function splitBps(total: number, count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(total / count);
  const remainder = total - base * count;
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

function slotCount(state: BarsState): number {
  const cap = Math.min(state.hello.caps.max_weight_bps, 10_000);
  if (cap <= 0) return 0;
  const neededForCap = Math.ceil(10_000 / cap);
  return Math.min(24, state.hello.symbols.length, state.hello.caps.max_open_positions, Math.max(8, neededForCap));
}

function bufferedWeightCapBps(state: BarsState): number {
  const cap = Math.min(state.hello.caps.max_weight_bps, 10_000);
  return cap > 0 ? Math.max(0, cap - Math.max(1, Math.floor(cap / 100))) : 0;
}

function rankedSlots(state: BarsState, metrics: Metrics[], count: number) {
  const available = metrics.filter((item) => state.close(item.symbol) !== null && positiveDepth(state, item.symbol));
  const enoughHistory = available.length >= count && available.slice(0, count).every((item) => item.observations >= 6);
  const rankingScore = (item: Metrics) => item.score + (regime === 'defense' ? item.pullback12 * 0.25 : 0);
  const ranked = [...available].sort((a, b) => rankingScore(b) - rankingScore(a) || a.symbol.localeCompare(b.symbol));
  const picked = enoughHistory ? ranked.slice(0, count) : available.slice(0, count);
  if (!enoughHistory || picked.length === 0) return { picked, ranked, tilt: 0 };

  const selected = new Set(picked.map((item) => item.symbol));
  const cutoff = rankingScore(picked[picked.length - 1]!);
  const incumbents = [...state.positions.keys()]
    .map((symbol) => ranked.find((item) => item.symbol === symbol))
    .filter((item): item is Metrics => item !== undefined && !selected.has(item.symbol))
    .sort((a, b) => rankingScore(b) - rankingScore(a));
  for (const incumbent of incumbents) {
    if (rankingScore(incumbent) < cutoff - SWITCH_BUFFER) continue;
    let replace = -1;
    for (let i = picked.length - 1; i >= 0; i--) {
      if (![...state.positions.keys()].includes(picked[i]!.symbol)) {
        replace = i;
        break;
      }
    }
    if (replace >= 0) {
      selected.delete(picked[replace]!.symbol);
      picked[replace] = incumbent;
      selected.add(incumbent.symbol);
    }
  }

  const topCount = Math.max(1, Math.ceil(count / 3));
  const outside = ranked.slice(topCount);
  const topMean = picked.slice(0, topCount).reduce((sum, item) => sum + rankingScore(item), 0) / topCount;
  const outsideMean = outside.length > 0
    ? outside.reduce((sum, item) => sum + rankingScore(item), 0) / outside.length
    : topMean;
  const separated = outside.length > 0 && topMean - outsideMean >= 0.02;
  let tilt = 0;
  if (separated && regime !== 'defense' && enoughHistory) {
    const cap = Math.min(state.hello.caps.max_weight_bps, 10_000);
    const anchor = 10_000 / count;
    const extraPerGross = 10_000 / topCount - anchor;
    if (extraPerGross > 0) tilt = Math.max(0, Math.min(4_000, Math.floor((cap - anchor) * 10_000 / extraPerGross)));
  }
  return { picked, ranked, tilt };
}

function maxSlippage(state: BarsState, symbol: string, amount: bigint, emergency: boolean): number {
  const impact = state.impactBps(symbol, amount) ?? 0n;
  const base = BigInt(state.hello.fees.slippage_bps);
  const buffer = emergency ? (base * 2n > 100n ? base * 2n : 100n) : (base / 2n > 10n ? base / 2n : 10n);
  const total = base + impact + buffer;
  return Number(total > BPS ? BPS : total);
}

function deadBand(state: BarsState, symbol: string, delta: bigint): bigint {
  const equityBand = state.equity * 3n / 100n;
  const impact = state.impactBps(symbol, delta) ?? 0n;
  const oneWayBps = BigInt(state.hello.fees.fee_bps + state.hello.fees.slippage_bps) + impact;
  const costBand = delta * 8n * oneWayBps / BPS;
  return equityBand > costBand ? equityBand : costBand;
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  updateHistory(batch);
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') filledBuyCount++;
  }
  if (state.warmingUp) return [];

  const metrics = buildMetrics(state);
  const recoveryConfirmed = stepRegime(state, metrics);
  if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
  let emergencyExit = false;

  if (haltedUntil < 0 && peakEquity > 0n) {
    const drawdownBps = Number((peakEquity - state.equity) * BPS / peakEquity);
    if (drawdownBps >= DRAWDOWN_HALT_BPS) {
      haltedUntil = state.seq + DRAWDOWN_COOLDOWN_BARS;
      regime = 'defense';
      recoveryAge = 0;
      emergencyExit = true;
    }
  }
  if (haltedUntil >= 0) {
    if (state.seq < haltedUntil) {
      emergencyExit = true;
    } else if (recoveryConfirmed) {
      haltedUntil = -1;
      peakEquity = state.equity;
      regime = 'recovery';
      recoveryAge = 0;
    } else {
      emergencyExit = true;
    }
  }

  let drawdownScaleBps = 10_000;
  if (peakEquity !== null && peakEquity > 0n) {
    const drawdownBps = Number((peakEquity - state.equity) * BPS / peakEquity);
    if (drawdownBps > DRAWDOWN_SCALE_START_BPS) {
      drawdownScaleBps = Math.max(0, Math.floor((DRAWDOWN_HALT_BPS - drawdownBps) * 10_000 / (DRAWDOWN_HALT_BPS - DRAWDOWN_SCALE_START_BPS)));
    }
  }
  const regimeGross = regime === 'defense' ? DEFENSE_GROSS_BPS : regime === 'recovery' ? RECOVERY_GROSS_BPS : FULL_GROSS_BPS;
  const targetGrossBps = emergencyExit ? 0 : Math.floor(regimeGross * drawdownScaleBps / 10_000);
  const scoreIndex = state.seq - state.warmupBars;
  const lastDecisionIndex = WINDOW_BARS - state.hello.latency_bars - 1;
  const orders: OrderInput[] = [];
  const orderLimit = state.hello.caps.max_orders_per_bar;
  if (orderLimit <= 0 || scoreIndex < 0 || scoreIndex > lastDecisionIndex) return orders;

  const count = slotCount(state);
  const { picked, tilt } = rankedSlots(state, metrics, count);
  const shares = splitBps(10_000 - tilt, picked.length);
  const topShares = splitBps(tilt, Math.max(1, Math.ceil(picked.length / 3)));
  const targetValues = new Map<string, bigint>();
  const gross = BigInt(targetGrossBps);
  for (let i = 0; i < picked.length; i++) {
    let share = shares[i] ?? 0;
    if (i < topShares.length) share += topShares[i] ?? 0;
    if (regime === 'defense' && picked[i]!.pullback12 < -0.10) share = Math.floor(share / 2);
    let target = state.equity * gross * BigInt(share) / (BPS * BPS);
    const capValue = state.equity * BigInt(bufferedWeightCapBps(state)) / BPS;
    if (target > capValue) target = capValue;
    targetValues.set(picked[i]!.symbol, target);
  }

  const minimum = BigInt(state.hello.fees.min_notional_quote_units);
  const currentValues = new Map<string, bigint>();
  for (const [symbol, position] of state.positions) currentValues.set(symbol, state.value(symbol, position.qty));
  const sellCandidates: Array<{ symbol: string; qty: bigint; emergency: boolean; priority: number }> = [];
  const maxWeightValue = state.equity * BigInt(Math.min(state.hello.caps.max_weight_bps, 10_000)) / BPS;
  const bufferedMaxWeightValue = state.equity * BigInt(bufferedWeightCapBps(state)) / BPS;
  for (const [symbol, position] of state.positions) {
    const current = currentValues.get(symbol) ?? 0n;
    const wanted = emergencyExit ? 0n : targetValues.get(symbol) ?? 0n;
    const capViolation = current > maxWeightValue;
    const target = wanted > bufferedMaxWeightValue ? bufferedMaxWeightValue : wanted;
    if (current <= target) continue;
    const delta = current - target;
    if (!emergencyExit && !capViolation && target > 0n && delta <= deadBand(state, symbol, delta)) continue;
    const limit = impactSizedLimit(state, symbol);
    if (limit === null) continue;
    const sellValue = delta < limit ? delta : limit;
    const qty = sellValue >= current
      ? position.qty
      : valueToQty(state, symbol, sellValue);
    if (qty <= 0n) continue;
    const orderValue = state.value(symbol, qty);
    if (!emergencyExit && orderValue < minimum) continue;
    const fullExit = qty >= position.qty;
    sellCandidates.push({
      symbol,
      qty: fullExit ? position.qty : qty,
      emergency: emergencyExit,
      priority: emergencyExit ? 0 : capViolation ? 1 : fullExit ? 2 : 3,
    });
  }
  sellCandidates.sort((a, b) => a.priority - b.priority || a.symbol.localeCompare(b.symbol));
  for (const sell of sellCandidates) {
    if (orders.length >= orderLimit) break;
    const value = state.value(sell.symbol, sell.qty);
    orders.push({
      side: 'sell',
      symbol: sell.symbol,
      qty: sell.qty,
      max_slippage_bps: maxSlippage(state, sell.symbol, value, sell.emergency),
    });
  }
  if (emergencyExit || orders.length >= orderLimit) return orders;

  let cashRemaining = state.cash;
  const openPositions = state.positions.size;
  let newSlots = Math.max(0, state.hello.caps.max_open_positions - openPositions);
  const staging = scoreIndex <= 12 && filledBuyCount < 8;
  const clips = Math.max(2, Math.ceil(8 / Math.max(1, picked.length)));
  const buyCandidates = picked.map((item) => {
    const current = currentValues.get(item.symbol) ?? 0n;
    const target = targetValues.get(item.symbol) ?? 0n;
    return { item, current, target, fraction: target > 0n ? Number(current * BPS / target) : 0 };
  }).sort((a, b) => a.fraction - b.fraction || b.item.score - a.item.score || a.item.symbol.localeCompare(b.item.symbol));
  const rejectedBuys = new Set(batch.fills
    .filter((fill) => fill.side === 'buy' && fill.status === 'rejected')
    .map((fill) => fill.symbol));

  for (const candidate of buyCandidates) {
    if (orders.length >= orderLimit) break;
    const symbol = candidate.item.symbol;
    if (rejectedBuys.has(symbol) || !positiveDepth(state, symbol)) continue;
    const gap = candidate.target - candidate.current;
    if (gap <= 0n) continue;
    const bufferedRoom = bufferedMaxWeightValue > candidate.current ? bufferedMaxWeightValue - candidate.current : 0n;
    const reportedRoom = state.weightRoom(symbol);
    const room = bufferedRoom < reportedRoom ? bufferedRoom : reportedRoom;
    if (room <= 0n) continue;
    if (!state.positions.has(symbol) && newSlots <= 0) continue;
    if (!staging && gap <= deadBand(state, symbol, gap)) continue;
    const impactLimit = impactSizedLimit(state, symbol);
    if (impactLimit === null) continue;
    let amount = gap;
    if (staging) {
      const clip = candidate.target / BigInt(clips);
      if (clip > 0n && amount > clip) amount = clip;
    }
    if (amount > room) amount = room;
    if (amount > impactLimit) amount = impactLimit;
    if (amount > cashRemaining) amount = cashRemaining;
    if (amount < minimum || amount <= 0n) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: amount,
      max_slippage_bps: maxSlippage(state, symbol, amount, false),
    });
    cashRemaining -= amount;
    if (!state.positions.has(symbol)) newSlots--;
  }
  return orders;
}

await runBars({ onBatch });
// Revision alpha for makefun-solana-paper-dec26b. Keep everything else unchanged.
// Revision beta for makefun-solana-paper-dec26b. Keep everything else unchanged.
// Revision gamma for makefun-solana-paper-dec26b. Keep everything else unchanged.
// Revision delta for makefun-solana-paper-dec26b. Keep everything else unchanged.
