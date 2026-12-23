import { describe, expect, test } from 'vitest';
import { bytesToHex } from '@noble/hashes/utils';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { keysFromWallet, keysFromWords, aliasPath, nostrPath } from './derive.js';
import { generateSecret, secretFromWords, keyFromText, wordsOf } from './keys.js';

describe('derived keys', () => {
  test('the Nostr key is NIP-06 (its test vectors)', () => {
    expect(keysFromWords('leader monkey parrot ring guide accident before fence cannon height naive bean').nostr)
      .toBe('7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a');
    expect(keysFromWords('what bleak badge arrange retreat wolf trade produce cricket blur garlic valid proud rude strong choose busy staff weather area salt hollow arm fade').nostr)
      .toBe('c15d739894c81a2fcfd3a2df85a0d2c0dbc47a280d092799f144d73d7ae78add');
  });

  test('the paths: the alias fully hardened, the Nostr key NIP-06; another index another key', () => {
    expect([aliasPath(), nostrPath(), aliasPath(2)]).toEqual(["m/44'/60'/1'/0'/0'", "m/44'/1237'/0'/0/0", "m/44'/60'/1'/0'/2'"]);
    const w = generateSecret();
    const [a, b] = [keysFromWallet(w), keysFromWallet(w, 1)];
    expect(bytesToHex(a.alias)).not.toBe(bytesToHex(b.alias));
    expect(a.nostr).not.toBe(b.nostr);
  });

  test('a wallet in the app: the same from its words or its key, on any device; never the wallet itself', () => {
    const w = generateSecret();
    const a = keysFromWallet(w);
    const again = keysFromWallet(secretFromWords(wordsOf(w)));
    expect([bytesToHex(again.alias), again.nostr]).toEqual([bytesToHex(a.alias), a.nostr]);
    expect(a.alias).toHaveLength(32);
    expect(bytesToHex(a.alias)).not.toBe(bytesToHex(w));
    expect(a.nostr).not.toBe(bytesToHex(a.alias));
  });
});

// The vector the phone app's tests hold too (SatoriGO, src/services/satoriPage/derivedKeys.test.ts): the app makes these
// two keys itself for a connected wallet (satori_derivedKeys, src/keys/connect.js), so a change on either side gives
// people other keys than the ones they have. The private key is the first account of BIP-39's test words ("abandon"
// eleven times, "about"), published and worthless.
test('the pair the Satori GO phone app gives for a private key is the one made here for it', () => {
  const PRIVATE_KEY = '1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727';
  for (const text of [PRIVATE_KEY, `${'abandon '.repeat(11)}about`]) {
    const { alias, nostr } = keysFromWallet(keyFromText(text).secret);
    expect({ alias: bytesToHex(alias), nostr }).toEqual({
      alias: '2659fd5925c4c94454eae5a9ec5cdc523d1bd6f841f321b6ca351fd678fd15a1',
      nostr: '17f289682721f8d486995246a0b49569f70d33c921327f7f2870bf3edb24a1aa',
    });
  }
});
