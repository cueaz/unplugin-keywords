import { value } from 'fixture-core';
import * as K from '~keywords';

const state = { [K.npmHidden]: value };
export function fromNpm() {
  return state[K.npmHidden];
}
