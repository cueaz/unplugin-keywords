/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as K from '~keywords';
import * as PK from '~keywords/public';
import * as RK from '~keywords/raw';

export interface Core {
  [K.coreWire]: number;
}

export const table: {
  readonly [K.HTML]: 1;
  readonly [PK.tableWire]: 2;
  readonly [RK.status]: 3;
} = { [K.HTML]: 1, [PK.tableWire]: 2, [RK.status]: 3 };
