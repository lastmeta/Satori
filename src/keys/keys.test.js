import { describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { privateKeyToAccount, sign } from 'viem/accounts';
import {
  generateSecret, cleanKeyText, secretFromWords, secretFromText, keyFromText, WordsError, wordsOf, publicKey, evmAddress, signDigest, privateKeyHex,
} from './keys.js';

vi.setConfig({ testTimeout: 60_000 }); // shared box; noble builds tables on first use

const fx = JSON.parse(readFileSync(new URL('../../test/fixtures/alias-parity.json', import.meta.url)));
const hex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

describe('one secret: its words, public key and Base address, as satorilib makes them', () => {
  for (const v of fx.vectors) {
    test(v.label, () => {
      const s = hex(v.entropyHex);
      expect(wordsOf(s)).toBe(v.words);
      expect(secretFromWords(v.words)).toEqual(s);
      expect(publicKey(s)).toBe(v.pubkey);
      expect(evmAddress(v.pubkey)).toBe(v.ethAddress); // satorilib's ethAddress, Account.from_key(entropy)
      expect(evmAddress(publicKey(s))).toBe(privateKeyToAccount(`0x${v.entropyHex}`).address);
      expect(privateKeyHex(s)).toBe(`0x${v.entropyHex}`); // what a Base wallet's "Import account" takes
    });
  }
  test('words tolerate case and extra whitespace', () => {
    const v = fx.vectors[0];
    expect(secretFromWords(`  ${v.words.toUpperCase().replace(/ /g, '  \n')} `)).toEqual(hex(v.entropyHex));
  });
  test('rejects a bad checksum, 12 words, and words whose key is out of range', () => {
    const w = fx.vectors[0].words.split(' ');
    expect(() => secretFromWords([...w.slice(0, 23), w[0] === 'abandon' ? 'zoo' : 'abandon'].join(' '))).toThrow();
    expect(() => secretFromWords(w.slice(0, 12).join(' '))).toThrow();
    expect(() => secretFromWords(`${'abandon '.repeat(23)}art`)).toThrow(/range/); // valid words, key 0
  });
});

describe('Import: the 24 words or the private key', () => {
  test('what is typed or pasted: words lower case, no punctuation or list numbers; a key keeps its case', () => {
    expect(cleanKeyText('Test, test. "TEST"')).toBe('test  test   test ');
    expect(cleanKeyText('1. apple\n2) Banana').split(/\s+/).filter(Boolean)).toEqual(['apple', 'banana']);
    expect(cleanKeyText('apple,banana').trim().split(/\s+/)).toEqual(['apple', 'banana']);
    expect(cleanKeyText('Kxf5UwBV').trim()).toBe('Kxf5UwBV');
    expect(cleanKeyText('"0xAB12."').trim()).toBe('0xAB12');
    const words = 'test test test test test test test test test test test junk';
    expect(evmAddress(publicKey(secretFromText('Test, test, test, test, test, test, test, test, test, test, test, Junk.')))).toBe(evmAddress(publicKey(secretFromText(words))));
  });
  test("12 words open a standard wallet's first account, the same one MetaMask shows", () => {
    const words = 'test test test test test test test test test test test junk'; // the public test phrase: its address is well known
    expect(evmAddress(publicKey(secretFromText(`  ${words.toUpperCase().replace(/ /g, ' \n')} `)))).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    expect(() => secretFromText('test test test test test test test test test test test test')).toThrow(); // its checksum
    expect(() => secretFromText('test test test test test test test test test test test')).toThrow(); // 11
  });
  test('either form gives the same secret; the key with or without 0x, any case, spaces around', () => {
    const v = fx.vectors[0];
    for (const t of [v.words, `0x${v.entropyHex}`, ` ${v.entropyHex.toUpperCase()} \n`]) expect(secretFromText(t)).toEqual(hex(v.entropyHex));
  });
  test('an address is named as one', () => {
    for (const t of ['0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', ` E${'b'.repeat(33)}\n`]) expect(() => keyFromText(t)).toThrow(/That is a wallet address, the public one/);
  });
  test('refuses what is neither, and a key out of range', () => {
    expect(() => secretFromText(`0x${'ab'.repeat(31)}`)).toThrow();
    expect(() => secretFromText('not words')).toThrow();
    // a WIF, compressed and not: the secret 1
    const one = Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? 1 : 0));
    for (const t of ['KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn', '5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAnchuDf']) expect(secretFromText(` ${t}\n`)).toEqual(one);
    expect(() => secretFromText('KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWo')).toThrow(); // its checksum
    expect(() => secretFromText(`0x${'00'.repeat(32)}`)).toThrow(/range/);
  });
});

