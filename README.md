# ProofBeforeSize

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/nonicon/ProofBeforeSize/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/nonicon/ProofBeforeSize/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the make.fun pump.fun bonding-curve replay
(`pumpfun-replay`, ranked by net PnL). Paper money only; no real funds are traded.

## Idea

A coin earns size only after it has already proved broad, recent demand. Most bonding-curve
coins are bundled launches that get dumped within minutes, and buying strength indiscriminately
pays the curve fee twice for the privilege. ProofBeforeSize therefore scouts only coins that
survived their launch minutes and then showed violent, broad inflow, and it adds size only
into a gain that is already showing.

## Entry

A coin may be scouted when all of the following hold on its recent tape:

- At least 150 slots old, with real SOL reserves between 5 and 65.
- Net inflow of at least 2.5 SOL over the last 10 slots, accelerating into the newer half.
- At least eight distinct buying wallets, and no single wallet above 35% of buy flow:
  breadth is the signal, one whale is a warning.
- Price up between 15% and 60% inside the window and still near its recent high
  (confirmed climb), or a deeper curve that fell 25-55% below its longer high and is
  turning up again (survivor pullback).
- The creator has not already sold, and sell flow is not overwhelming buy flow.

The scout buy is reserve-weighted: it asks for 0.4 SOL and the harness cap of 1% of real
reserves sizes most buys, so deeper curves automatically receive more size. Each coin is
entered at most once.

## Adds and exits

Adds are deliberately rare. A position may add only while its close value is at least 65%
above cost, the price has stepped up from the last add, and net flow is still arriving;
adds escalate toward a large target stake, so a genuine runner compounds while a false
start costs only the scout.

Exits are mechanical:

- Hard stop when close value falls 20% below cost.
- Trailing stop once a gain is real: exit 16% below peak value (14% for large multiples).
- Partial harvest of 35% at three times cost, and 65% near curve completion.
- Flow-fade and creator-sell exits for weakening positions.
- Time limits that recycle dead positions, relaxed near completion so a completing curve
  is ridden to its final reserves.

## Guardrails and risk

Total exposure is capped below the 10 SOL starting capital, at most four main positions
are open at once, and one position slot stays free for guardrail probes: small 0.012 SOL
round trips on liquid curves, paced against elapsed block time, keep the run above the
20-coin round-trip minimum even if few main entries fire.

## Layout

- `main.ts` - entrypoint; wires the strategy to the replay protocol.
- `strategy.ts` - the strategy itself, with every parameter in one place.
- `vendor/makefun-bot.ts` - the kit SDK shim, copied unchanged.

The bot is deterministic: no clock, no randomness, no network, no environment reads.
Every decision is a pure function of the protocol messages it receives.

## Licence

MIT. See `LICENSE`.
