import * as K from '~keywords';
import * as PK from '~keywords/public';
import * as RK from '~keywords/raw';

export interface State {
  [K.privateRuntimeField]: number;
  [PK.runtimeWireField]: number;
  [RK.explicitRuntimeField]: number;
}

export const state: State = {
  [K.privateRuntimeField]: 17,
  [PK.runtimeWireField]: 23,
  [RK.explicitRuntimeField]: 29,
};
