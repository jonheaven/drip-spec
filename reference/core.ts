/**
 * Ðrip v1 — one-way payment tabs (Spilman channels) on Dogecoin L1.
 *
 * A payer locks DOGE in a P2SH "tab" that the payer and payee can spend together, or the payer
 * alone after a block height. Paying is signing: each payment is the payer's signature on a
 * transaction that gives the payee a larger cumulative amount. The payee keeps the latest one and
 * closes the tab by adding their own signature. No transaction per payment, no custody.
 *
 * Redeem script:
 *
 *   OP_IF
 *     <payeePub> OP_CHECKSIGVERIFY
 *   OP_ELSE
 *     <expiry> OP_CHECKLOCKTIMEVERIFY OP_DROP
 *   OP_ENDIF
 *   <payerPub> OP_CHECKSIG
 *
 * Close scriptSig:  <payerSig> <payeeSig> OP_TRUE <redeem>
 * Refund scriptSig: <payerSig> OP_FALSE <redeem>, nLockTime = expiry, sequence 0xfffffffe
 *
 * Every update transaction is rebuilt by both sides from the tab and the amount alone, so a
 * payment message is just (amount, signature): nobody ever signs or accepts a transaction the
 * other side assembled. Legacy SIGHASH_ALL, scriptCode = redeem script.
 *
 * Pure: no network, no wallet, no DOM. Shared by Wow, the payee servers and the tests.
 * Spec: spec.md in this repository (jonheaven/drip-spec).
 */
import * as bitcoin from 'bitcoinjs-lib';
import * as secp from '@noble/secp256k1';

export const DRIP_VERSION = 1;

/** 0.001 DOGE: outputs below this are non-standard. */
export const HARD_DUST_KOINU = 100_000;
/** 0.01 DOGE: outputs below this need a fee penalty, so Ðrip never makes them. */
export const SOFT_DUST_KOINU = 1_000_000;
/** 0.01 DOGE per kB: the inclusion floor miners use. Tabs may not go lower. */
export const MIN_FEE_RATE_KOINU_PER_KB = 1_000_000;
/** Refuse absurd rates (a typo would burn the tab into fees). */
export const MAX_FEE_RATE_KOINU_PER_KB = 100_000_000;
/** Heights only; values at or above this are unix times in nLockTime. */
const LOCKTIME_THRESHOLD = 500_000_000;
const SIGHASH_ALL = 0x01;
const REFUND_SEQUENCE = 0xfffffffe;
const FINAL_SEQUENCE = 0xffffffff;
/** Strict-DER low-S signature + hashtype is at most 72 bytes; budget 73. */
const MAX_SIG_BYTES = 73;

export const DOGE_MAINNET: bitcoin.Network = {
  messagePrefix: '\x19Dogecoin Signed Message:\n',
  bech32: 'doge',
  bip32: { public: 0x02facafd, private: 0x02fac398 },
  pubKeyHash: 0x1e,
  scriptHash: 0x16,
  wif: 0x9e,
};

export const DOGE_REGTEST: bitcoin.Network = {
  messagePrefix: '\x19Dogecoin Signed Message:\n',
  bech32: 'dcrt',
  bip32: { public: 0x043587cf, private: 0x04358394 },
  pubKeyHash: 0x6f,
  scriptHash: 0xc4,
  wif: 0xef,
};

// ── bytes ───────────────────────────────────────────────────────────────────

