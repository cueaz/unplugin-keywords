/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Core } from 'fixture-core';
import type * as K from '~keywords';
export interface External extends Core {
  [K.npmOnly]: number;
}
export declare function fromNpm(): number;
