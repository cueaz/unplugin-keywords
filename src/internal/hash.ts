/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHmac, hkdfSync } from 'node:crypto';
import blacklist from 'virtual:blacklist';
import {
  defaultPublicProtocol,
  type PublicProtocol,
  publicTokenLengths,
  tokenInitialAlphabet,
  VIRTUAL_MODULE_ID,
  VIRTUAL_PUBLIC_MODULE_ID,
} from './constants.js';
import { KeywordError } from './diagnostics.js';
import { publicReservations } from './public-reservations.js';

const BASE62_CHARS = `${tokenInitialAlphabet}0123456789`;

const ALPHA_LEN = BigInt(tokenInitialAlphabet.length); // 52n
const BASE62_LEN = BigInt(BASE62_CHARS.length); // 62n

export type Hasher = (input: string) => string;

const memoize = (valueFor: Hasher): Hasher => {
  const cache = new Map<string, string>();
  return (input) => {
    const cached = cache.get(input);
    if (cached !== undefined) return cached;
    const value = valueFor(input);
    cache.set(input, value);
    return value;
  };
};

// Format: [1 Alpha] + [N Base62]. Keep the legacy derivation byte-for-byte.
export const derivePublicToken = (
  secret: string,
  protocol: PublicProtocol,
): Hasher => {
  if (!Object.hasOwn(publicTokenLengths, protocol))
    throw new KeywordError(
      'INVALID_OPTIONS',
      'publicProtocol must be v1 or v2.',
    );
  const base62TailLength = publicTokenLengths[protocol] - 1;
  const info =
    protocol === 'v1'
      ? VIRTUAL_PUBLIC_MODULE_ID
      : `${VIRTUAL_PUBLIC_MODULE_ID}/v2`;
  return (input) => {
    let retry = 0;
    let result: string;

    do {
      const r = retry.toString();
      retry++;
      const hasher = createHmac('sha256', secret);
      const buffer = hasher
        .update(`${info.length}:${info}|${input.length}:`)
        .update(input)
        .update(`|${r.length}:${r}`)
        .digest('hex');

      let entropy = BigInt(`0x${buffer}`);
      result = '';

      result += tokenInitialAlphabet[Number(entropy % ALPHA_LEN)];
      entropy /= ALPHA_LEN;
      for (let i = 0; i < base62TailLength; i++) {
        result += BASE62_CHARS[Number(entropy % BASE62_LEN)];
        entropy /= BASE62_LEN;
      }
    } while (protocol === 'v1' && publicReservations.has(result));

    return result;
  };
};
export const createHasher = (
  secret: string,
  protocol: PublicProtocol = defaultPublicProtocol,
): Hasher => memoize(derivePublicToken(secret, protocol));

// Fisher-Yates based deterministic shuffle
const shuffle = (str: string, secret: string, salt: string): string => {
  const arr = Array.from(str);
  const requiredBytes = (arr.length - 1) * 4;

  const info = VIRTUAL_MODULE_ID;
  const keyingMaterial = hkdfSync('sha256', secret, salt, info, requiredBytes);
  const prngBuffer = Buffer.from(keyingMaterial);

  let byteOffset = 0;
  for (let i = arr.length - 1; i > 0; i--) {
    const random32 = prngBuffer.readUInt32BE(byteOffset);
    byteOffset += 4;
    const j = random32 % (i + 1);
    const temp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = temp;
  }

  return arr.join('');
};

export const createTokenSequence = (
  secret: string,
  occupied: (token: string) => boolean = () => false,
): (() => string) => {
  const shuffledAlpha = shuffle(tokenInitialAlphabet, secret, 'pos-0');

  const base62Shuffles: string[] = [];
  const getBase62Shuffle = (pos: number) => {
    while (base62Shuffles.length <= pos) {
      base62Shuffles.push(
        shuffle(BASE62_CHARS, secret, `pos-${base62Shuffles.length + 1}`),
      );
    }
    return base62Shuffles[pos]!;
  };

  let index = 0;
  return () => {
    let result: string;
    do {
      result = '';
      let current = index;
      index++;

      result += shuffledAlpha[current % shuffledAlpha.length];
      current = Math.floor(current / shuffledAlpha.length);

      let pos = 0;
      while (current > 0) {
        current--;
        const shuffledBase62 = getBase62Shuffle(pos);
        pos++;
        result += shuffledBase62[current % shuffledBase62.length];
        current = Math.floor(current / shuffledBase62.length);
      }
    } while (blacklist.has(result) || occupied(result));

    return result;
  };
};
export const createCounter = (
  secret: string,
  occupied?: (token: string) => boolean,
): Hasher => memoize(createTokenSequence(secret, occupied));