export function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string, label = 'hex', bytes?: number): Uint8Array {
  const h = String(hex ?? '').trim().toLowerCase().replace(/^0x/, '');
  if (h.length % 2 !== 0 || !/^[0-9a-f]*$/.test(h)) throw new DripError(`${label} is not hex.`);
  if (bytes != null && h.length !== bytes * 2) throw new DripError(`${label} must be ${bytes} bytes.`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export const sha256 = (m: Uint8Array): Uint8Array => new Uint8Array(bitcoin.crypto.sha256(m));
const hash160 = (m: Uint8Array): Uint8Array => new Uint8Array(bitcoin.crypto.hash160(m));

function hmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array {
  let k = key.length > 64 ? sha256(key) : key;
  const block = new Uint8Array(64);
  block.set(k);
  k = block;
  const ipad = k.map((x) => x ^ 0x36);
  const opad = k.map((x) => x ^ 0x5c);
  return sha256(concat(opad, sha256(concat(ipad, msg))));
}

// noble v3 needs sync hashes for deterministic (RFC 6979) signing.
const secpHashes = secp.hashes as { sha256?: unknown; hmacSha256?: unknown };
if (!secpHashes.sha256) secpHashes.sha256 = sha256;
if (!secpHashes.hmacSha256) secpHashes.hmacSha256 = hmacSha256;

export class DripError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DripError';
  }
}

// ── keys ────────────────────────────────────────────────────────────────────

export function pubFromPriv(priv: Uint8Array): Uint8Array {
  return secp.getPublicKey(priv, true);
}

function assertPub(hex: string, label: string): Uint8Array {
  const pub = fromHex(hex, label, 33);
  if (pub[0] !== 0x02 && pub[0] !== 0x03) throw new DripError(`${label} must be a compressed public key.`);
  try {
    secp.Point.fromBytes(pub);
  } catch {
    throw new DripError(`${label} is not a valid public key.`);
  }
  return pub;
}

export function p2pkhScriptForPub(pubHex: string): Uint8Array {
  return bitcoin.script.compile([
    bitcoin.opcodes.OP_DUP,
    bitcoin.opcodes.OP_HASH160,
    hash160(fromHex(pubHex, 'pubkey', 33)),
    bitcoin.opcodes.OP_EQUALVERIFY,
    bitcoin.opcodes.OP_CHECKSIG,
  ]);
}

export function addressForPub(pubHex: string, network: bitcoin.Network = DOGE_MAINNET): string {
  return bitcoin.payments.p2pkh({ pubkey: fromHex(pubHex, 'pubkey', 33), network }).address!;
}

// ── DER signatures (BIP 66, low-S) ──────────────────────────────────────────

const CURVE_N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

function intBytes(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.subarray(i);
  return v[0]! & 0x80 ? concat(Uint8Array.of(0), v) : v;
}

function derFromCompact(sig64: Uint8Array): Uint8Array {
  const r = intBytes(sig64.subarray(0, 32));
  const s = intBytes(sig64.subarray(32, 64));
  return concat(Uint8Array.of(0x30, r.length + s.length + 4, 0x02, r.length), r, Uint8Array.of(0x02, s.length), s);
}

/** Strict DER (BIP 66) to 64-byte compact. Throws on anything non-canonical. */
function compactFromDer(der: Uint8Array): Uint8Array {
  const bad = () => new DripError('Signature is not strict DER.');
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) throw bad();
  const lenR = der[3]!;
  if (der[2] !== 0x02 || lenR === 0 || 5 + lenR >= der.length) throw bad();
  const lenS = der[5 + lenR]!;
  if (der[4 + lenR] !== 0x02 || lenS === 0 || lenR + lenS + 6 !== der.length) throw bad();
  const r = der.subarray(4, 4 + lenR);
  const s = der.subarray(6 + lenR);
  for (const v of [r, s]) {
    if (v[0]! & 0x80) throw bad();
    if (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) throw bad();
    if (v.length > 33 || (v.length === 33 && v[0] !== 0)) throw bad();
  }
  const out = new Uint8Array(64);
  const rr = r.length === 33 ? r.subarray(1) : r;
  const ss = s.length === 33 ? s.subarray(1) : s;
  out.set(rr, 32 - rr.length);
  out.set(ss, 64 - ss.length);
  return out;
}

function isLowS(sig64: Uint8Array): boolean {
  const s = BigInt(`0x${toHex(sig64.subarray(32))}`);
  return s > 0n && s <= CURVE_N / 2n;
}

