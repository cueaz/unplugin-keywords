import * as K from '~keywords';
import * as PK from '~keywords/public';
import * as Raw from '~keywords/raw';

export interface State {
  [K.privateRuntimeField]: number;
  [PK.runtimeWireField]: number;
  [Raw.explicitRuntimeField]: number;
}

export const state: State = {
  [K.privateRuntimeField]: 17,
  [PK.runtimeWireField]: 23,
  [Raw.explicitRuntimeField]: 29,
};
