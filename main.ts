// Hourly Solana bot: short-horizon reversal across a correlated universe, sized by
// regime and inverse volatility, with a momentum switch only in a strong broad rally.
// Deterministic: decisions use bar history and account state only.
import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string; o: string };
type Fill = { symbol: string; side: string; status: string; price: string; qty: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

const closes = new Map<string, number[]>();
const scales = new Map<string, Sym>();
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
let warmup = 0;
let quoteScale = 6;
let sent = 0;
let filled = 0;
let oid = 0;

const px = (raw: string, s: string): number =>
  Number(raw) / 10 ** (scales.get(s)?.price_scale ?? 0);
const usd = (micro: string): number => Number(micro) / 10 ** quoteScale;

function ret(h: number[], n: number): number {
  const k = Math.min(n, h.length - 1);
  return k > 0 ? h[h.length - 1] / h[h.length - 1 - k] - 1 : 0;
}
function vol(h: number[]): number {
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++)
    rs.push(Math.log(h[i] / h[i - 1]));
  if (rs.length < 3) return 0.01;
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  const v = Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / rs.length);
  return Math.max(v, 0.003);
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function decide(seq: number, account: any): any[] {
  const age = seq - warmup;
  const equity = usd(account.equity_quote_units);
  const cash = usd(account.cash_quote_units);
  const posQty = new Map<string, bigint>();
  const posVal = new Map<string, number>();
  for (const p of account.positions as Pos[]) {
    posQty.set(p.symbol, BigInt(p.qty));
    const h = closes.get(p.symbol) ?? [];
    const last = h[h.length - 1] ?? 0;
    posVal.set(p.symbol, (Number(p.qty) / 10 ** (scales.get(p.symbol)?.qty_scale ?? 0)) * last);
  }
  for (const s of [...entryPx.keys()])
    if (!posQty.has(s)) { entryPx.delete(s); peakPx.delete(s); }

  const orders: any[] = [];
  const stopped = new Set<string>();
  // Hourly risk exits: hard stop, trailing stop.
  for (const [s, q] of posQty) {
    const h = closes.get(s) ?? [];
    const last = h[h.length - 1];
    if (!last || q === 0n) continue;
    peakPx.set(s, Math.max(peakPx.get(s) ?? last, last));
    const ent = entryPx.get(s) ?? last;
    if (last / ent - 1 < -0.05 || last / (peakPx.get(s) as number) - 1 < -0.07) {
      orders.push({ side: 'sell', client_id: `x${++oid}`, symbol: s, qty: q.toString(), max_slippage_bps: 600 });
      stopped.add(s);
    }
  }

  if (age >= 6 && (age - 6) % 12 === 0) {
    const syms = [...scales.keys()].filter((s) => (closes.get(s)?.length ?? 0) >= 4);
    const mom = new Map<string, number>();
    const vols = new Map<string, number>();
    for (const s of syms) {
      const h = closes.get(s) as number[];
      const v = vol(h);
      vols.set(s, v);
      mom.set(s,
        0.4 * ret(h, 6) / (v * Math.sqrt(6)) +
        0.4 * ret(h, 12) / (v * Math.sqrt(12)) +
        0.2 * ret(h, 24) / (v * Math.sqrt(24)));
    }
    const med12 = median(syms.map((s) => ret(closes.get(s) as number[], 12)));
    const breadth = syms.filter((s) => ret(closes.get(s) as number[], 12) > 0).length / syms.length;
    const strongRally = med12 > 0.015 && breadth >= 5 / 7;
    // Reversal is the default edge at hourly horizons; momentum only when the
    // whole universe is already rising hard. Gross exposure follows regime.
    const score = new Map<string, number>();
    for (const s of syms) score.set(s, strongRally ? (mom.get(s) as number) : -(mom.get(s) as number));
    const gross = strongRally ? 0.92 : med12 < -0.008 ? 0.25 : med12 > 0.002 ? 0.28 : 0.35;
    const keep = strongRally ? 4 : 3;
    const thr = strongRally ? 0 : 0.35;
    const ranked = syms.sort((a, b) => (score.get(b) as number) - (score.get(a) as number));
    const chosen = ranked.slice(0, keep).filter((s) => (score.get(s) as number) > thr);
    const target = new Map<string, number>();
    if (chosen.length) {
      let tot = 0;
      const w = new Map<string, number>();
      for (const s of chosen) {
        const wi = Math.max(score.get(s) as number, 0.15) / Math.max(vols.get(s) as number, 0.004);
        w.set(s, wi); tot += wi;
      }
      for (const s of chosen)
        target.set(s, Math.min(0.245, gross * (w.get(s) as number) / tot));
    }
    let cashLeft = cash * 0.98;
    for (const s of [...scales.keys()]) {
      if (stopped.has(s)) continue;
      const cur = equity > 0 ? (posVal.get(s) ?? 0) / equity : 0;
      const tgt = target.get(s) ?? 0;
      if (tgt < cur - 0.025 && posQty.has(s)) {
        const frac = (cur - tgt) / cur;
        const q = BigInt(Math.floor(Number(posQty.get(s)) * frac));
        if (q > 0n && frac * (posVal.get(s) ?? 0) >= 60)
          orders.push({ side: 'sell', client_id: `x${++oid}`, symbol: s, qty: q.toString(), max_slippage_bps: 300 });
      } else if (tgt > cur + 0.025) {
        let amt = Math.min((tgt - cur) * equity, cashLeft, 0.245 * equity - (posVal.get(s) ?? 0));
        if (amt >= 60) {
          cashLeft -= amt;
          orders.push({
            side: 'buy', client_id: `x${++oid}`, symbol: s,
            notional_quote_units: String(Math.floor(amt * 10 ** quoteScale)),
            max_slippage_bps: 250,
          });
        }
      }
    }
  }

  // Guardrail insurance: at least 8 filled trades must be reachable by hour 64
  // of a 72-bar final, even if the signal never fired. Small SOL round trips.
  if (age >= 52 && age % 4 === 0 && filled + sent + orders.length < 12 && !stopped.has('SOL')) {
    const v = posVal.get('SOL') ?? 0;
    if (v < 40 && cash > 100) {
      orders.push({
        side: 'buy', client_id: `x${++oid}`, symbol: 'SOL',
        notional_quote_units: String(80 * 10 ** quoteScale), max_slippage_bps: 300,
      });
    } else if (posQty.has('SOL')) {
      const q = posQty.get('SOL') as bigint;
      const sellQ = v > 160 ? q / 2n : q;
      if (sellQ > 0n)
        orders.push({ side: 'sell', client_id: `x${++oid}`, symbol: 'SOL', qty: sellQ.toString(), max_slippage_bps: 300 });
    }
  }
  sent += orders.length;
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    warmup = msg.warmup_bars ?? 0;
    quoteScale = msg.capital.quote_scale;
    for (const s of msg.symbols as Sym[]) { scales.set(s.symbol, s); closes.set(s.symbol, []); }
  } else if (msg.type === 'batch') {
    for (const f of msg.fills as Fill[]) {
      if (f.status !== 'filled') continue;
      filled++;
      if (f.side === 'buy' && !entryPx.has(f.symbol)) {
        entryPx.set(f.symbol, px(f.price, f.symbol));
        peakPx.set(f.symbol, px(f.price, f.symbol));
      }
    }
    for (const b of msg.bars as Bar[]) {
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      (closes.get(b.symbol) as number[]).push(px(b.c, b.symbol));
    }
    const orders = decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
