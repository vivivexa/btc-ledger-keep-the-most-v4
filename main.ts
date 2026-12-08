// BTC Ledger v4 — regime-conditional entries with fast-pop profit locks.
// Protocol agent-fun/btc-ledger/v1: one JSON candle per stdin line, exactly
// one JSON action per stdout line. Deterministic, stdin/stdout only.
import { createInterface } from "node:readline";

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];
type Regime = "up" | "mild_pos" | "mild_neg" | "down";
type EntryKind = "tierb" | "basket";

const SCALE = 1000000000000n; // 1 BTC = 10^12 pBTC
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const STEP_MS = 900000; // 15-minute candles

interface Pending {
  side: "buy" | "sell";
  amount: bigint; // spend (pBTC) for buy, qty for sell
  tDecided: number;
}

interface AssetState {
  closes: number[]; // close / 1e12 as float
  qty: bigint;
  entryPx: number | null;
  peakPx: number | null;
  stage: number;
  banked: boolean;
  entryRegime: Regime | null;
  entryKind: EntryKind | null;
  entryStep: number;
  exitPeak: number | null;
  wasHeld: boolean;
  lsEntry: number | null;
  latest: bigint | null;
  lastExitUnreal: number;
}

type Action =
  | { action: "hold" }
  | { action: "buy"; pct: number }
  | { action: "sell"; pct: number };

const HOLD: Action = { action: "hold" };

function freshAssetState(): AssetState {
  return {
    closes: [],
    qty: 0n,
    entryPx: null,
    peakPx: null,
    stage: 1,
    banked: false,
    entryRegime: null,
    entryKind: null,
    entryStep: 0,
    exitPeak: null,
    wasHeld: false,
    lsEntry: null,
    latest: null,
    lastExitUnreal: -9,
  };
}

const st: Record<Asset, AssetState> = {
  ETH: freshAssetState(),
  SOL: freshAssetState(),
  RAY: freshAssetState(),
};
const pending: Record<Asset, Pending | null> = {
  ETH: null,
  SOL: null,
  RAY: null,
};

let cash: bigint = SCALE; // start with 1 BTC in pBTC
let trades = 0;
let step = -1;
let lastT: number | null = null;
let curT = 0;
let eqPeak = 1.0;
let fails = 0;
let entries = 0;
let coolUntil = -1;
let lockedUntil = -1;
let guaranteeDone = false;
let guaranteeSellStep: number | null = null;
let guaranteeAsset: Asset | null = null;
let basketSecond: Asset | null = null;
let basketPs = false;

// ---- accounting mirror (BigInt, exact) ----

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function totalEquity(): bigint {
  let e = cash;
  for (const a of ASSETS) {
    const s = st[a];
    if (s.qty > 0n && s.latest !== null) e += valueOf(s.qty, s.latest);
  }
  return e;
}

function sellPct(a: Asset, pct: number): Action {
  const s = st[a];
  if (s.latest === null || s.latest <= 0n) return HOLD;
  const e = totalEquity();
  const want = (e * BigInt(pct)) / 100n;
  let q = (want * SCALE) / s.latest;
  if (q > s.qty) q = s.qty;
  if (q <= 0n) return HOLD;
  pending[a] = { side: "sell", amount: q, tDecided: curT };
  return { action: "sell", pct };
}

function sellAll(a: Asset): Action {
  const s = st[a];
  if (s.qty <= 0n) return HOLD;
  if (s.peakPx !== null) s.exitPeak = s.peakPx;
  return sellPct(a, 100);
}

function buyPct(a: Asset, pctIn: number): Action {
  const e = totalEquity();
  const btc = Number(cash) / 1e12;
  const eF = Number(e) / 1e12;
  const cap = Math.max(0, Math.floor((100 * btc) / eF) - 1);
  const pct = Math.min(pctIn, cap);
  if (pct < 20) return HOLD;
  const spend = (e * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const x of ASSETS) {
    const p = pending[x];
    if (p !== null && p.side === "buy") waiting += p.amount;
  }
  if (spend <= 0n || spend > cash - waiting) return HOLD;
  pending[a] = { side: "buy", amount: spend, tDecided: curT };
  return { action: "buy", pct };
}

// ---- market features ----

function momentum(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  return xs[xs.length - 1] / xs[xs.length - 1 - n] - 1;
}

function sigmaN(xs: number[], n: number): number | null {
  if (xs.length <= n) return null;
  const rets: number[] = [];
  for (let i = xs.length - n; i < xs.length; i++) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  let mean = 0;
  for (const r of rets) mean += r;
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.sqrt(varSum / rets.length);
}

