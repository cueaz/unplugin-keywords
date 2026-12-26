/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import { verifyBufferedImports } from '../../src/internal/output-guards.js';
import {
  emitTypedSource,
  inspectTypedSource,
} from '../../src/internal/transform.js';

describe('internal/bun-typed', () => {
  const emit = (source: string) =>
    emitTypedSource(source, 'entry.ts', (ns, key) =>
      ns === 'raw' ? key : ns === 'public' ? 'wire' : 'a',
    );
  it.each([
    [
      "import type * as K from '~keywords'; export type T=typeof K.privateKey",
      'type T = "a"',
    ],
    [
      "import type {privateKey as a} from '~keywords'; export interface T { [a]():typeof a }",
      '["a"](): "a"',
    ],
    [
      "import * as K from '~keywords'; export type T={readonly [P in typeof K.privateKey]?: P}",
      'in "a"',
    ],
    [
      "import * as K from '~keywords'; export type T=typeof K['privateKey']",
      'type T = "a"',
    ],
    [
      "export type T = typeof import('~keywords/public').privateKey",
      'type T = "wire"',
    ],
    [
      "export type T = typeof import('~keywords/public')['privateKey']",
      'type T = "wire"',
    ],
    ["export {privateKey as field} from '~keywords';", 'as field'],
    [
      "import {privateKey as alias} from '~keywords'; export {alias as field};",
      'as field',
    ],
  ])('lowers %s', (code, expected) => {
    const result = emit(code);
    expect(result).toContain(expected);
    expect(result).not.toMatch(/privateKey|~keywords/);
  });
  it('keeps shadowed bindings and avoids generated name capture', () => {
    const result = emit(
      "import * as K from '~keywords'; const _v=42; function f(K:{x:1}) {return K.x;} console.log(K.privateKey,_v)",
    );
    expect(result).toContain('return K.x');
    expect(result).toContain('const _v = 42');
    expect(result).not.toContain('privateKey');
  });
  it('discovers type edges, reexports and lazy relative modules', () => {
    const deps = new Set<string>();
    inspectTypedSource(
      "import type {Foo} from './foo'; export * from './bar';type A=import('./a').A; const lazy=import('./lazy')",
      'entry.ts',
      (id) => deps.add(id),
    );
    expect(deps).toEqual(new Set(['./foo', './bar', './a', './lazy']));
  });
  it.each([
    "import * as K from '~keywords';type T=typeof K",
    "type T=typeof import('~keywords')",
    "import * as K from '~keywords';const a=K[getKey()]",
  ])('rejects unbounded keys in %s', (source) => {
    expect(() => emit(source)).toThrow(/keyword/i);
  });
  it('rejects deferred imports in declarations even when the module name is escaped', () => {
    expect(() =>
      verifyBufferedImports(
        "export type T=typeof import('\\x7ekeywords').x",
        true,
      ),
    ).toThrow(/unresolved keyword/);
  });
});
