# Ðrip v1 — payment tabs on Dogecoin L1

Status: draft, implemented (`wow/packages/wowweb/src/lib/drip/core.ts`). License: CC0.

A Ðrip tab is a one-way payment channel (a Spilman channel). A payer locks DOGE once. After that, every payment is a signature, with no transaction and no wait. The payee closes the tab with the latest signature whenever it likes. The payer gets everything back alone after the expiry height if the payee never closes.

## Script

```
OP_IF
  <payeePub> OP_CHECKSIGVERIFY
OP_ELSE
  <expiry> OP_CHECKLOCKTIMEVERIFY OP_DROP
OP_ENDIF
<payerPub> OP_CHECKSIG
```

- The tab is the P2SH of this redeem script.
- The keys are 33-byte compressed pubkeys, and they must differ.
- `expiry` is a block height (17 ≤ expiry < 500,000,000), minimally encoded.

**Spending paths**

- Close: `<payerSig> <payeeSig> OP_1 <redeem>`.
- Refund: `<payerSig> OP_0 <redeem>`, with nLockTime = expiry and sequence 0xfffffffe. It is valid once the tip is at or past `expiry`.

## Terms

| field | meaning |
|---|---|
| `payerPub`, `payeePub` | signing keys |
| `expiry` | refund height |
| `feeRateKoinuPerKb` | fee rate for closes, 1,000,000 to 100,000,000 |
| `payerPayout`, `payeePayout` | output scripts (P2PKH or P2SH) for change/refund and for the payee's amount |

The signing keys can be throwaway session keys, while the money always goes to the payout scripts.

## Update transaction

Both sides build the update transaction for a cumulative amount `A` from the tab alone:

- **Version and locktime:** version 1, locktime 0.
- **Input:** one input, the funding outpoint, with sequence 0xffffffff.
- **Output 0:** `payeePayout` with `A`, present if A > 0.
- **Output 1:** `payerPayout` with change `C = value − A − F`, present only if C ≥ 1,000,000 koinu (soft dust). Smaller change goes to the fee.
- **Fee:** `F` is fixed for the tab's life:
  - `F = max(100,000, ceil(maxCloseBytes × feeRate / 1000))`;
  - `maxCloseBytes` counts two 73-byte signatures and two 25-byte-script outputs.
- **Valid amounts:** `A` is 0 (a release) or between 1,000,000 and `value − F`.

A payment message carries only the amount and the payer's signature. The payee never accepts a transaction the payer built.

**Signatures**

- Legacy SIGHASH_ALL, with scriptCode = the redeem script.
- Strict DER (BIP 66), low-S, hashtype 0x01. Anything else is invalid.

Amounts only go up. The payee closes with the highest amount it holds; older signatures are worth less to it.

## Messages

- Off-chain statements are signed as 64-byte compact low-S ECDSA over `hashFields(domain, fields)`.
- `hashFields` is SHA-256 over length-prefixed fields: a 4-byte big-endian length, then the bytes. The domain string comes first. Integers are written as decimal text.

## Seed chain (fair randomness)

- **Commitment:** the house picks a secret `top` and publishes `seed 0 = sha256^N(top)` before any bet.
- **Reveal:** bet i reveals `seed i`, and `sha256(seed i) = seed i−1`.
- **Roll seed:** `sha256(hashFields("drip-roll-v1", [sessionId, i, game, seed i, clientSeed]))`, where `clientSeed` is 32 random bytes chosen by the player for that bet.
