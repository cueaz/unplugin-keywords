/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';

import { transformAotSource } from '../../src/internal/transform.js';

describe('internal/bun-typed', () => {
  const emit = (code: string) =>
    transformAotSource(code, 'entry.ts', () => '/opaque')!.code;

  it.each([
    [
      "import type * as K from '~keywords'; export type T=typeof K.privateKey",
      'type T = "\\0K.privateKey"',
    ],
    [
      "import type {privateKey as a} from '~keywords'; export interface T { [a]():typeof a }",
      '["\\0K.privateKey"](): "\\0K.privateKey"',
    ],
    [
      "import * as K from '~keywords'; export type T={readonly [P in typeof K.privateKey]?: P}",
      'in "\\0K.privateKey"',
    ],
    [
      "import * as K from '~keywords'; export type T=typeof K['privateKey']",
      'type T = "\\0K.privateKey"',
    ],
    [
      "export type T = typeof import('~keywords/public').privateKey",
      'type T = "\\0PK.privateKey"',
    ],
    [
      "export type T = typeof import('~keywords/public')['privateKey']",
      'type T = "\\0PK.privateKey"',
    ],
    ["export {privateKey as field} from '~keywords';", 'as field'],
    [
      "import {privateKey as alias} from '~keywords'; export {alias as field};",
      'as field',
    ],
  ])('lowers %s', (code, expected) => {
    const result = emit(code);
    expect(result).toContain(expected);
    expect(result).not.toContain('~keywords');
  });

  it('keeps shadowed bindings and avoids generated name capture', () => {
    const result = emit(
      "import * as K from '~keywords'; const _v=42; function f(K:{x:1}) {return K.x;} console.log(K.privateKey,_v)",
    );
    expect(result).toContain('return K.x');
    expect(result).toContain('const _v = 42');
    expect(result).toContain('/opaque');
  });

  it.each([
    "import * as K from '~keywords';type T=typeof K",
    "type T=typeof import('~keywords')",
    "import * as K from '~keywords';const a=K[getKey()]",
  ])('rejects unbounded keys in %s', (source) => {
    expect(() => emit(source)).toThrow(/keyword/i);
  });

  it('does not load a virtual module for a type-only keyword', () => {
    const result = emit(
      "import type * as K from '~keywords';export type Only = typeof K.field",
    );
    expect(result).not.toContain('import');
    expect(result).not.toContain('/opaque');
  });
});