/** Transaction signature: strict DER, low-S, then SIGHASH_ALL. */
function signTxHash(hash: Uint8Array, priv: Uint8Array): Uint8Array {
  const sig = secp.sign(hash, priv, { lowS: true, prehash: false });
  return concat(derFromCompact(sig), Uint8Array.of(SIGHASH_ALL));
}

function verifyTxSig(hash: Uint8Array, sigWithType: Uint8Array, pub: Uint8Array): boolean {
  if (sigWithType.length < 9 || sigWithType[sigWithType.length - 1] !== SIGHASH_ALL) return false;
  let compact: Uint8Array;
  try {
    compact = compactFromDer(sigWithType.subarray(0, -1));
  } catch {
    return false;
  }
  if (!isLowS(compact)) return false;
  try {
    return secp.verify(compact, hash, pub, { prehash: false, lowS: true });
  } catch {
    return false;
  }
}

/** Legacy SIGHASH_ALL signature (DER + hashtype) for input `index` of `tx` with `scriptCode`. */
export function signLegacyInput(tx: bitcoin.Transaction, index: number, scriptCode: Uint8Array, priv: Uint8Array): Uint8Array {
  return signTxHash(new Uint8Array(tx.hashForSignature(index, scriptCode, SIGHASH_ALL)), priv);
}

// ── tabs ────────────────────────────────────────────────────────────────────

/** What both sides agree before any DOGE moves. */
export type TabTerms = {
  v: 1;
  /** Compressed pubkey (hex) of the side that locks DOGE and signs payments. */
  payerPub: string;
  /** Compressed pubkey (hex) of the side that receives and closes. */
  payeePub: string;
  /** Block height after which the payer alone can take the tab back. */
  expiry: number;
  /** Fee rate for the close (koinu per 1000 bytes), paid by the payer. */
  feeRateKoinuPerKb: number;
  /** Output script (hex, P2PKH or P2SH) the payer's change and refund go to. */
  payerPayout: string;
  /** Output script (hex, P2PKH or P2SH) the payee's amount goes to. */
  payeePayout: string;
};

/** A funded tab: the terms plus the outpoint that locks them. */
export type Tab = TabTerms & {
  fundingTxid: string;
  fundingVout: number;
  valueKoinu: number;
};

/** Standard P2PKH (25 bytes) or P2SH (23 bytes) output script, as hex. */
export function assertPayoutScript(hex: string, label = 'Payout script'): Uint8Array {
  const b = fromHex(hex, label);
  const p2pkh = b.length === 25 && b[0] === 0x76 && b[1] === 0xa9 && b[2] === 0x14 && b[23] === 0x88 && b[24] === 0xac;
  const p2sh = b.length === 23 && b[0] === 0xa9 && b[1] === 0x14 && b[22] === 0x87;
  if (!p2pkh && !p2sh) throw new DripError(`${label} must be a P2PKH or P2SH output.`);
  return b;
}

export function payoutScriptForAddress(address: string, network: bitcoin.Network = DOGE_MAINNET): string {
  let script: Uint8Array;
  try {
    script = new Uint8Array(bitcoin.address.toOutputScript(String(address ?? '').trim(), network));
  } catch {
    throw new DripError('That is not an address on this network.');
  }
  return toHex(assertPayoutScript(toHex(script), 'Address'));
}

export function assertTerms(t: TabTerms): void {
  if (!t || t.v !== 1) throw new DripError('Unknown tab version.');
  assertPayoutScript(t.payerPayout, 'Payer payout');
  assertPayoutScript(t.payeePayout, 'Payee payout');
  const payer = assertPub(t.payerPub, 'Payer key');
  const payee = assertPub(t.payeePub, 'Payee key');
  if (bytesEqual(payer, payee)) throw new DripError('Payer and payee must be different keys.');
  if (!Number.isSafeInteger(t.expiry) || t.expiry < 17 || t.expiry >= LOCKTIME_THRESHOLD) {
    throw new DripError('Tab expiry must be a block height.');
  }
  if (
    !Number.isSafeInteger(t.feeRateKoinuPerKb) ||
    t.feeRateKoinuPerKb < MIN_FEE_RATE_KOINU_PER_KB ||
    t.feeRateKoinuPerKb > MAX_FEE_RATE_KOINU_PER_KB
  ) {
    throw new DripError('Tab fee rate is out of range.');
  }
}

