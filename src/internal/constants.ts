/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

export const VIRTUAL_MODULE_ID = '~keywords';
export const VIRTUAL_PUBLIC_MODULE_ID = '~keywords/public';

export const PLUGIN_NAME = 'unplugin-keywords';

export const publicTokenLengths = { v1: 7, v2: 12 } as const;
export type PublicProtocol = keyof typeof publicTokenLengths;
export const defaultPublicProtocol = 'v2';
export const tokenInitialAlphabet =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

// URL-safe so that K.abc can be used in URL
export const DEBUG_SEPARATOR = '.';
