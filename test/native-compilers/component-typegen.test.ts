/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { transform as transformAstro } from '@astrojs/compiler-rs';
import { compileScript, parse as parseVue } from '@vue/compiler-sfc';
import { build, transformWithOxc } from 'vite';
import { describe, expect, it } from 'vitest';

import { createRunner } from '../../src/api.js';
import viteKeywords from '../../src/vite.js';

describe('native-compilers/component-typegen', () => {
  it('component extraction rejects missing, preprocessed and external templates without publishing partial types', async ({
    onTestFinished,
  }) => {
    const base = await realpath(
      await mkdtemp(join(tmpdir(), 'keywords-template-')),
    );
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const root = join(base, 'project');
    await mkdir(join(root, 'node_modules/@vue'), { recursive: true });
    await symlink(
      await realpath(
        fileURLToPath(
          new URL('./node_modules/@vue/compiler-sfc', import.meta.url),
        ),
      ),
      join(root, 'node_modules/@vue/compiler-sfc'),
      'junction',
    );
    await writeFile(join(base, 'outside.html'), '<span>{{K.external}}</span>');
    await symlink(join(base, 'outside.html'), join(root, 'linked.html'));
    const runner = createRunner({ root, silent: true, components: true });
    for (const [attributes, reason] of [
      ['src="./missing.html"', /Cannot completely analyze/],
      ['src="./linked.html"', /inside the component project/],
      ['lang="pug"', /HTML templates/],
    ] as const) {
      const content = attributes.startsWith('lang') ? 'span' : '';
      await writeFile(
        join(root, 'app.vue'),
        `<script setup>import * as K from '~keywords';</script><template ${attributes}>${content}</template>`,
      );
      await expect(runner.run()).rejects.toThrow(reason);
      await expect(
        readFile(join(root, 'node_modules/~keywords/package.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('uses the compiler installed for Astro ahead of a direct compiler dependency', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keywords-astro-compiler-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const shadow = join(root, 'node_modules', '@astrojs', 'compiler-rs');
    await mkdir(shadow, { recursive: true });
    await Promise.all([
      symlink(
        await realpath(
          fileURLToPath(new URL('./node_modules/astro', import.meta.url)),
        ),
        join(root, 'node_modules', 'astro'),
        'junction',
      ),
      writeFile(
        join(shadow, 'package.json'),
        '{"type":"module","exports":"./index.js"}',
      ),
      writeFile(
        join(shadow, 'index.js'),
        'throw new Error("Unrelated direct compiler was loaded");',
      ),
      writeFile(
        join(root, 'page.astro'),
        `---
import * as PK from '~keywords/public';
---
<span>{PK.frameworkCompiler}</span>`,
      ),
    ]);
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('../../bin/cli.js', import.meta.url)),
        '--components',
      ],
      {
        cwd: root,
        stdio: 'pipe',
      },
    );
    expect(
      await readFile(
        join(root, 'node_modules', '~keywords', 'public.d.ts'),
        'utf8',
      ),
    ).toContain('frameworkCompiler');
  });

  it('the standalone CLI generates types from the installed component compilers', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keywords-standalone-components-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    for (const name of [
      '@vue/compiler-sfc',
      '@astrojs/compiler-rs',
      '@mdx-js/mdx',
      'svelte',
    ]) {
      const target = join(root, 'node_modules', name);
      await mkdir(dirname(target), { recursive: true });
      const source = fileURLToPath(
        new URL(`./node_modules/${name}`, import.meta.url),
      );
      await symlink(await realpath(source), target, 'junction');
    }
    await Promise.all([
      writeFile(
        join(root, 'props.ts'),
        'export interface Props { label: string }',
      ),
      writeFile(
        join(root, 'component.vue'),
        `
      <script setup lang="ts">
      import * as K from '~keywords';
      import type { Props } from '@/props';
      defineProps<Props>();
      const value: typeof K.vueOnlyType = K.vueValue;
      </script>
      <template>
        <span>{{ K.vueTemplate }}</span>
        <span v-for="K in []">{{ K.shadowed }}</span>
      </template>
      <style>div~kbd:hover { display: block; }</style>
    `,
      ),
      writeFile(
        join(root, 'page.astro'),
        `---
const unicode = '한글🔑';
import * as PK from '~keywords/public';
type Model = typeof PK.astroOnlyType;
if (!unicode) return Astro.redirect('/');
---
<p>테스트 {PK.astroTemplate}</p>
<script>import * as RK from '~keywords/raw'; console.log(RK.astroBrowser);</script>
    `,
      ),
      writeFile(
        join(root, 'document.mdx'),
        `import * as K from '~keywords'

<p>{K.mdxExpression}</p>

\`\`\`js
K.exampleOnly
\`\`\`
    `,
      ),
      writeFile(
        join(root, 'component.svelte'),
        `<script module lang="ts">
        import * as PK from '~keywords/public';
        export type Wire = typeof PK.svelteModuleType;
      </script>
      <script lang="ts">
        import * as K from '~keywords';
        type Local = typeof K.svelteInstanceType;
        type Shared = typeof PK.svelteInheritedType;
      </script>
      <span data-key={PK.svelteMarkupPublic}>{K.svelteMarkupLocal}</span>`,
      ),
      writeFile(
        join(root, 'external.vue'),
        `<script setup>import * as K from '~keywords';</script>
       <template src="./external.html"></template>`,
      ),
      writeFile(
        join(root, 'external.html'),
        '<p>{{ K.vueExternalTemplate }}</p>',
      ),
    ]);
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('../../bin/cli.js', import.meta.url)),
        '--components',
      ],
      { cwd: root, stdio: 'pipe' },
    );
    const directory = join(root, 'node_modules', '~keywords');
    const local = await readFile(join(directory, 'index.d.ts'), 'utf8');
    expect(local).toContain('vueOnlyType');
    expect(local).toContain('vueValue');
    expect(local).toContain('vueTemplate');
    expect(local).toContain('vueExternalTemplate');
    expect(local).not.toContain('shadowed');
    expect(local).toContain('mdxExpression');
    expect(local).toContain('svelteInstanceType');
    expect(local).toContain('svelteMarkupLocal');
    expect(local).not.toContain('exampleOnly');
    const publicTypes = await readFile(join(directory, 'public.d.ts'), 'utf8');
    expect(publicTypes).toContain('astroOnlyType');
    expect(publicTypes).toContain('astroTemplate');
    expect(publicTypes).toContain('svelteModuleType');
    expect(publicTypes).toContain('svelteMarkupPublic');
    expect(publicTypes).toContain('svelteInheritedType');
    expect(await readFile(join(directory, 'raw.d.ts'), 'utf8')).toContain(
      'astroBrowser',
    );
    const api = new URL('../../dist/api.js', import.meta.url);
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { writeTypesFromFiles } from ${JSON.stringify(api.href)};
      await writeTypesFromFiles(['component.vue'], 'relative-types',{componentRoot:process.cwd()});`,
      ],
      { cwd: root, stdio: 'pipe' },
    );
    expect(
      await readFile(join(root, 'relative-types', 'index.d.ts'), 'utf8'),
    ).toContain('vueTemplate');
    await writeFile(
      join(root, 'inline.astro'),
      '<script is:inline>import * as K from "~keywords";</script>',
    );
    expect(() =>
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../../bin/cli.js', import.meta.url)),
          '--components',
        ],
        { cwd: root, stdio: 'pipe' },
      ),
    ).toThrow(/Astro keyword imports require a bundled script/);
    expect(await readFile(join(directory, 'index.d.ts'), 'utf8')).toBe(local);

    const inline = join(root, 'inline.astro');
    const options = {
      root,
      configFile: false as const,
      logLevel: 'silent' as const,
      plugins: [
        viteKeywords({ isDev: false, secret: 'standalone-component-fixture' }),
        {
          name: 'astro-compiler',
          transform(source: string, id: string) {
            if (id !== inline) return;
            return {
              code: transformAstro(source, { filename: id }).code,
              moduleType: 'js' as const,
            };
          },
        },
      ],
      build: {
        write: false,
        lib: { entry: inline, formats: ['es' as const] },
      },
    };
    await expect(build(options)).rejects.toThrow(
      /Astro keyword imports require a bundled script/,
    );

    const vue = join(root, 'application.vue');
    await writeFile(
      vue,
      `<script setup lang="ts">
    import * as K from '~keywords';
    type SourceOnly = typeof K.viteOnlyType;
    console.log(K.viteValue);
    </script><template><p>{{ K.viteTemplate }}</p></template>`,
    );
    await build({
      ...options,
      plugins: [
        options.plugins[0],
        {
          name: 'vue-compiler',
          async transform(source, id) {
            if (id !== vue) return;
            const { descriptor } = parseVue(source, { filename: id });
            const { content } = compileScript(descriptor, {
              id: 'test',
              inlineTemplate: true,
              genDefaultAs: 'component',
            });
            const { code } = await transformWithOxc(content, id, {
              lang: 'ts',
            });
            expect(code).not.toContain('viteOnlyType');
            return { code, moduleType: 'js' };
          },
        },
      ],
      build: {
        write: false,
        lib: { entry: vue, formats: ['es'] },
        rolldownOptions: { external: ['vue'] },
      },
    });
    const fromVite = await readFile(join(directory, 'index.d.ts'), 'utf8');
    expect(fromVite).toContain('viteOnlyType');
    expect(fromVite).toContain('viteValue');
    expect(fromVite).toContain('viteTemplate');
  });
});
