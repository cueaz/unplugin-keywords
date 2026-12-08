import * as K from '~keywords';
import * as PK from '~keywords/public';
import * as Raw from '~keywords/raw';
import { state } from './lib.mjs';

export const values: number[] = [
  state[K.privateRuntimeField],
  state[PK.runtimeWireField],
  state[Raw.explicitRuntimeField],
];

export { privateRuntimeField as localToken } from '~keywords';
export { runtimeWireField as wireToken } from '~keywords/public';
