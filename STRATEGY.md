# Strategy — BTC Ledger v4

The bot trades one position at a time across ETH, SOL, and RAY over a
288-step (72-hour) window, aiming to finish with the most BTC after
fees while keeping the worst equity drawdown shallow. All decisions
are deterministic and based only on candle closes seen so far.

## Regime classification

The market is classified into four regimes from the basket (the three
assets together): `up`, `mild_pos`, `mild_neg`, and `down`. The
classifier combines basket drift since the start of the window with
48- and 96-step basket momentum. Every entry gate, position size,
bank threshold, trail width, and stop distance is conditional on the
regime at entry time.

## Entries

- **Dip entries (mild_pos / down):** the 96-step leader is bought on
  a pullback inside its trend — short-term momentum must be slightly
  negative but not falling hard — rather than at a local peak.
- **Strength entries (up):** in a strong basket uptrend the leader is
  bought with momentum already positive, with a larger size.
- **Proof gates:** the leader must beat the basket by a regime spread,
  pass a volatility-normalized z-score test on 96-step momentum, and
  stay near its 48-step high. Gates tighten after failed entries and
  late in the window, and the number of entries is capped unless the
  signal is exceptional.
- **Basket breadth:** when two assets confirm strength together, the
  leader is bought first and the second leader is queued as a
  follow-up leg.
- **Late shot:** late in the window, a fresh 48-step leader with a
  confirmed z-score and non-negative short momentum is taken with a
  dedicated take-profit rule.
- **Probe scale-up:** entries in weak regimes start as probes; they
  only scale up after proving a gain at a fresh 24-step high, and a
  quick adverse move exits them with a cooldown.
- **Guarantee:** if nothing has traded by step 255, a small position
  in the calmest asset (lowest 16-step volatility) is taken and sold
  the next step, so the window never ends completely idle.

## Position management

- **Banked ride:** once a position reaches its regime bank threshold,
  a fraction is sold and the remainder rides with a much tighter
  trailing stop.
- **Fast-pop profit lock:** an explosive pop in the first few steps
  after entry is banked or taken earlier than a gradual climb (late
  shots take profit at +2% within 3 steps instead of +3%; up-regime
  entries bank at +3% within 5 steps instead of +6%), and re-entry
  is locked after a banked up-regime exit or a late-shot take-profit.
  A gradual ride is left undisturbed.
- **Trails and stops:** the trailing stop narrows as unrealized gains
  grow; regime hard stops, a 48-step momentum exit, and a rotation
  exit toward a stronger leader protect the downside.
- **Scale-ups:** stage-3 and stage-4 adds require fresh 24-step highs
  and regime-specific gain thresholds.
- **Equity lock:** if equity falls 1% from a peak above +5%, the
  position is closed and entries pause; late in the window, equity
  at or above 1.04 is banked outright.

## Validation

Coordinator validation on 477 disjoint historical 72-hour windows,
fee-aware, versus v3: P(top-3 proxy) 243/477 = 0.5094 (up 18/82,
mild 11/143, down 214/252), down median 0.99744, DD95 4.59%, dev
score 1.0283. The v3 comparison: P 0.449, down median 0.99718, DD95
6.09%, dev 1.0256. Confirmation: split-half gains in both halves;
2,862 overlapping windows mild 66/872 vs v3-basis 58/872.
