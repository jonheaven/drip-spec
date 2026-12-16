# Ðrip casino sessions v1

Status: draft, implemented (`dogecoin.games/src/lib/drip`, house `dogecoin.games/src/server/drip-house`). License: CC0.

A session is two Ðrip tabs. There is one wait (both tabs confirmed); after that every bet settles in one HTTP round trip.

- **Stake tab:** player → house. The player's deposit. Every bet raises the stake total by its stake.
- **Prize tab:** house → player. Funded by the house at `min(maxPrize, prizeMult × deposit)` plus the tab fee. Every win raises the prize total by its payout.

The player's net is `prizeTotal − stakeTotal`. Cashing out pays `deposit − F_stake − stakeTotal` (when that is at least soft dust) plus `prizeTotal`.

## Open

1. **Terms.** The player makes a session key and asks for terms. The house signs `hashFields("drip-casino-terms-v1", [canonicalJSON(terms)])`. The terms carry:
   - both tabs, with payouts to the player's wallet address;
   - the deposit and the prize tab value;
   - the seed commitment, stake limits, `maxBets`, and `lastBetHeight` (before the stake expiry).
   The prize tab expires at least 144 blocks after the stake tab.
2. **Deposit.** The client checks the terms (`termsProblem`), then the player's wallet pays the deposit to the stake tab address.
3. **Prize tab.** The house sees the deposit and funds the prize tab. It never funds before seeing the deposit.
4. **Ready.** Bets start once both tabs have at least `confs` confirmations. The client checks this independently (a public UTXO API) and against the raw prize funding transaction, whose txid proves its outputs.
5. **Release cosign.** The client cosigns a prize release (total 0) at once, so the house can always recover its prize capital.

## Bet i

**The player sends:**

- `index = i`, `game`, `params` (`u:<bp>` / `o:<bp>` for dice, `h` / `t` for flip, `x:<hundredths>` for limbo, `line` for slots and wheel) and `stakeKoinu`;
- `stakeTotal = previous + stake`, with `stakeSig` (the stake tab payment for that total);
- `prizeTotalBefore`, with `prizeCosign` (the player's signature on the prize tab update at that total);
- `clientSeed`, and `betSig` over all of it (`drip-casino-bet-v1`).

**The house refuses unless every one of these holds:**

- The session is open and the tip is below `lastBetHeight`.
- The index is the next one.
- The stake is within limits, and the stake total is exact and fits the tab.
- The IOU verifies, the prize total is current and the cosign verifies.
- The bet signature verifies.
- `prizeTotal + maxPayout(stake) ≤ prize capacity`.

**The house answers** with:

- `houseSeed = seed i`, the outcome and the payout;
- the new `prizeTotal`;
- `prizeSig` (its payment on the prize tab for the new total, only when payout > 0);
- `resultSig` (`drip-casino-result-v1`).

The house writes the bet and the result to disk (synchronous) before it replies. The same bet sent again gets the same stored answer.

**The client** checks everything before it shows the outcome:

- the seed links to the chain;
- the result signature;
- it recomputes the roll and the payout;
- the prize total adds up, and the prize IOU verifies.

Any mismatch halts the session. The player keeps the last good prize IOU and can close the prize tab alone. After a win the client cosigns the new prize total straight away.

**Ordering and retries:**

- The client saves each bet before sending it and re-sends it byte for byte after any failure.
- It never sends bet i+1 before bet i is answered, so a house that withholds a result can cost the player at most that one stake.
- Revealing any later seed proves the withheld roll.

## Games (integer koinu)

**Dice**

- `roll = unbiasedMod(rollSeed, 10000)`.
- Under wins when roll < t; over wins when roll > t. t runs from 1000 to 9000.
- `mult4 = round(99,000,000 / winBuckets)`, where winBuckets is t for under and 9999 − t for over.
- `payout = floor(stake × mult4 / 10000)`.
- Return to player is 98.995–99.005% at every target.

**Slots**

- Three reels from `extractRandomIndices(rollSeed, 3, 8, mapping 2)`.
- Only triples pay: seven 200, diamond 120, bar 80, bell 40, grapes 20, orange 16, lemon 10, cherry 6.
- Return to player is 96.09%.

**Flip** (`h` or `t`)

- `side = unbiasedMod(rollSeed, 2)`: 0 is heads, 1 is tails.
- A matching side pays `floor(stake × 19800 / 10000)` (1.98×).
- Return to player is exactly 99%.

**Limbo** (`x:<t>`, t in hundredths from 110 to 10000, so 1.10× to 100×)

- `u = unbiasedMod(rollSeed, 1,000,000)`, and `result = floor(99,000,000 / (u + 1))` in hundredths.
- The bet wins when result ≥ t and pays `floor(stake × t / 100)`.
- That makes the win chance `floor(99,000,000 / t) / 1,000,000`, about 0.99 / (t / 100), and the return to player between 98.99% and 99%.

**Wheel** (`line`)

- `sector = unbiasedMod(rollSeed, 12)`.
- The sectors pay, ×10,000: `[0, 15000, 0, 20000, 0, 30000, 0, 53800, 0, 0, 0, 0]`.
- The payout is `floor(stake × mult4 / 10000)`.
- Return to player is exactly 99%.

Games are added only alongside a new release of this document. The house lists the games it plays in `GET /info` as `games`, and refuses any other.

## Close

**Player cash-out.** The client sends a cosign of the latest prize total, plus a stake release (total 0) if no bets were made. The house then:

- closes the stake tab at the highest stake total, adding its signature;
- closes the prize tab at the highest cosigned total.

**House-initiated closes.** The house closes on its own when the session is idle (default 30 min) or reaches `lastBetHeight`.

**Make-whole.** If the house closes the prize tab below the highest total it signed (the player never cosigned the last win), it pays the difference to the player's wallet in a separate transaction. It does this only after its own close confirms. If the player closed the prize tab themselves, nothing more is owed.

**Fallbacks:**

- The player can always close the prize tab alone using the latest house IOU.
- After the stake expiry the player can refund the stake tab alone.
- After the prize expiry the house refunds a prize tab the player never countersigned, then pays any winnings owed.

## Limits of v1

- Turnover per session is capped by the deposit, because stakes only add up. Cash out and open again for more. A cooperative rebase (spend both tabs into fresh ones at zero confirmations) is planned for v1.1.
- One house process per database (lock file).
- Third-party malleation of a funding transaction before it confirms invalidates that session's signatures. The player then refunds after expiry and the house refunds after prize expiry. Dogecoin standardness rules make this rare.