function isFresh(xs: number[], n: number): boolean {
  if (xs.length <= n) return false;
  const last = xs[xs.length - 1];
  let mx = -Infinity;
  for (let i = xs.length - 1 - n; i < xs.length - 1; i++) {
    if (xs[i] > mx) mx = xs[i];
  }
  return last >= mx;
}

function rankMap(n: number): Map<Asset, number> {
  const m = new Map<Asset, number>();
  for (const a of ASSETS) {
    const v = momentum(st[a].closes, n);
    if (v !== null) m.set(a, v);
  }
  return m;
}

function topOf(m: Map<Asset, number>): Asset | null {
  let best: Asset | null = null;
  let bestVal = -Infinity;
  for (const a of ASSETS) {
    const v = m.get(a);
    if (v !== undefined && v > bestVal) {
      bestVal = v;
      best = a;
    }
  }
  return best;
}

function basketMom(n: number): number | null {
  let sum = 0;
  for (const a of ASSETS) {
    const v = momentum(st[a].closes, n);
    if (v === null) return null;
    sum += v;
  }
  return sum / ASSETS.length;
}

function basketStart(): number {
  let sum = 0;
  let count = 0;
  for (const a of ASSETS) {
    const xs = st[a].closes;
    if (xs.length >= 2) {
      sum += xs[xs.length - 1] / xs[0] - 1;
      count += 1;
    }
  }
  return count === 0 ? 0 : sum / count;
}

function regimeFor(basket: boolean): Regime {
  const bs = basketStart();
  const b48 = basketMom(48) ?? 0;
  const b96v = basketMom(96) ?? 0;
  const upBstart = basket ? 0.03 : 0.02;
  if (bs >= upBstart && b48 >= 0.01) return "up";
  if (bs <= -0.015 || b96v <= -0.01 || b48 <= -0.02) return "down";
  if (bs >= 0.01) return "mild_pos";
  return "mild_neg";
}

// ---- per-step context shared by the two decision branches ----

interface Ctx {
  a: Asset;
  closeF: number;
  eq: number;
  e: bigint;
  m96: number | null;
  m48: number | null;
  m32: number | null;
  m16: number | null;
  rank48: Map<Asset, number>;
  rank96: Map<Asset, number>;
  top48: Asset | null;
  top96: Asset | null;
  b96: number | null;
  fresh24: boolean;
  fresh32: boolean;
  fresh48: boolean;
}

