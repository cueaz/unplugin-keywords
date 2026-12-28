/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHmac, hkdfSync } from 'node:crypto';

import blacklist from 'virtual:blacklist';

import {
  PUBLIC_TOKEN_LENGTH,
  TOKEN_INITIAL_ALPHABET,
  VIRTUAL_MODULE_ID,
} from './constants.js';
import { KeywordError } from './diagnostics.js';
import { validSecret } from './options.js';

const checkSeed = (secret: string) => {
  if (!validSecret(secret))
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected a well-formed string secret without NUL characters.',
    );
};

const BASE62_CHARS = `${TOKEN_INITIAL_ALPHABET}0123456789`;

const ALPHA_LEN = BigInt(TOKEN_INITIAL_ALPHABET.length); // 52n
const BASE62_LEN = BigInt(BASE62_CHARS.length); // 62n

export type Hasher = (input: string) => string;

export const keywordDigest = (
  secret: string,
  domain: string,
  input: string,
): string =>
  createHmac('sha256', secret)
    .update(domain)
    .update('\0')
    .update(input)
    .digest('hex');

export const canUseLocalToken = (token: string): boolean =>
  token.length !== PUBLIC_TOKEN_LENGTH && !blacklist.has(token);

export const localTokenPrefixes = (digest: string): (() => string) => {
  let entropy = BigInt(`0x${digest}`);
  let prefix = '';
  return () => {
    const alphabet = prefix ? BASE62_CHARS : TOKEN_INITIAL_ALPHABET;
    const radix = prefix ? BASE62_LEN : ALPHA_LEN;
    prefix += alphabet[Number(entropy % radix)];
    entropy /= radix;
    return prefix;
  };
};

export const publicTokenFromDigest = (digest: string): string => {
  let entropy = BigInt(`0x${digest}`);
  let token: string;
  do {
    token = TOKEN_INITIAL_ALPHABET[Number(entropy % ALPHA_LEN)]!;
    entropy /= ALPHA_LEN;
    for (let position = 1; position < PUBLIC_TOKEN_LENGTH; position++) {
      token += BASE62_CHARS[Number(entropy % BASE62_LEN)];
      entropy /= BASE62_LEN;
    }
    // Classes forbid a static prototype, functions inherit a throwing
    // arguments accessor, and the global undefined property is read-only.
  } while (
    token === 'prototype' ||
    token === 'arguments' ||
    token === 'undefined'
  );
  return token;
};

export const createHasher = (secret: string): Hasher => {
  checkSeed(secret);
  return (input) => {
    const digest = createHmac('sha256', secret)
      .update('unplugin-keywords/public/v3\0')
      .update(input)
      .digest('hex');
    return publicTokenFromDigest(digest);
  };
};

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
  const shuffledAlpha = shuffle(TOKEN_INITIAL_ALPHABET, secret, 'pos-0');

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
): Hasher => {
  checkSeed(secret);
  const next = createTokenSequence(secret, occupied);
  const values = new Map<string, string>();
  return (input) => {
    const previous = values.get(input);
    if (previous !== undefined) return previous;
    const token = next();
    values.set(input, token);
    return token;
  };
};