export function assertTab(t: Tab): void {
  assertTerms(t);
  fromHex(t.fundingTxid, 'Funding txid', 32);
  if (!Number.isInteger(t.fundingVout) || t.fundingVout < 0 || t.fundingVout > 0xffff) throw new DripError('Bad funding vout.');
  if (!Number.isSafeInteger(t.valueKoinu) || t.valueKoinu <= 0) throw new DripError('Bad tab value.');
}

export function tabRedeemScript(t: TabTerms): Uint8Array {
  assertTerms(t);
  const O = bitcoin.opcodes;
  return bitcoin.script.compile([
    O.OP_IF,
    fromHex(t.payeePub),
    O.OP_CHECKSIGVERIFY,
    O.OP_ELSE,
    bitcoin.script.number.encode(t.expiry),
    O.OP_CHECKLOCKTIMEVERIFY,
    O.OP_DROP,
    O.OP_ENDIF,
    fromHex(t.payerPub),
    O.OP_CHECKSIG,
  ]);
}

export function tabOutputScript(t: TabTerms): Uint8Array {
  return bitcoin.script.compile([bitcoin.opcodes.OP_HASH160, hash160(tabRedeemScript(t)), bitcoin.opcodes.OP_EQUAL]);
}

export function tabAddress(t: TabTerms, network: bitcoin.Network = DOGE_MAINNET): string {
  return bitcoin.payments.p2sh({ redeem: { output: tabRedeemScript(t) }, network }).address!;
}

/** Outputs of `txHex` that fund this tab (pay its P2SH script). */
export function findTabOutputs(txHex: string, t: TabTerms): Array<{ vout: number; valueKoinu: number }> {
  const want = tabOutputScript(t);
  const tx = bitcoin.Transaction.fromHex(txHex);
  const out: Array<{ vout: number; valueKoinu: number }> = [];
  tx.outs.forEach((o, vout) => {
    if (bytesEqual(new Uint8Array(o.script), want)) out.push({ vout, valueKoinu: Number(o.value) });
  });
  return out;
}

const varIntLen = (n: number) => (n < 0xfd ? 1 : n <= 0xffff ? 3 : 5);

/** Largest close: both signatures at their max size and both outputs present (P2PKH-sized). */
export function maxCloseBytes(t: TabTerms): number {
  const redeem = tabRedeemScript(t);
  const redeemPush = (redeem.length <= 75 ? 1 : 2) + redeem.length;
  const scriptSig = 2 * (1 + MAX_SIG_BYTES) + 1 + redeemPush;
  const input = 32 + 4 + varIntLen(scriptSig) + scriptSig + 4;
  const p2pkhOut = 8 + 1 + 25;
  return 4 + 1 + input + 1 + 2 * p2pkhOut + 4;
}

/** The fee every update and close pays: fixed for the life of the tab. */
export function tabFeeKoinu(t: TabTerms): number {
  return Math.max(HARD_DUST_KOINU, Math.ceil((maxCloseBytes(t) * t.feeRateKoinuPerKb) / 1000));
}

/** Most the payee can ever be paid from this tab. */
export function tabCapacityKoinu(t: Tab): number {
  return t.valueKoinu - tabFeeKoinu(t);
}

/** Payee amounts a tab update may carry: 0 (a release) or soft-dust to capacity. */
export function assertAmount(t: Tab, amountKoinu: number): void {
  if (!Number.isSafeInteger(amountKoinu) || amountKoinu < 0) throw new DripError('Amount must be whole koinu.');
  const cap = tabCapacityKoinu(t);
  if (amountKoinu === 0) {
    if (cap < SOFT_DUST_KOINU) throw new DripError('This tab is too small to release.');
    return;
  }
  if (amountKoinu < SOFT_DUST_KOINU) throw new DripError('A tab payment must total at least 0.01 DOGE.');
  if (amountKoinu > cap) throw new DripError('That is more than this tab holds.');
}