function heldDecision(ctx: Ctx): Action {
  const a = ctx.a;
  const s = st[a];
  const unreal = s.entryPx !== null ? ctx.closeF / s.entryPx - 1 : 0;
  const peak = s.peakPx ?? ctx.closeF;
  const ereg = s.entryRegime;

  // Stage 1 probe: weak-regime entries must prove themselves quickly.
  if (s.stage === 1) {
    if (unreal < -0.015 || (ctx.m32 !== null && ctx.m32 < -0.015)) {
      fails += 1;
      coolUntil = step + 6;
      return sellAll(a);
    }
    const scaleOk =
      unreal >= 0.015 &&
      ctx.fresh24 &&
      step < 278 &&
      ctx.m48 !== null &&
      ctx.m48 >= 0.015;
    if (scaleOk) {
      s.stage = 2;
      return buyPct(a, 40);
    }
    return HOLD;
  }

  // Stage >= 2, exact order (a)-(g).

  // (a) Late bank: lock in a good equity late in the window.
  if (step >= 240 && ctx.eq >= 1.04) {
    lockedUntil = 999;
    return sellAll(a);
  }

  // (b) Late-shot take-profit; explosive pops in the first 3 steps are
  // taken at +2% instead of +3% (fast-pop lock).
  if (s.lsEntry !== null && ereg === "mild_neg") {
    let tpThr = 0.03;
    if (step - s.entryStep <= 3) tpThr = Math.min(tpThr, 0.02);
    if (unreal >= tpThr) {
      s.lsEntry = null;
      coolUntil = step + 6;
      lockedUntil = 999;
      s.banked = false;
      return sellAll(a);
    }
  }

  // (c) One-time bank of a fraction of the position.
  if (!s.banked) {
    let bankAt: number;
    let bankFrac: number;
    if (ereg === "down" || ereg === "mild_neg") {
      bankAt = 0.04;
      bankFrac = 0.65;
    } else if (ereg === "mild_pos") {
      bankAt = s.entryKind === "tierb" ? 0.03 : 0.05;
      bankFrac = 0.75;
    } else if (ereg === "up") {
      // Fast bank: an explosive up-pop banks at +3%; a gradual ride
      // still banks at +6%.
      bankAt = step - s.entryStep <= 5 ? 0.03 : 0.06;
      bankFrac = 0.85;
    } else {
      bankAt = 0.05;
      bankFrac = 0.5;
    }
    if (unreal >= bankAt) {
      s.banked = true;
      const posFrac =
        Number(valueOf(s.qty, s.latest ?? 0n)) / Number(ctx.e);
      const pct = Math.floor(100 * posFrac * bankFrac);
      if (pct >= 20) return sellPct(a, pct);
      return HOLD;
    }
  }

  // (d) Trail & exit.
  let trail: number;
  if (ereg === "down" || ereg === "mild_neg") trail = 0.08;
  else if (ereg === "up") trail = 0.11;
  else trail = 0.09; // mild_pos and null
  if (unreal > 0.06) trail = Math.max(0.03, trail - 0.6 * (unreal - 0.06));
  if (s.banked) trail = Math.min(trail, 0.028);

  let hardStop: number;
  if (ereg === "down" || ereg === "mild_neg") hardStop = 0.018;
  else if (ereg === "mild_pos") hardStop = 0.02;
  else hardStop = 0.025; // up and null
  const momExit = ereg === "down" || ereg === "mild_neg" ? -0.01 : -0.015;

  let exit = false;
  let rotation = false;
  if (ctx.closeF < peak * (1 - trail)) {
    exit = true;
  } else if (unreal < -hardStop) {
    exit = true;
  } else if (ctx.m48 !== null && ctx.m48 < momExit && step < 272) {
    exit = true;
  } else if (
    ctx.top48 !== null &&
    ctx.top48 !== a &&
    ctx.rank48.has(a) &&
    (ctx.rank48.get(ctx.top48) ?? -Infinity) >
      (ctx.rank48.get(a) ?? 0) + 0.03 &&
    (ctx.rank48.get(a) ?? 0) < 0.01 &&
    step < 250
  ) {
    exit = true;
    rotation = true;
  }
  if (exit) {
    s.lastExitUnreal = unreal;
    if (unreal < 0) fails += 1;
    coolUntil = step + (rotation ? 2 : 6);
    // A banked up-regime ride that exits locks re-entry for good.
    if (ereg === "up" && s.banked) lockedUntil = 999;
    s.banked = false;
    return sellAll(a);
  }

  // (e) Stage 3 scale-up.
  let s3U: number;
  let s3Pct: number;
  if (ereg === "mild_pos" || ereg === "up") {
    s3U = 0.02;
    s3Pct = 40;
  } else {
    s3U = 0.04;
    s3Pct = 25;
  }
  if (s.lsEntry !== null && (ereg === "mild_pos" || ereg === "up")) {
    s3U = 0.015;
    s3Pct = 55;
  }
  if (s.stage === 2 && unreal >= s3U && ctx.fresh24 && step < 278) {
    s.stage = 3;
    return buyPct(a, s3Pct);
  }

  // (f) Stage 4 scale-up (mild_pos / up only).
  if (ereg === "mild_pos" || ereg === "up") {
    if (s.stage === 3 && unreal >= 0.05 && ctx.fresh24 && step < 278) {
      s.stage = 4;
      return buyPct(a, 35);
    }
  }

  // (g) hold
  return HOLD;
}

