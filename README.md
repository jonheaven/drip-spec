# Ðrip

> Pay by the second on Dogecoin. One deposit, then every payment is a signature.

Ðrip is a payment-tab protocol for Dogecoin L1. A payer locks DOGE once in a small script, and from then on every payment is an off-chain signature that the payee can cash on chain whenever it likes. There's no new token, no sidechain, no bridge and nothing new needed from miners. It uses only legacy P2SH, `OP_CHECKLOCKTIMEVERIFY` and strict-DER signatures, all valid on Dogecoin today.

- **[spec.md](spec.md):** the tab itself: script, update transactions, fees and dust, refunds, signed messages and the seed chain.
- **[casino.md](casino.md):** instant casino sessions built on two tabs (stake and prize), with provably fair rolls, as run on [dogecoin.games](https://dogecoin.games/?section=instant).
- **[DESIGN.md](DESIGN.md):** why each rule is the way it is, and what we rejected.
- **[reference/](reference/):** reference implementation (TypeScript) and its tests.

License: CC0. Drafted by the dogecoin.games / doginals.lol team. Issues and pull requests are welcome.

## Why

Dogecoin blocks come about once a minute. That's quick for payments, but slow for anything you do many times a minute: a dice roll, a slot spin, a message, an API call by an AI agent, or a song streamed by the second. Ðrip moves the many small payments off chain and keeps the money on chain:

- **Non-custodial.** The payee can only take what the payer signed. The payer can take everything back alone after the expiry height.
- **Instant.** A payment is one signature and one HTTP round trip.
- **Cheap.** Two on-chain transactions per tab (open and close), however many payments happen in between.
- **Plain Dogecoin.** Any node validates it, and any wallet can fund it (it's just a P2SH address).

## How a tab works

```
OP_IF <payee> OP_CHECKSIGVERIFY OP_ELSE <expiry> OP_CHECKLOCKTIMEVERIFY OP_DROP OP_ENDIF <payer> OP_CHECKSIG
```

1. **Open.** The payer funds the P2SH address. Wait one confirmation.
2. **Pay.** For each payment, the payer signs the close transaction for the new cumulative total. Totals only go up, and both sides build the same transaction from the tab and the amount alone.
3. **Close.** The payee adds its signature to the latest one and broadcasts it, whenever it wants.
4. **Refund.** If the payee never closes, the payer takes everything back alone once the tip reaches `expiry`.

## Status

v1 runs on dogecoin.games as Ðrip Instant, with dice, slots, flip, limbo and wheel. The mainnet house opens to players once its bankroll is funded. The reference implementation passes an end-to-end suite on Dogecoin regtest that covers:

- 2,000 spins;
- forged, replayed and over-limit bets;
- a house that lies about seeds, outcomes and IOUs;
- client and house crashes;
- idle closes with make-whole payments, expiry closes, and refunds by either side.

Planned for v1.1: cooperative rebase, which spends both tabs into fresh ones at zero confirmations so a session's turnover is no longer capped by its deposit.