export type UpdateSplit = { payeeKoinu: number; payerKoinu: number; feeKoinu: number };

/** Who gets what when the tab closes at `amountKoinu`. Change under soft dust goes to the fee. */
export function updateSplit(t: Tab, amountKoinu: number): UpdateSplit {
  assertAmount(t, amountKoinu);
  const fee = tabFeeKoinu(t);
  const change = t.valueKoinu - amountKoinu - fee;
  const payerKoinu = change >= SOFT_DUST_KOINU ? change : 0;
  return { payeeKoinu: amountKoinu, payerKoinu, feeKoinu: t.valueKoinu - amountKoinu - payerKoinu };
}

/** The unsigned close for `amountKoinu`, built the same way by both sides. */
export function updateTx(t: Tab, amountKoinu: number): bitcoin.Transaction {
  assertTab(t);
  const split = updateSplit(t, amountKoinu);
  const tx = new bitcoin.Transaction();
  tx.version = 1;
  tx.locktime = 0;
  tx.addInput(fromHex(t.fundingTxid, 'Funding txid', 32).reverse(), t.fundingVout, FINAL_SEQUENCE);
  if (split.payeeKoinu > 0) tx.addOutput(fromHex(t.payeePayout), BigInt(split.payeeKoinu) as never);
  if (split.payerKoinu > 0) tx.addOutput(fromHex(t.payerPayout), BigInt(split.payerKoinu) as never);
  return tx;
}

function updateSighash(t: Tab, amountKoinu: number): Uint8Array {
  return new Uint8Array(updateTx(t, amountKoinu).hashForSignature(0, tabRedeemScript(t), SIGHASH_ALL));
}

/** Payer: sign "the payee may now take `amountKoinu`". Returns hex (DER + SIGHASH_ALL). */
export function signPayment(t: Tab, amountKoinu: number, payerPriv: Uint8Array): string {
  if (!bytesEqual(pubFromPriv(payerPriv), fromHex(t.payerPub))) throw new DripError('That key is not this tab\'s payer.');
  return toHex(signTxHash(updateSighash(t, amountKoinu), payerPriv));
}

/** Payee: is this a valid payment of exactly `amountKoinu` on this tab? */
export function verifyPayment(t: Tab, amountKoinu: number, payerSigHex: string): boolean {
  try {
    return verifyTxSig(updateSighash(t, amountKoinu), fromHex(payerSigHex, 'signature'), fromHex(t.payerPub));
  } catch {
    return false;
  }
}

/** Payee: counter-sign the payment they will close with. */
export function cosignPayment(t: Tab, amountKoinu: number, payeePriv: Uint8Array): string {
  if (!bytesEqual(pubFromPriv(payeePriv), fromHex(t.payeePub))) throw new DripError('That key is not this tab\'s payee.');
  return toHex(signTxHash(updateSighash(t, amountKoinu), payeePriv));
}

export function verifyCosign(t: Tab, amountKoinu: number, payeeSigHex: string): boolean {
  try {
    return verifyTxSig(updateSighash(t, amountKoinu), fromHex(payeeSigHex, 'signature'), fromHex(t.payeePub));
  } catch {
    return false;
  }
}

/** The broadcastable close. Checks both signatures first. */
export function closeTx(t: Tab, amountKoinu: number, payerSigHex: string, payeeSigHex: string): { hex: string; txid: string } {
  if (!verifyPayment(t, amountKoinu, payerSigHex)) throw new DripError('The payer signature does not verify.');
  if (!verifyCosign(t, amountKoinu, payeeSigHex)) throw new DripError('The payee signature does not verify.');
  const tx = updateTx(t, amountKoinu);
  tx.setInputScript(
    0,
    bitcoin.script.compile([
      fromHex(payerSigHex),
      fromHex(payeeSigHex),
      bitcoin.opcodes.OP_TRUE,
      tabRedeemScript(t),
    ]),
  );
  return { hex: tx.toHex(), txid: tx.getId() };
}

