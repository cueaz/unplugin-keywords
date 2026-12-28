/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';

import {
  extractKeywords,
  extractTemplateImports,
  transformCode,
  transformDevelopmentCode,
  transformWithBindings,
} from '../../src/internal/transform.js';

describe('internal/transform', () => {
  it('carries script bindings into the next block without re-exporting inherited imports', () => {
    const outer = extractTemplateImports(
      `import * as K from '~keywords';
       import type * as PK from '~keywords/public';
       import { 'data-id' as id } from '~keywords/raw';`,
      'module.ts',
    );
    const inner = extractTemplateImports(
      `import { local as id } from '~keywords';
       type Key = typeof PK.topic;
       console.log(K.message, id);`,
      'instance.ts',
      outer.declarations,
    );

    expect([...outer.bindings.keys()]).toEqual(['K', 'id']);
    expect(inner.statements).toEqual([
      "import { local as id } from '~keywords';",
    ]);
    expect([...inner.bindings.keys()]).toEqual(['id']);
    expect(inner.keywords).toEqual({
      local: new Set(['message', 'local']),
      public: new Set(['topic']),
      raw: new Set(),
    });
  });

  it('invalidates mutable copy proofs on direct eval and keeps CommonJS validation', () => {
    const source =
      "import * as K from '~keywords';const a={q:1};eval('void 0');export default {...a,[K.x]:2}";
    expect(
      transformWithBindings(source, 'entry.js')?.objectChecks,
    ).toBeUndefined();
    expect(
      transformWithBindings(source.replace('eval', 'log'), 'entry.js')
        ?.objectChecks,
    ).toBeDefined();
    expect(() =>
      transformWithBindings(`${source};require('~keywords')`, 'entry.js'),
    ).toThrow(/CommonJS/);
  });

  it('uses the same runtime bindings in both modes and keeps type-only keys in declarations', () => {
    const source = `
      import * as K from '~keywords';
      import * as TypeNamespace from '~keywords';
      import { "fixed" as unused } from '~keywords/raw';
      import { wire as contract } from '~keywords/public';
      import type { explicit } from '~keywords/raw';
      type TypeKeys = { [TypeNamespace.typeField]: typeof explicit };
      export type { TypeKeys };
      export const value = { [K.field]: contract };
      export { rawValue as publicName } from '~keywords/raw';
    `;
    const dev = transformDevelopmentCode(source, 'entry.ts')!;
    const prod = transformWithBindings(source, 'entry.ts')!;
    const expected = {
      local: new Set(['field']),
      public: new Set(['wire']),
      raw: new Set(['rawValue']),
    };
    expect(dev.runtimeKeywords).toEqual(expected);
    expect(prod.runtimeKeywords).toEqual(expected);
    expect(dev.keywords.local).toContain('typeField');
    expect(prod.keywords.raw).toContain('fixed');
    expect(dev.code).toContain('K.field');
    expect(dev.code).not.toContain('as unused');
    expect(dev.code).toContain('import type * as TypeNamespace from');
    expect(prod.code).toMatch(/import type .*typeField/);
  });

  describe('transformCode', () => {
    it.each([
      ['import * as K from "~keywords";', 'K.foo.bar'],
      ['import { foo } from "~keywords";', 'foo.bar'],
    ])('rejects nested JSX members of a keyword string', (declaration, tag) => {
      const code = `${declaration} export const element = <${tag} />;`;
      expect(() => transformCode(code, 'entry.tsx')).toThrow(
        '[UNSUPPORTED_SYNTAX]',
      );
      expect(() => transformDevelopmentCode(code, 'entry.tsx')).toThrow(
        '[UNSUPPORTED_SYNTAX]',
      );
    });

    it('recognizes JSX in a JavaScript source file', () => {
      const result = transformCode(
        "import * as K from '~keywords'; export const view = <div title={K.caption} />;",
        'entry.js',
      );
      expect(result?.keywords.local).toEqual(new Set(['caption']));
    });

    it.each([
      'export @decorate class Example { [K.field] = 1; }',
      'export class Example { [K.field](@decorate value: string) { return value; } }',
    ])('accepts standard and legacy TypeScript decorators (%s)', (source) => {
      const result = transformCode(
        `import * as K from '~keywords'; ${source}`,
        'entry.ts',
      );
      expect(result?.keywords.local).toEqual(new Set(['field']));
      expect(result?.code).toContain('@decorate');
    });

    it.each([
      'K.a! = "changed"',
      '(K.a as string) ??= "changed"',
      '({ field: K.a! } = source)',
      '[a!] = source',
      'for ((K.a as string) of source) {}',
      'delete K.a!',
      '(a as string)++',
    ])(
      'rejects writes through transparent TypeScript wrappers (%s)',
      (statement) => {
        const code = `import * as K from '~keywords'; import { a } from '~keywords/raw'; ${statement};`;
        expect(() => transformCode(code, 'entry.ts')).toThrow(
          '[KEYWORD_WRITE]',
        );
      },
    );

    it('extracts type-only computed properties without treating reads as writes', () => {
      const result = transformCode(
        `import type * as K from '~keywords';
         export const a = {} as { [K.asserted]: 1 };
         export const b = { fixed: 1 } satisfies { [K.checked]?: 1; fixed: number };
         export const c = new Map<{ [K.argument]: 1 }, number>();
         export function d<T extends { [K.constraint]: 1 }>(value: T) { return value; }
         declare class Base<T> {}
         export class E extends Base<{ [K.extended]: 1 }> {}`,
        'entry.ts',
      );
      expect(result?.keywords.local).toEqual(
        new Set(['asserted', 'checked', 'argument', 'constraint', 'extended']),
      );
      expect(result?.code).toContain("import type * as K from '~keywords';");
    });

    it('transforms named imports', () => {
      const code = `
        import { abc, 'kebab-case' as kebab } from '~keywords';
        console.log(abc, kebab);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(['abc', 'kebab-case']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/_/abc";',
      );
      expect(result?.code).toContain(
        'import _v2 from "~keywords-internal/_/kebab$002dcase";',
      );
      expect(result?.code).toContain('console.log(_v, _v2);');
    });

    it('transforms default import', () => {
      const code = `
        import myDefault from '~keywords';
        console.log(myDefault);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(['default']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/_/default";',
      );
      expect(result?.code).toContain('console.log(_v);');
    });

    it('transforms namespace imports and member accesses', () => {
      const code = `
        import * as A from '~keywords';
        console.log(A.abc);
        console.log(A['sec-wer']);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(['abc', 'sec-wer']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/_/abc";',
      );
      expect(result?.code).toContain(
        'import _v2 from "~keywords-internal/_/sec$002dwer";',
      );
      expect(result?.code).toContain('console.log(_v);');
      expect(result?.code).toContain('console.log(_v2);');
      expect(result?.code).not.toContain('A.abc');
    });

    it('transforms concatenated string properties', () => {
      const code = `
        import * as A from '~keywords';
        console.log(A['sec' + '-wer']);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(['sec-wer']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/_/sec$002dwer";',
      );
      expect(result?.code).toContain('console.log(_v);');
    });

    it('transforms JSX elements', () => {
      const code = `
        import * as A from '~keywords';
        import { Abc, div } from '~keywords';
        const App = () => <A.Component><Abc /><div /></A.Component>;
      `;
      const result = transformCode(code, 'test.tsx');
      expect(result?.keywords).toEqual({
        local: new Set(['Component', 'Abc', 'div']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain('<_v><_v2 /><div /></_v>');
    });

    it('transforms TypeScript types (value space only)', () => {
      const code = `
        import * as A from '~keywords';
        import { Abc } from '~keywords';
        interface Abc {}
        let x: typeof A.myType;
        let y: A.myType;
        type T0 = Abc;
        type T1 = typeof Abc;
        type T2 = (typeof A)['my-indexed-type'];
        type T3 = A.myType;
        type T4 = typeof A[\`my-template-indexed-type\`];
        interface I {
          [Abc]: typeof Abc;
          [A.myType]: A.myType;
          [A['my-indexed-type']]: A['my-indexed-type'];
        }
      `;
      const result = transformCode(code, 'test.ts');
      expect(result?.keywords).toEqual({
        local: new Set([
          'myType',
          'my-indexed-type',
          'Abc',
          'my-template-indexed-type',
        ]),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain('interface Abc {}');
      expect(result?.code).toContain('let x: typeof _v;');
      expect(result?.code).toContain('let y: A.myType;');
      expect(result?.code).toContain('type T0 = Abc;');
      expect(result?.code).toContain('type T1 = typeof _v3;');
      expect(result?.code).toContain('type T2 = typeof _v2;');
      expect(result?.code).toContain('type T3 = A.myType;');
      expect(result?.code).toContain('type T4 = typeof _v4;');
      expect(result?.code).toContain('[_v3]: typeof _v3;');
      expect(result?.code).toContain('[_v]: A.myType;');
      expect(result?.code).toContain("[_v2]: A['my-indexed-type'];");
    });

    it('parses generic arrow functions in pure TS correctly (TS vs TSX)', () => {
      const code = `
        import { abc } from '~keywords';
        const func = <T = Element>() => {
          return abc as T;
        };
      `;
      const result = transformCode(code, 'test.ts');
      expect(result).not.toBeNull();
      expect(result?.keywords).toEqual({
        local: new Set(['abc']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/_/abc";',
      );
      expect(result?.code).toContain('const func = <T = Element,>() => {');
      expect(result?.code).toContain('return _v as T;');
    });

    it('transforms re-exports', () => {
      const code = `
        export { edf, 'hyphen-export' as myHyphen } from '~keywords';
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(['edf', 'hyphen-export']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'export { default as edf } from "~keywords-internal/_/edf";',
      );
      expect(result?.code).toContain(
        'export { default as myHyphen } from "~keywords-internal/_/hyphen$002dexport";',
      );
    });

    it('preserves type-only local re-exports of keyword bindings', () => {
      const result = transformCode(
        "import type { label } from '~keywords'; export type { label };",
        'test.ts',
      );
      expect(result?.keywords.local).toEqual(new Set(['label']));
      expect(result?.code).toContain("import type { label } from '~keywords';");
      expect(result?.code).toContain('export type { label };');
    });

    it('protects against local scope shadowing', () => {
      const code = `
        import { abc } from '~keywords';
        import * as A from '~keywords';

        function test() {
          const abc = 'shadow';
          const A = { 'sec-wer': 1 };
          console.log(abc);
          console.log(A['sec-wer']);
        }
        console.log(abc);
        console.log(A['sec-wer']);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.code).toContain("const abc = 'shadow';");
      expect(result?.code).toContain('console.log(abc);');
      expect(result?.code).toContain("console.log(A['sec-wer']);");
    });

    it('avoids collisions with top-level and nested bindings', () => {
      const code = `
        import { abc } from '~keywords';
        const _v = 'top level';
        function log(_v2) {
          console.log(abc, _v, _v2);
        }
        log('nested');
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.code).toContain('import _v3 from ');
      expect(result?.code).toContain('console.log(_v3, _v, _v2);');
    });

    it('handles hoisted imports (usage before declaration)', () => {
      const code = `
        console.log(A.abc, kebab);
        import * as A from '~keywords';
        import { 'kebab-case' as kebab } from '~keywords';
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(['abc', 'kebab-case']),
        public: new Set(),
        raw: new Set(),
      });
      expect(result?.code).toContain('console.log(_v, _v2);');
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/_/abc";',
      );
      expect(result?.code).toContain(
        'import _v2 from "~keywords-internal/_/kebab$002dcase";',
      );
    });

    it('does not transform unrelated object properties or keys', () => {
      const code = `
        import { abc } from '~keywords';
        const obj = { abc: 1, c: abc };
        console.log(obj.abc);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.code).toContain('abc: 1,');
      expect(result?.code).toContain('c: _v');
      expect(result?.code).toContain('console.log(obj.abc);');
    });

    it('transforms public imports', () => {
      const code = `
        import * as L from '~keywords/public';
        console.log(L._source);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(),
        public: new Set(['_source']),
        raw: new Set(),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/public/_/_source";',
      );
      expect(result?.code).toContain('console.log(_v);');
    });

    it('transforms raw imports', () => {
      const code = `
        import * as RK from '~keywords/raw';
        console.log(RK.function, RK.object);
      `;
      const result = transformCode(code, 'test.js');
      expect(result?.keywords).toEqual({
        local: new Set(),
        public: new Set(),
        raw: new Set(['function', 'object']),
      });
      expect(result?.code).toContain(
        'import _v from "~keywords-internal/raw/_/function";',
      );
      expect(result?.code).toContain(
        'import _v2 from "~keywords-internal/raw/_/object";',
      );
      expect(result?.code).toContain('console.log(_v, _v2);');
    });
  });

  describe('extractKeywords', () => {
    it('keeps imports and type queries scoped to their declared modules', () => {
      const code = `
        declare module 'first' {
          import * as K from '~keywords';
          export interface Entry { [K.privateField]: typeof K.localValue; }
        }
        declare module 'second' {
          import * as K from '~keywords/public';
          export interface Entry { [K.publicField]: typeof K.publicValue; }
        }
      `;
      const extracted = extractKeywords(code, 'entry.d.ts');
      expect(extracted?.local).toEqual(new Set(['privateField', 'localValue']));
      expect(extracted?.public).toEqual(
        new Set(['publicField', 'publicValue']),
      );
    });

    it('inventories computed properties and methods inside declaration annotations', () => {
      const code = `
        import type * as K from '~keywords';
        import type * as PK from '~keywords/public';
        import type * as RK from '~keywords/raw';
        export declare const value: {
          readonly [K.HTML]: 1;
          [PK.notify](): void;
          readonly [RK["raw-field"]]: 2;
          ordinary: string;
        };
      `;
      expect(extractKeywords(code, 'fixture.d.ts')).toEqual({
        local: new Set(['HTML']),
        public: new Set(['notify']),
        raw: new Set(['raw-field']),
      });
    });

    it('extracts from named imports', () => {
      const code = `import { abc, 'kebab-case' as kebab } from '~keywords';`;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['abc', 'kebab-case']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from default import', () => {
      const code = `import myDefault from '~keywords';`;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['default']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from namespace property accesses', () => {
      const code = `
        import * as A from '~keywords';
        console.log(A.abc);
        console.log(A['sec-wer']);
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['abc', 'sec-wer']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from concatenated string property accesses', () => {
      const code = `
        import * as A from '~keywords';
        console.log(A['sec' + '-wer']);
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['sec-wer']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from JSX member accesses', () => {
      const code = `
        import * as A from '~keywords';
        const App = () => <A.Component />;
      `;
      const keywords = extractKeywords(code, 'test.tsx');
      expect(keywords).toEqual({
        local: new Set(['Component']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from TypeScript qualified names (value space only)', () => {
      const code = `
        import * as A from '~keywords';
        let x: A.myType;
        let y: typeof A.myType2;
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['myType2']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from TypeScript indexed access types (value space only)', () => {
      const code = `
        import * as A from '~keywords';
        type T = (typeof A)['my-indexed-type'];
        type T1 = typeof A['my-indexed-type1'];
        type T4 = typeof A[\`my-template-indexed-type\`];
        type T2 = A['my-indexed-type2'];
        type T3 = (((typeof A)))['my-indexed-type3'];
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set([
          'my-indexed-type',
          'my-indexed-type1',
          'my-indexed-type3',
          'my-template-indexed-type',
        ]),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('parses generic arrow functions in pure TS correctly (TS vs TSX)', () => {
      const code = `
        import { abc } from '~keywords';
        const func = <T = Element>() => {
          return abc as T;
        };
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).not.toBeNull();
      expect(keywords).toEqual({
        local: new Set(['abc']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts from exported keywords', () => {
      const code = `
        export { edf, 'hyphen-export' as myHyphen } from '~keywords';
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['edf', 'hyphen-export']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('ignores shadowed variables in local scopes', () => {
      const code = `
        import * as A from '~keywords';
        function test() {
          const A = { 'sec-wer': 1 };
          console.log(A['sec-wer']);
        }
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set([]),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('handles hoisted imports (usage before declaration)', () => {
      const code = `
        console.log(A.abc);
        import * as A from '~keywords';
      `;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(['abc']),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('does not extract unrelated object properties', () => {
      const code = `
        import { abc } from '~keywords';
        const obj = { abc: 1 };
        console.log(obj.abc);
      `;
      extractKeywords(code, 'test.ts');
      const code2 = `
        import * as A from '~keywords';
        const obj = { A: 1 };
        console.log(obj.A);
      `;
      const keywords2 = extractKeywords(code2, 'test.ts');
      expect(keywords2).toEqual({
        local: new Set([]),
        public: new Set(),
        raw: new Set(),
      });
    });

    it('extracts public imports', () => {
      const code = `import * as L from '~keywords/public'; console.log(L._source);`;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(),
        public: new Set(['_source']),
        raw: new Set(),
      });
    });

    it('extracts raw imports', () => {
      const code = `import * as RK from '~keywords/raw'; console.log(RK.function);`;
      const keywords = extractKeywords(code, 'test.ts');
      expect(keywords).toEqual({
        local: new Set(),
        public: new Set(),
        raw: new Set(['function']),
      });
    });
  });
});
