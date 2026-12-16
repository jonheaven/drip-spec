# Ðrip design notes

**Why one-way tabs (Spilman) and not two-way channels.**
- Two-way channels need revocation, so an old state can be punished, plus a watchtower to enforce it. That isn't practical on Dogecoin without segwit-style fixes for transaction malleability.
- A one-way tab needs neither. The payee always prefers the newest, highest state, so old states are harmless.
- For two directions of money (a casino's stakes and wins), use two tabs.

**Why the payer's key is checked last.** The script ends in `<payer> OP_CHECKSIG` on both branches, so the payer signs every spend. The payee branch adds `<payee> OP_CHECKSIGVERIFY`; the refund branch adds a CLTV height. This keeps the script at 79 bytes and makes both spends easy to read.

**Why both sides rebuild the update transaction.**
- The payer sends only `(amount, signature)`, never a transaction, and both sides derive the transaction from the tab terms. The payee never parses or signs anything the payer assembled.
- There's no room to slip in an extra output, a different fee or a different locktime.

**Why the fee is fixed for the tab's life.**
- A fee that changed per update would have to be negotiated with every payment.
- One fee, sized for the largest possible close at the agreed rate, keeps payments to a single number.
- Change below soft dust (0.01 DOGE) goes to the fee rather than creating a non-standard or penalised output.

**Why payout scripts are separate from signing keys.** Signing keys can be throwaway session keys that live in a browser, while the money always lands in the payer's and payee's real wallets. Losing a session key can't redirect funds.

**Why legacy SIGHASH_ALL, strict DER and low-S.** These are the standardness rules Dogecoin nodes enforce on relay; BIP66 strict DER is consensus. Anything else wouldn't relay.

**Known limit: funding malleability.**
- Legacy transaction ids cover scriptSigs, so a third party could in theory change a funding transaction's id before it confirms. That would void the tab's signatures.
- Ðrip waits for one confirmation before any payment. If malleation happens, both sides fall back to refunds after expiry. Standardness rules make it rare in practice.

**Casino: why gross totals.**
- Each tab only goes up, so stakes add to the stake tab and wins add to the prize tab; the player's net is the difference.
- Netting inside one tab would need states that go down, which one-way tabs can't protect.
- The cost is that a session's turnover is capped by its deposit. Rebase (v1.1) removes the cap.

**Casino: why stakes are signed before the roll.** A player who saw the outcome first could refuse to pay for losses. With the stake signed first, the worst a house can do by withholding an answer is keep one stake. That act is public, because revealing any later seed proves the withheld roll.