describe('12 or 24 words the reader can say more about than that they are not', () => {
  const w = fx.vectors[0].words.split(' ');
  const said = (words) => {
    try {
      keyFromText(words.join(' '));
    } catch (err) {
      return err instanceof WordsError ? err.message : 'today\'s';
    }
    return 'taken';
  };
  test('words no wallet uses are named, each once, in the order typed; any other count of words is said', () => {
    expect(said([...w.slice(0, 23), 'Became.'])).toBe('Not a word a wallet uses: “became”. Check its spelling.');
    expect(said(['wrold', ...w.slice(1, 22), 'became', 'wrold'])).toBe('Not words a wallet uses: “wrold”, “became”. Check their spelling.');
    expect(said([...w.slice(0, 11), 'became'])).toBe('Not a word a wallet uses: “became”. Check its spelling.');
    for (const n of [11, 13, 23]) expect(said([...w.slice(0, n - 1), 'became'])).toBe(`That is ${n} words. It takes 12 or 24 words, or a private key.`);
    expect(said(['became'])).toBe('today\'s');
  });
  test('real words that do not go together: one of them is likely another word', () => {
    const swapped = [w[1], w[0], ...w.slice(2)];
    expect(said(swapped)).toBe('These 24 words do not go together: one of them is likely another word.');
    expect(said(Array(12).fill('test'))).toBe('These 12 words do not go together: one of them is likely another word.');
    expect(said(w)).toBe('taken');
  });
});

describe('keygen', () => {
  test('32 bytes in [1, n), 24 words round trip', () => {
    for (let i = 0; i < 10; i++) {
      const s = generateSecret();
      expect(s.length).toBe(32);
      const k = BigInt('0x' + Buffer.from(s).toString('hex'));
      expect(k > 0n && k < N).toBe(true);
      expect(wordsOf(s).split(' ')).toHaveLength(24);
      expect(secretFromWords(wordsOf(s))).toEqual(s);
    }
  });
  test('rejects out-of-range keys', () => {
    expect(() => publicKey(new Uint8Array(32))).toThrow();
    expect(() => wordsOf(hex(N.toString(16)))).toThrow();
    expect(() => publicKey(new Uint8Array(31).fill(1))).toThrow();
  });
});

describe('Base (EVM)', () => {
  test('an uncompressed or malformed public key', () => {
    const v = fx.vectors[0];
    expect(() => evmAddress('02' + '00'.repeat(32))).toThrow();
    expect(() => evmAddress('nope')).toThrow();
    expect(evmAddress(v.pubkey.toUpperCase())).toBe(v.ethAddress);
  });
  test('signDigest is viem\'s sign over the same 32 bytes (RFC 6979, low-S)', async () => {
    const v = fx.vectors[1];
    const hash = `0x${'ab'.repeat(32)}`;
    const ours = signDigest(hex(v.entropyHex), hex('ab'.repeat(32)));
    const theirs = await sign({ hash, privateKey: `0x${v.entropyHex}` });
    expect(ours).toEqual({ r: theirs.r, s: theirs.s, yParity: theirs.yParity, v: theirs.v });
    expect(() => signDigest(hex(v.entropyHex), new Uint8Array(31))).toThrow();
  });
});