/**
 * Payer, after `expiry`: take the whole tab back. Valid for a block at height > expiry, so a node
 * accepts it once the tip reaches `expiry`. Can be signed in advance and kept.
 */
export function refundTx(t: Tab, payerPriv: Uint8Array): { hex: string; txid: string; feeKoinu: number } {
  assertTab(t);
  if (!bytesEqual(pubFromPriv(payerPriv), fromHex(t.payerPub))) throw new DripError('That key is not this tab\'s payer.');
  const redeem = tabRedeemScript(t);
  const redeemPush = (redeem.length <= 75 ? 1 : 2) + redeem.length;
  const scriptSig = 1 + MAX_SIG_BYTES + 1 + redeemPush;
  const bytes = 4 + 1 + (32 + 4 + varIntLen(scriptSig) + scriptSig + 4) + 1 + 34 + 4;
  const fee = Math.max(HARD_DUST_KOINU, Math.ceil((bytes * t.feeRateKoinuPerKb) / 1000));
  const out = t.valueKoinu - fee;
  if (out < SOFT_DUST_KOINU) throw new DripError('This tab is too small to refund.');
  const tx = new bitcoin.Transaction();
  tx.version = 1;
  tx.locktime = t.expiry;
  tx.addInput(fromHex(t.fundingTxid, 'Funding txid', 32).reverse(), t.fundingVout, REFUND_SEQUENCE);
  tx.addOutput(fromHex(t.payerPayout), BigInt(out) as never);
  const sig = signTxHash(new Uint8Array(tx.hashForSignature(0, redeem, SIGHASH_ALL)), payerPriv);
  tx.setInputScript(0, bitcoin.script.compile([sig, bitcoin.opcodes.OP_FALSE, redeem]));
  return { hex: tx.toHex(), txid: tx.getId(), feeKoinu: fee };
}

/** Does `txHex` spend this tab's funding outpoint? */
export function spendsTab(txHex: string, t: Tab): boolean {
  const tx = bitcoin.Transaction.fromHex(txHex);
  return tx.ins.some((i) => toHex(Uint8Array.from(i.hash).reverse()) === t.fundingTxid.toLowerCase() && i.index === t.fundingVout);
}

// ── plain wallet payments (the payee's own coins) ──────────────────────────

export type CoinIn = { txid: string; vout: number; valueKoinu: number };
export type CoinOut = { script: string; valueKoinu: number };

const P2PKH_INPUT_MAX = 32 + 4 + 1 + (1 + MAX_SIG_BYTES + 1 + 33) + 4;

/** Fee for a P2PKH-input payment with these outputs (plus a change output when `withChange`). */
export function paymentFeeKoinu(inputs: number, outputs: CoinOut[], withChange: boolean, feeRateKoinuPerKb: number): number {
  let bytes = 4 + varIntLen(inputs) + inputs * P2PKH_INPUT_MAX + varIntLen(outputs.length + 1) + 4;
  for (const o of outputs) bytes += 8 + varIntLen(o.script.length / 2) + o.script.length / 2;
  if (withChange) bytes += 34;
  return Math.max(HARD_DUST_KOINU, Math.ceil((bytes * feeRateKoinuPerKb) / 1000));
}

/**
 * Spend P2PKH coins of `priv` (compressed key) to `outputs`, change to the same key. Change under
 * soft dust goes to the fee. Every output must be at least soft dust. Throws when funds fall short.
 */
