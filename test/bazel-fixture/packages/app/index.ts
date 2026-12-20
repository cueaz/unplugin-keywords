/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Sibling } from '@fixture/sibling';
import { table, type UI } from '@fixture/ui';
import type * as K from '~keywords';

export interface App {
  [K.appField]: UI & Sibling;
}

export const forwarded: typeof table = table;
