import * as bitcoin from 'bitcoinjs-lib';
import * as secp from '@noble/secp256k1';
import { describe, expect, it } from 'vitest';

import {
  DOGE_REGTEST,
  DripError,
  SOFT_DUST_KOINU,
  SeedChain,
  closeTx,
  cosignPayment,
  findTabOutputs,
  hashFields,
  maxCloseBytes,
  p2pkhScriptForPub,
  payoutScriptForAddress,
  wifToPriv,
  pubFromPriv,
  refundTx,
  rollSeed,
  seedFollows,
  sha256,
  signMessageHash,
  signPayment,
  spendsTab,
  tabAddress,
  tabCapacityKoinu,
  tabFeeKoinu,
  tabOutputScript,
  tabRedeemScript,
  toHex,
  updateSplit,
  updateTx,
  verifyCosign,
  verifyMessageHash,
  verifyPayment,
  type Tab,
  type TabTerms,
} from './core';

function encodeWif(priv: Uint8Array, version: number, compressed: boolean): string {
  const body = Buffer.concat([Buffer.from([version]), Buffer.from(priv), compressed ? Buffer.from([1]) : Buffer.alloc(0)]);
  const check = sha256(sha256(body)).subarray(0, 4);
  const raw = Buffer.concat([body, Buffer.from(check)]);
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + raw.toString('hex'));
  let out = '';
  while (n > 0n) {
    out = A[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of raw) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

const key = (b: number) => Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? b : i === 0 ? 0x11 : 0));
const payerPriv = key(1);
const payeePriv = key(2);
const otherPriv = key(3);
const payerPub = toHex(pubFromPriv(payerPriv));
const payeePub = toHex(pubFromPriv(payeePriv));

const payerPayout = toHex(p2pkhScriptForPub(payerPub));
const payeePayout = toHex(p2pkhScriptForPub(payeePub));
const terms: TabTerms = { v: 1, payerPub, payeePub, expiry: 5_900_000, feeRateKoinuPerKb: 1_000_000, payerPayout, payeePayout };
const tab: Tab = { ...terms, fundingTxid: 'ab'.repeat(32), fundingVout: 1, valueKoinu: 50 * 100_000_000 };

describe('tab script', () => {
  it('is the documented template', () => {
    const r = toHex(tabRedeemScript(terms));
    // OP_IF <payee> OP_CHECKSIGVERIFY OP_ELSE <expiry> CLTV DROP OP_ENDIF <payer> OP_CHECKSIG
    const expiryLe = '03' + toHex(bitcoin.script.number.encode(5_900_000));
    expect(r).toBe('63' + '21' + payeePub + 'ad' + '67' + expiryLe.slice(0) + 'b175' + '68' + '21' + payerPub + 'ac');
    expect(tabRedeemScript(terms).length).toBe(79);
  });

  it('pays a P2SH address and is found in a funding tx', () => {
    expect(tabAddress(terms, DOGE_REGTEST).startsWith('2')).toBe(true);
    const fund = new bitcoin.Transaction();
    fund.addInput(new Uint8Array(32), 0);
    fund.addOutput(new Uint8Array([0x6a]), 0n as never);
    fund.addOutput(tabOutputScript(terms), 7n as never);
    expect(findTabOutputs(fund.toHex(), terms)).toEqual([{ vout: 1, valueKoinu: 7 }]);
  });

  it('rejects bad terms', () => {
    expect(() => tabRedeemScript({ ...terms, payeePub: payerPub })).toThrow(DripError);
    expect(() => tabRedeemScript({ ...terms, expiry: 600_000_000 })).toThrow(/height/);
    expect(() => tabRedeemScript({ ...terms, feeRateKoinuPerKb: 999 })).toThrow(/fee rate/);
    expect(() => tabRedeemScript({ ...terms, payerPub: '04' + payerPub.slice(2) })).toThrow();
    expect(() => tabRedeemScript({ ...terms, payeePayout: '6a' })).toThrow(/P2PKH or P2SH/);
  });

  it('pays change and refunds to the payout scripts, not the signing keys', () => {
    const p2sh = 'a914' + '77'.repeat(20) + '87';
    const t2: Tab = { ...tab, payerPayout: p2sh };
    expect(toHex(updateTx(t2, 100_000_000).outs[1]!.script)).toBe(p2sh);
    expect(toHex(bitcoin.Transaction.fromHex(refundTx(t2, payerPriv).hex).outs[0]!.script)).toBe(p2sh);
  });

  it('reads addresses and compressed WIFs', () => {
    const addr = bitcoin.payments.p2pkh({ pubkey: Buffer.from(payeePub, 'hex'), network: DOGE_REGTEST }).address!;
    expect(payoutScriptForAddress(addr, DOGE_REGTEST)).toBe(payeePayout);
    expect(() => payoutScriptForAddress(addr)).toThrow(/network/);
    const wif = encodeWif(payerPriv, 0xef, true);
    expect(toHex(wifToPriv(wif, DOGE_REGTEST))).toBe(toHex(payerPriv));
    expect(() => wifToPriv(encodeWif(payerPriv, 0xef, false), DOGE_REGTEST)).toThrow(/compressed/);
    expect(() => wifToPriv(wif)).toThrow(/network/);
  });
});