function notHeldDecision(ctx: Ctx): Action {
  const a = ctx.a;
  const s = st[a];
  const xs = s.closes;
  const last = xs[xs.length - 1];

  // 1. Guarantee: if nothing ever traded, take a small calm-asset
  // position late in the window. The calmest asset is re-picked on
  // every call; ties go to the first in ETH,SOL,RAY order.
  if (trades === 0 && !guaranteeDone && step >= 255) {
    let best: Asset | null = null;
    let bestSig = Infinity;
    for (const x of ASSETS) {
      const sig = sigmaN(st[x].closes, 16) ?? 9.9;
      if (sig < bestSig) {
        bestSig = sig;
        best = x;
      }
    }
    guaranteeAsset = best;
    if (a === guaranteeAsset) {
      guaranteeDone = true;
      guaranteeSellStep = step + 1;
      s.stage = 2;
      s.banked = true;
      return buyPct(a, 20);
    }
  }

  // 2. Cooldown / equity lock.
  if (step < coolUntil || step < lockedUntil) return HOLD;

  // 3. Basket second leg (checked before the any-held gate).
  if (basketSecond === a && s.qty === 0n && pending[a] === null) {
    basketSecond = null;
    s.entryKind = "basket";
    s.entryRegime = regimeFor(true);
    if (basketPs) {
      s.stage = 1;
      return buyPct(a, 30);
    }
    s.stage = 2;
    return buyPct(a, 35);
  }

  // 4. One position at a time.
  for (const x of ASSETS) {
    if (st[x].qty > 0n) return HOLD;
  }

  // 5. No fresh entries at the very end.
  if (step >= 278) return HOLD;

  // 6. Fast gate: short-term momentum must not be falling.
  if (ctx.m16 !== null && ctx.m16 < -0.002) return HOLD;

  // 7. Entry budget, tightened after fails and late in the window.
  const gateMult = (step >= 260 ? 1.3 : 1.0) * Math.min(3.0, 1.0 + 0.6 * fails);
  const exceptional = ctx.m96 !== null && ctx.m96 >= 0.08;
  if (entries >= 3 && !exceptional) return HOLD;

  // 8. Regime-conditional gates.
  const reg = regimeFor(false);
  const gate96 =
    reg === "down" || reg === "mild_neg" ? 0.045 : reg === "mild_pos" ? 0.035 : 0.04;
  const spread =
    reg === "down" || reg === "mild_neg" ? 0.03 : reg === "mild_pos" ? 0.02 : 0.025;
  const zReqBase =
    reg === "down" ? 2.2 : reg === "mild_neg" ? 1.8 : reg === "mild_pos" ? 0.85 : 1.2;
  const zReq = zReqBase * gateMult;

  // 9. Tier B: strongest 96-step leader with spread and z-score proof.
  if (ctx.m96 !== null && a === ctx.top96 && ctx.m96 >= gate96 * gateMult) {
    let ok = true;
    if (ctx.b96 === null || ctx.m96 - ctx.b96 < spread) ok = false;
    if (ok) {
      const sig = sigmaN(xs, 96);
      if (sig === null || sig <= 0) {
        ok = false;
      } else {
        const z = ctx.m96 / (sig * Math.sqrt(96));
        if (z < zReq) ok = false;
      }
    }
    if (ok && xs.length > 48) {
      let mx48 = -Infinity;
      for (let i = xs.length - 49; i < xs.length - 1; i++) {
        if (xs[i] > mx48) mx48 = xs[i];
      }
      if (last < mx48) {
        if (last < 0.99 * mx48) ok = false;
        else if (ctx.m16 !== null && ctx.m16 > 0.002) ok = false;
      }
    }
    if (ok && ctx.m16 !== null && ctx.m16 > -0.002 && reg !== "up") ok = false;
    if (ok && s.exitPeak !== null && last < s.exitPeak && ctx.m96 < 0.05) {
      ok = false;
    }
    if (ok) {
      s.entryKind = "tierb";
      s.entryRegime = reg;
      if (reg === "down" || reg === "mild_neg") {
        s.stage = 1;
        return buyPct(a, 55);
      }
      s.stage = 2;
      return buyPct(a, reg === "up" ? 92 : 88);
    }
  }

  // 10. Late shot: fresh 48-step leader late in the window.
  if (
    step >= 240 &&
    a === ctx.top48 &&
    ctx.m48 !== null &&
    ctx.eq >= 0.995 &&
    ctx.m48 >= 0.035 &&
    ctx.fresh32 &&
    (reg === "up" || reg === "mild_pos" || reg === "mild_neg") &&
    basketStart() >= -0.002
  ) {
    const sig48 = sigmaN(xs, 48);
    let lsOk =
      sig48 !== null && sig48 > 0 && ctx.m48 / (sig48 * Math.sqrt(48)) >= 1.0;
    if (lsOk && (ctx.m16 === null || ctx.m16 < 0.0)) lsOk = false;
    if (lsOk && !(s.exitPeak !== null && last < s.exitPeak)) {
      s.entryKind = "tierb";
      s.entryRegime = reg;
      s.lsEntry = step;
      s.stage = 2;
      return buyPct(a, 88);
    }
  }

  // 11. Basket tier: two leaders confirm breadth. If the leader
  // qualifies but breadth/freshness fails, hold (no fall-through).
  const regB = regimeFor(true);
  const b2m96 =
    regB === "down" || regB === "mild_neg" ? 0.045 : regB === "mild_pos" ? 0.035 : 0.04;
  const b2second =
    regB === "down" || regB === "mild_neg" ? 0.04 : 0.035;
  const zReqBBase =
    regB === "down" ? 2.2 : regB === "mild_neg" ? 1.8 : regB === "mild_pos" ? 0.85 : 1.2;
  const zReqB = zReqBBase * gateMult;
  const bm48 = basketMom(48);
  if (bm48 === null || bm48 < 0.005) return HOLD;
  if (ctx.m96 !== null && a === ctx.top96 && ctx.m96 >= b2m96 * gateMult) {
    const others: Asset[] = [];
    for (const x of ASSETS) {
      if (x === a) continue;
      const r = ctx.rank96.get(x);
      if (r !== undefined && r >= b2second) others.push(x);
    }
    if (others.length > 0 && ctx.fresh48) {
      const sig = sigmaN(xs, 96);
      if (sig === null || sig <= 0) return HOLD;
      const bz = ctx.m96 / (sig * Math.sqrt(96));
      if (bz < zReqB) return HOLD;
      let second: Asset | null = null;
      let secondVal = -Infinity;
      for (const x of ASSETS) {
        if (!others.includes(x)) continue;
        const v = ctx.rank96.get(x) ?? -Infinity;
        if (v > secondVal) {
          secondVal = v;
          second = x;
        }
      }
      basketSecond = second;
      s.entryRegime = regB;
      s.entryKind = "basket";
      basketPs = regB === "down" || regB === "mild_neg";
      if (basketPs) {
        s.stage = 1;
        return buyPct(a, 40);
      }
      s.stage = 2;
      return buyPct(a, 55);
    }
    return HOLD;
  }

  // 12. hold
  return HOLD;
}

