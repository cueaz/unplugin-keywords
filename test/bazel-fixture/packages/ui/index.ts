import type { Core } from '@fixture/core';
import type * as PK from '~keywords/public';

export interface UI extends Core {
  [PK.uiWire]: string;
}

export { table } from '@fixture/core';
export type { External } from 'fixture-facade';