export function buildP2pkhPayment(o: {
  inputs: CoinIn[];
  outputs: CoinOut[];
  priv: Uint8Array;
  feeRateKoinuPerKb: number;
}): { hex: string; txid: string; feeKoinu: number; changeKoinu: number; changeVout: number | null } {
  if (!o.inputs.length) throw new DripError('No coins to spend.');
  for (const out of o.outputs) {
    assertPayoutOrTab(out.script);
    if (!Number.isSafeInteger(out.valueKoinu) || out.valueKoinu < SOFT_DUST_KOINU) throw new DripError('Payment outputs must be at least 0.01 DOGE.');
  }
  const pub = pubFromPriv(o.priv);
  const own = p2pkhScriptForPub(toHex(pub));
  const sumIn = o.inputs.reduce((n, c) => n + c.valueKoinu, 0);
  const sumOut = o.outputs.reduce((n, c) => n + c.valueKoinu, 0);
  let fee = paymentFeeKoinu(o.inputs.length, o.outputs, true, o.feeRateKoinuPerKb);
  let change = sumIn - sumOut - fee;
  if (change < SOFT_DUST_KOINU) {
    fee = paymentFeeKoinu(o.inputs.length, o.outputs, false, o.feeRateKoinuPerKb);
    if (sumIn - sumOut < fee) throw new DripError('Not enough DOGE in the house wallet.');
    change = 0;
    fee = sumIn - sumOut;
  }
  const tx = new bitcoin.Transaction();
  tx.version = 1;
  for (const c of o.inputs) tx.addInput(fromHex(c.txid, 'txid', 32).reverse(), c.vout, FINAL_SEQUENCE);
  for (const out of o.outputs) tx.addOutput(fromHex(out.script), BigInt(out.valueKoinu) as never);
  let changeVout: number | null = null;
  if (change > 0) {
    changeVout = tx.outs.length;
    tx.addOutput(own, BigInt(change) as never);
  }
  o.inputs.forEach((_, i) => {
    tx.setInputScript(i, bitcoin.script.compile([signLegacyInput(tx, i, own, o.priv), pub]));
  });
  return { hex: tx.toHex(), txid: tx.getId(), feeKoinu: fee, changeKoinu: change, changeVout };
}

function assertPayoutOrTab(hex: string): void {
  assertPayoutScript(hex, 'Output script');
}

/** Txid of a raw transaction. */
export function txidOf(hex: string): string {
  return bitcoin.Transaction.fromHex(hex).getId();
}

/** Outpoints a raw transaction spends, as `txid:vout`. */
export function inputsOf(hex: string): string[] {
  return bitcoin.Transaction.fromHex(hex).ins.map((i) => `${toHex(Uint8Array.from(i.hash).reverse())}:${i.index}`);
}

// ── messages ────────────────────────────────────────────────────────────────

export type Field = string | number | bigint | Uint8Array;

/** Domain-separated hash of length-prefixed fields; numbers as decimal text. */
export function hashFields(domain: string, fields: Field[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const f of [domain, ...fields]) {
    const b =
      f instanceof Uint8Array
        ? f
        : typeof f === 'string'
          ? enc.encode(f)
          : enc.encode(typeof f === 'bigint' ? f.toString(10) : (() => {
              if (!Number.isSafeInteger(f)) throw new DripError('Message numbers must be safe integers.');
              return f.toString(10);
            })());
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, b.length);
    parts.push(len, b);
  }
  return sha256(concat(...parts));
}

/** Compact (64-byte, low-S) signature over a message hash. */
export function signMessageHash(hash: Uint8Array, priv: Uint8Array): string {
  return toHex(secp.sign(hash, priv, { lowS: true, prehash: false }));
}

export function verifyMessageHash(hash: Uint8Array, sigHex: string, pubHex: string): boolean {
  try {
    const sig = fromHex(sigHex, 'signature', 64);
    if (!isLowS(sig)) return false;
    return secp.verify(sig, hash, fromHex(pubHex, 'pubkey', 33), { prehash: false, lowS: true });
  } catch {
    return false;
  }
}

// ── provably fair seeds ─────────────────────────────────────────────────────

/**
 * A hash chain of house seeds. The house publishes seed 0 (the commitment) before any bet; bet i
 * reveals seed i, and sha256(seed i) == seed i-1. Revealing seed j also reveals every earlier
 * seed, so the house cannot skip or change a past roll, and cannot know a future one's client
 * seed when it commits.
 */