describe('amounts and fees', () => {
  it('charges one fixed fee sized for the largest close', () => {
    expect(maxCloseBytes(terms)).toBeGreaterThan(300);
    expect(tabFeeKoinu(terms)).toBe(Math.ceil(maxCloseBytes(terms) * 1_000_000 / 1000));
    expect(tabCapacityKoinu(tab)).toBe(tab.valueKoinu - tabFeeKoinu(terms));
  });

  it('splits payee / payer / fee and folds soft-dust change into the fee', () => {
    const fee = tabFeeKoinu(terms);
    expect(updateSplit(tab, 0)).toEqual({ payeeKoinu: 0, payerKoinu: tab.valueKoinu - fee, feeKoinu: fee });
    expect(updateSplit(tab, SOFT_DUST_KOINU)).toEqual({
      payeeKoinu: SOFT_DUST_KOINU,
      payerKoinu: tab.valueKoinu - fee - SOFT_DUST_KOINU,
      feeKoinu: fee,
    });
    const cap = tabCapacityKoinu(tab);
    const nearFull = cap - 5;
    expect(updateSplit(tab, nearFull)).toEqual({ payeeKoinu: nearFull, payerKoinu: 0, feeKoinu: fee + 5 });
    expect(updateSplit(tab, cap).payerKoinu).toBe(0);
  });

  it('refuses dust, over-capacity and non-integer amounts', () => {
    expect(() => updateSplit(tab, SOFT_DUST_KOINU - 1)).toThrow(/0.01/);
    expect(() => updateSplit(tab, tabCapacityKoinu(tab) + 1)).toThrow(/more than/);
    expect(() => updateSplit(tab, 1.5)).toThrow(/whole/);
    expect(() => updateSplit(tab, -1)).toThrow(/whole/);
  });

  it('builds the same transaction every time, from the tab alone', () => {
    const a = updateTx(tab, 123_456_789).toHex();
    const b = updateTx({ ...tab }, 123_456_789).toHex();
    expect(a).toBe(b);
    const tx = updateTx(tab, 123_456_789);
    expect(tx.ins[0]!.index).toBe(1);
    expect(toHex(Uint8Array.from(tx.ins[0]!.hash).reverse())).toBe(tab.fundingTxid);
    expect(tx.outs.map((o) => Number(o.value))).toEqual([123_456_789, tab.valueKoinu - 123_456_789 - tabFeeKoinu(terms)]);
    expect(tx.locktime).toBe(0);
  });
});

