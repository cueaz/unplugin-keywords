/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { fromNpm } from 'fixture-facade';
import * as K from '~keywords';
import * as PK from '~keywords/public';
import * as RK from '~keywords/raw';
import { state } from './lib.mjs';

export const values: number[] = [
  fromNpm(),
  state[K.privateRuntimeField],
  state[K.secondPrivateRuntimeField],
  state[PK.runtimeWireField],
  state[RK.explicitRuntimeField],
];

export {
  privateRuntimeField as localToken,
  secondPrivateRuntimeField as secondLocalToken,
} from '~keywords';
export { runtimeWireField as wireToken } from '~keywords/public';
