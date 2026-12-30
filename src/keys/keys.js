// A key is one 32-byte secp256k1 secret: at once the private key and the BIP39
// entropy of its 24 words, with no HD path (satorilib's scheme, kept so a
// migrating neuron's words give the same keys and Base addresses; whether new
// neurons should use BIP32 paths is not decided). Its Base (EVM)
// address and transaction signatures. Design: docs/design/keys.md
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes, randomBytes } from '@noble/hashes/utils';
import { createBase58check } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { entropyToMnemonic, mnemonicToEntropy, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';

const N = secp256k1.CURVE.n;
export const STANDARD_PATH = "m/44'/60'/0'/0/0"; // MetaMask's first account
const toBig = (b) => BigInt('0x' + (bytesToHex(b) || '0'));

/** A valid secret (32 bytes, 1 ≤ k < n), or a throw. */
export function checkKey(k) {
  if (!(k instanceof Uint8Array) || k.length !== 32) throw new Error('key must be 32 bytes');
  const n = toBig(k);
  if (n < 1n || n >= N) throw new Error('key out of secp256k1 range');
  return k;
}

/** 32 random bytes with 1 ≤ k < n. */
export function generateSecret() {
  for (;;) {
    const k = randomBytes(32);
    const n = toBig(k);
    if (n >= 1n && n < N) return k;
  }
}

/** The 24 words of a secret (BIP39 English, the secret as the entropy). */
export const wordsOf = (secret) => entropyToMnemonic(checkKey(secret), wordlist);

/** 24 words → the secret. Tolerates case and extra whitespace. */
export function secretFromWords(words) {
  const norm = String(words).trim().toLowerCase().split(/\s+/).join(' ');
  const e = mnemonicToEntropy(norm, wordlist);
  if (e.length !== 32) throw new Error('expected 24 words');
  return checkKey(e);
}

/**
 * A wallet's words or key as typed or pasted: no punctuation, which neither has, and words in lower case with any list
 * numbers gone (a phone capitalizes and adds full stops). One word alone may be a key, whose case counts: kept as it is.
 */
export function cleanKeyText(text) {
  const t = String(text).replace(/[^0-9a-zA-Z\s]/g, ' ');
  return /\s/.test(t.trim()) ? t.toLowerCase().replace(/[^a-z\s]/g, ' ') : t;
}

/** 12 or 24 words the reader can say more about than "not 12 or 24 words": its message is the person's, said as it is. */
export class WordsError extends Error {}
/** What a caller of the reader says when it throws: the reader's own sentence about the words, else the caller's. */
export const readerError = (err, otherwise) => (err instanceof WordsError ? err : new Error(otherwise));

/** An address as a wallet shows it, Base's (0x) or Evrmore's (E): public, so never what opens the wallet. */
const ADDRESS = /^(0x[0-9a-fA-F]{40}|E[1-9A-HJ-NP-Za-km-z]{33})$/;

/** Throws a WordsError for a count of words that is not 12 or 24, or for 12 or 24 words with one no wallet uses, or that do not go together (their checksum). */
function checkWords(words) {
  const list = words.split(' ');
  if (list.length !== 12 && list.length !== 24) {
    if (list.length > 1) throw new WordsError(`That is ${list.length} words. It takes 12 or 24 words, or a private key.`);
    return;
  }
  const unknown = [...new Set(list.filter((w) => !wordlist.includes(w)))];
  if (unknown.length) {
    const [one, its] = unknown.length === 1 ? ['Not a word', 'its'] : ['Not words', 'their'];
    throw new WordsError(`${one} a wallet uses: ${unknown.map((w) => `“${w}”`).join(', ')}. Check ${its} spelling.`);
  }
  if (!validateMnemonic(words, wordlist)) throw new WordsError(`These ${list.length} words do not go together: one of them is likely another word.`);
}

/**
 * What Import takes: 24 words (the secret itself), 12 words (a standard wallet's, secretFrom12), or the private key (64
 * hex, 0x optional, as a Base wallet exports it; or a WIF). → { secret, words } (words: cleaned, or null for a key)
 */
export function keyFromText(text) {
  const t = cleanKeyText(text).trim();
  const h = /^(0x)?([0-9a-fA-F]{64})$/.exec(t);
  if (h) return { secret: checkKey(Uint8Array.from(h[2].match(/../g), (b) => parseInt(b, 16))), words: null };
  if (WIF.test(t)) return { secret: secretFromWif(t), words: null };
  if (ADDRESS.test(t)) throw new WordsError('That is a wallet address, the public one. It takes the wallet’s 12 or 24 words or its private key.');
  const words = t.toLowerCase().split(/\s+/).join(' ');
  checkWords(words);
  return { secret: words.split(' ').length === 12 ? secretFrom12(words) : secretFromWords(words), words };
}

/** keyFromText's secret alone. */
export const secretFromText = (text) => keyFromText(text).secret;

/** 12 words are too few to be a secret: the first account a standard wallet opens from them. */
function secretFrom12(words) {
  const seed = mnemonicToSeedSync(words);
  try {
    return checkKey(HDKey.fromMasterSeed(seed).derive(STANDARD_PATH).privateKey);
  } finally {
    seed.fill(0);
  }
}

/** A WIF (52 characters, K or L; 51, 5): the same 32 bytes in base58check, as a Dockerized Neuron's files give them. */
const WIF = /^[5KL][1-9A-HJ-NP-Za-km-z]{50,51}$/;
const wif = createBase58check(sha256);
function secretFromWif(text) {
  const b = wif.decode(text); // throws on a bad checksum
  if (b[0] !== 0x80 || !(b.length === 33 || (b.length === 34 && b[33] === 1))) throw new Error('Not a private key.');
  return checkKey(b.slice(1, 33));
}

/** The compressed public key, hex (66). */
export const publicKey = (secret) => bytesToHex(secp256k1.getPublicKey(checkKey(secret), true));

/** The private key as a Base wallet imports it: 0x and 64 hex. */
export const privateKeyHex = (secret) => `0x${bytesToHex(checkKey(secret))}`;

/**
 * The Base (EVM) address of a public key (hex, compressed or not), EIP-55
 * checksummed: satorilib's `ethAddress`, `Account.from_key(entropy)` on the
 * same secret (wallet/ethereum/wallet.py:114-121).
 */
export function evmAddress(pubkeyHex) {
  const pub = secp256k1.ProjectivePoint.fromHex(String(pubkeyHex).toLowerCase()).toRawBytes(false);
  const hex = bytesToHex(keccak_256(pub.slice(1)).slice(-20));
  const sum = bytesToHex(keccak_256(utf8ToBytes(hex)));
  return '0x' + [...hex].map((c, i) => (parseInt(sum[i], 16) >= 8 ? c.toUpperCase() : c)).join('');
}

/** An ECDSA signature over a 32-byte digest (an EVM transaction hash), as viem's `sign`: RFC 6979, low-S. */
export function signDigest(secret, digest) {
  if (!(digest instanceof Uint8Array) || digest.length !== 32) throw new Error('digest must be 32 bytes');
  const { r, s, recovery } = secp256k1.sign(digest, checkKey(secret), { lowS: true });
  const h32 = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  return { r: h32(r), s: h32(s), yParity: recovery, v: recovery ? 28n : 27n };
}