// ---- main per-line processing ----

function processLine(line: string): Action {
  const msg = JSON.parse(line) as {
    asset: string;
    t: number;
    open: string;
    close: string;
  };
  const a = msg.asset as Asset;
  const s = st[a];
  if (s === undefined) return HOLD;
  const t = msg.t;
  curT = t;
  const open = BigInt(msg.open);
  const close = BigInt(msg.close);
  const openF = Number(open) / 1e12;
  const closeF = Number(close) / 1e12;

  // 1. step counter
  if (t !== lastT) {
    step += 1;
    lastT = t;
  }

  // 2. resolve pending for this asset (always cleared)
  const p = pending[a];
  pending[a] = null;
  if (p !== null && t === p.tDecided + STEP_MS) {
    if (p.side === "buy") {
      const q = ((p.amount * FEE_NUM) / FEE_DEN) * SCALE / open;
      if (q > 0n) {
        cash -= p.amount;
        if (s.qty === 0n) {
          s.entryPx = openF;
          s.peakPx = openF;
        } else {
          const oldQ = Number(s.qty);
          const newQ = Number(q);
          s.entryPx =
            ((s.entryPx ?? openF) * oldQ + openF * newQ) / (oldQ + newQ);
        }
        s.qty += q;
        trades += 1;
      }
    } else {
      s.qty -= p.amount;
      cash += (valueOf(p.amount, open) * FEE_NUM) / FEE_DEN;
      trades += 1;
      if (s.qty <= 0n) {
        s.qty = 0n;
        s.entryPx = null;
        s.peakPx = null;
      }
    }
  }

  // 3. latest close
  s.latest = close;
  s.closes.push(closeF);

  // 4. peak tracking
  if (s.qty > 0n && closeF > (s.peakPx ?? 0)) s.peakPx = closeF;

  // 5. entry-step bookkeeping on held transition
  const held = s.qty > 0n;
  if (held && !s.wasHeld) {
    entries += 1;
    s.entryStep = step;
  }
  s.wasHeld = held;

  // 6. equity
  const e = totalEquity();
  const eq = Number(e) / 1e12;
  if (eq > eqPeak) eqPeak = eq;

  // 7. guarantee sell
  if (guaranteeSellStep !== null && held && step >= guaranteeSellStep) {
    guaranteeSellStep = null;
    return sellAll(a);
  }

  // 8. equity lock
  if (step >= lockedUntil && eqPeak > 1.05 && eq < eqPeak * 0.99) {
    lockedUntil = step + 20;
    eqPeak = eq;
    if (held) return sellAll(a);
  }
  if (held && step < lockedUntil) return sellAll(a);

  // 9. features
  const xs = s.closes;
  const rank48 = rankMap(48);
  const rank96 = rankMap(96);
  const ctx: Ctx = {
    a,
    closeF,
    eq,
    e,
    m96: momentum(xs, 96),
    m48: momentum(xs, 48),
    m32: momentum(xs, 32),
    m16: momentum(xs, 16),
    rank48,
    rank96,
    top48: topOf(rank48),
    top96: topOf(rank96),
    b96: basketMom(96),
    fresh24: isFresh(xs, 24),
    fresh32: isFresh(xs, 32),
    fresh48: isFresh(xs, 48),
  };

  return held ? heldDecision(ctx) : notHeldDecision(ctx);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  const act = processLine(trimmed);
  process.stdout.write(JSON.stringify(act) + "\n");
});