describe('payments', () => {
  it('verifies exactly the signed amount, from the payer only', () => {
    const sig = signPayment(tab, 200_000_000, payerPriv);
    expect(verifyPayment(tab, 200_000_000, sig)).toBe(true);
    expect(verifyPayment(tab, 200_000_001, sig)).toBe(false);
    expect(verifyPayment(tab, 199_999_999, sig)).toBe(false);
    expect(verifyPayment({ ...tab, fundingVout: 0 }, 200_000_000, sig)).toBe(false);
    expect(verifyPayment({ ...tab, valueKoinu: tab.valueKoinu + 1 }, 200_000_000, sig)).toBe(false);
    expect(verifyCosign(tab, 200_000_000, sig)).toBe(false);
    expect(() => signPayment(tab, 200_000_000, otherPriv)).toThrow(/payer/);
  });

  it('rejects tampered, high-S and wrong-hashtype signatures', () => {
    const sig = signPayment(tab, 300_000_000, payerPriv);
    const flipped = sig.slice(0, 20) + (sig[20] === '0' ? '1' : '0') + sig.slice(21);
    expect(verifyPayment(tab, 300_000_000, flipped)).toBe(false);
    expect(verifyPayment(tab, 300_000_000, sig.slice(0, -2) + '81')).toBe(false);
    expect(verifyPayment(tab, 300_000_000, 'zz')).toBe(false);
    // High-S twin of a valid signature: valid ECDSA, but non-standard on Dogecoin.
    const der = Buffer.from(sig.slice(0, -2), 'hex');
    const rLen = der[3]!;
    const s = BigInt('0x' + der.subarray(6 + rLen).toString('hex'));
    const n = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
    const hiS = (n - s).toString(16).padStart(64, '0');
    const r = der.subarray(4, 4 + rLen);
    const sBytes = Buffer.from(hiS, 'hex');
    const sEnc = sBytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), sBytes]) : sBytes;
    const hiDer = Buffer.concat([Buffer.from([0x30, r.length + sEnc.length + 4, 0x02, r.length]), r, Buffer.from([0x02, sEnc.length]), sEnc]);
    expect(verifyPayment(tab, 300_000_000, hiDer.toString('hex') + '01')).toBe(false);
  });

  it('closes with both signatures in the documented order', () => {
    const amount = 1_000_000_000;
    const ps = signPayment(tab, amount, payerPriv);
    const rs = cosignPayment(tab, amount, payeePriv);
    expect(verifyCosign(tab, amount, rs)).toBe(true);
    const { hex, txid } = closeTx(tab, amount, ps, rs);
    const tx = bitcoin.Transaction.fromHex(hex);
    expect(tx.getId()).toBe(txid);
    const chunks = bitcoin.script.decompile(tx.ins[0]!.script)!;
    expect(toHex(chunks[0] as Uint8Array)).toBe(ps);
    expect(toHex(chunks[1] as Uint8Array)).toBe(rs);
    expect(chunks[2]).toBe(bitcoin.opcodes.OP_TRUE);
    expect(toHex(chunks[3] as Uint8Array)).toBe(toHex(tabRedeemScript(terms)));
    expect(tx.byteLength()).toBeLessThanOrEqual(maxCloseBytes(terms));
    expect(spendsTab(hex, tab)).toBe(true);
    expect(() => closeTx(tab, amount + 1, ps, rs)).toThrow(/payer/);
    expect(() => closeTx(tab, amount, ps, ps)).toThrow(/payee/);
  });

  it('refunds after expiry with the CLTV branch', () => {
    const { hex, feeKoinu } = refundTx(tab, payerPriv);
    const tx = bitcoin.Transaction.fromHex(hex);
    expect(tx.locktime).toBe(terms.expiry);
    expect(tx.ins[0]!.sequence).toBe(0xfffffffe);
    expect(Number(tx.outs[0]!.value)).toBe(tab.valueKoinu - feeKoinu);
    const chunks = bitcoin.script.decompile(tx.ins[0]!.script)!;
    expect(chunks).toHaveLength(3);
    expect(chunks[1]).toBe(bitcoin.opcodes.OP_FALSE);
    expect(() => refundTx(tab, payeePriv)).toThrow(/payer/);
  });
});

describe('messages', () => {
  it('separates domains and field boundaries', () => {
    const a = toHex(hashFields('d', ['ab', 'c']));
    expect(a).not.toBe(toHex(hashFields('d', ['a', 'bc'])));
    expect(a).not.toBe(toHex(hashFields('e', ['ab', 'c'])));
    expect(toHex(hashFields('d', [5]))).toBe(toHex(hashFields('d', ['5'])));
    expect(() => hashFields('d', [1.5])).toThrow();
  });

  it('signs and verifies compact message signatures', () => {
    const h = hashFields('drip-test', ['x', 1]);
    const sig = signMessageHash(h, payerPriv);
    expect(verifyMessageHash(h, sig, payerPub)).toBe(true);
    expect(verifyMessageHash(h, sig, payeePub)).toBe(false);
    expect(verifyMessageHash(hashFields('drip-test', ['x', 2]), sig, payerPub)).toBe(false);
  });
});

describe('seed chain', () => {
  it('matches a naive chain and links every step', () => {
    const top = sha256(new TextEncoder().encode('top'));
    const n = 1500;
    const chain = new SeedChain(top, n, 128);
    const naive: string[] = [];
    let s = top;
    for (let i = n; i >= 0; i--) {
      naive[i] = toHex(s);
      s = sha256(s);
    }
    for (const i of [0, 1, 2, 127, 128, 129, 700, 1499, 1500]) expect(chain.seed(i)).toBe(naive[i]);
    for (let i = 1; i <= 50; i++) expect(seedFollows(chain.seed(i - 1), chain.seed(i))).toBe(true);
    expect(seedFollows(chain.seed(1), chain.seed(1))).toBe(false);
    expect(chain.commitment).toBe(naive[0]);
    expect(() => chain.seed(n + 1)).toThrow();
  });

  it('roll seeds bind every input', () => {
    const base = { sessionId: 's1', index: 1, game: 'dice', houseSeed: 'aa'.repeat(32), clientSeed: 'bb'.repeat(32) };
    const r = rollSeed(base);
    expect(r).toMatch(/^[0-9a-f]{64}$/);
    for (const change of [{ index: 2 }, { game: 'slots' }, { sessionId: 's2' }, { houseSeed: 'ab'.repeat(32) }, { clientSeed: 'bc'.repeat(32) }]) {
      expect(rollSeed({ ...base, ...change })).not.toBe(r);
    }
  });

  it('random chains work', () => {
    const { chain, top } = SeedChain.random(10);
    expect(top).toMatch(/^[0-9a-f]{64}$/);
    expect(seedFollows(chain.seed(0), chain.seed(1))).toBe(true);
    expect(secp.utils.isValidSecretKey(Buffer.from(top, 'hex'))).toBe(true);
  });
});
