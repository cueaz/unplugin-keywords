import type { Sibling } from '@fixture/sibling';
import type { UI } from '@fixture/ui';
import type * as K from '~keywords';
export interface App {
  [K.appField]: UI & Sibling;
}