export class SeedChain {
  readonly length: number;
  private readonly checkpoints = new Map<number, Uint8Array>();
  private readonly step: number;

  /** `top` is seed `length`, the private end of the chain. */
  constructor(top: Uint8Array, length: number, step = 512) {
    if (top.length !== 32) throw new DripError('Seed chain top must be 32 bytes.');
    if (!Number.isSafeInteger(length) || length < 1 || length > 10_000_000) throw new DripError('Bad seed chain length.');
    this.length = length;
    this.step = Math.max(1, step);
    let s = top;
    for (let i = length; i >= 0; i--) {
      if (i % this.step === 0 || i === length) this.checkpoints.set(i, s);
      if (i > 0) s = sha256(s);
    }
  }

  static random(length: number): { chain: SeedChain; top: string } {
    const top = secp.utils.randomSecretKey();
    return { chain: new SeedChain(top, length), top: toHex(top) };
  }

  /** Seed i (0 = the public commitment). */
  seed(i: number): string {
    if (!Number.isSafeInteger(i) || i < 0 || i > this.length) throw new DripError('Seed index out of range.');
    let from = Math.min(this.length, Math.ceil(i / this.step) * this.step);
    while (!this.checkpoints.has(from)) from++;
    let s = this.checkpoints.get(from)!;
    for (let k = from; k > i; k--) s = sha256(s);
    return toHex(s);
  }

  get commitment(): string {
    return this.seed(0);
  }
}

/** Is `seedHex` the seed that follows `prevHex` in a chain? */
export function seedFollows(prevHex: string, seedHex: string): boolean {
  try {
    return bytesEqual(sha256(fromHex(seedHex, 'seed', 32)), fromHex(prevHex, 'seed', 32));
  } catch {
    return false;
  }
}

/** The roll seed games read: binds the session, the bet, the house seed and the player's seed. */
export function rollSeed(o: { sessionId: string; index: number; game: string; houseSeed: string; clientSeed: string }): string {
  return toHex(
    hashFields('drip-roll-v1', [o.sessionId, o.index, o.game, fromHex(o.houseSeed, 'house seed', 32), fromHex(o.clientSeed, 'client seed', 32)]),
  );
}

/** 32 random bytes (hex), e.g. a client seed. */
export function randomSeedHex(): string {
  return toHex(secp.utils.randomSecretKey());
}

export function privFromHex(hex: string): Uint8Array {
  const k = fromHex(hex, 'private key', 32);
  if (!secp.utils.isValidSecretKey(k)) throw new DripError('Invalid private key.');
  return k;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58checkDecode(str: string): Uint8Array {
  let n = 0n;
  for (const c of str) {
    const v = B58.indexOf(c);
    if (v < 0) throw new DripError('Not base58.');
    n = n * 58n + BigInt(v);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let lead = 0;
  while (lead < str.length && str[lead] === '1') lead++;
  const raw = concat(new Uint8Array(lead), n === 0n ? new Uint8Array() : fromHex(hex));
  if (raw.length < 5) throw new DripError('Base58 payload too short.');
  const body = raw.subarray(0, -4);
  const check = sha256(sha256(body)).subarray(0, 4);
  if (!bytesEqual(check, raw.subarray(-4))) throw new DripError('Bad base58 checksum.');
  return body;
}

/**
 * Private key from a WIF. Ðrip pays change and refunds to P2PKH(compressed pubkey), so it only
 * accepts compressed-key WIFs: an uncompressed wallet would never see those outputs.
 */
export function wifToPriv(wif: string, network: bitcoin.Network = DOGE_MAINNET): Uint8Array {
  const body = base58checkDecode(String(wif ?? '').trim());
  if (body[0] !== network.wif) throw new DripError('That key is for another network.');
  if (body.length !== 34 || body[33] !== 0x01) throw new DripError('Ðrip needs a compressed-key wallet.');
  const k = body.slice(1, 33);
  if (!secp.utils.isValidSecretKey(k)) throw new DripError('Invalid private key.');
  return k;
}
