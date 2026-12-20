/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { value } from 'fixture-core';
import * as K from '~keywords';

const state = { [K.npmHidden]: value };
export function fromNpm() {
  return state[K.npmHidden];
}
