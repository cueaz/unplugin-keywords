import type { Core } from '@fixture/core';
import type * as PK from '~keywords/public';
export interface UI extends Core {
  [PK.uiWire]: string;
}
