/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve as resolvePath,
  sep,
} from 'node:path';
import { pathToFileURL } from 'node:url';

import { KeywordError, sourceError } from './diagnostics.js';
import { readText } from './io.js';
import {
  emptyKeywords,
  type KeywordSet,
  mergeKeywords,
  namespaces,
} from './model.js';
import {
  extractKeywords,
  extractSourceKeywords,
  extractTemplateImports,
  keywordCandidate,
} from './transform.js';

type Extraction = 'source' | 'compiled';

const resolveCompiler = (
  require: NodeJS.Require,
  entry: string,
): string | undefined => {
  try {
    return require.resolve(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error;
    return undefined;
  }
};

const compilerFrom = (
  require: NodeJS.Require,
  owner: string,
  entry: string,
): string | undefined => {
  const packageEntry = resolveCompiler(require, owner);
  if (packageEntry) return resolveCompiler(createRequire(packageEntry), entry);
  return undefined;
};

const loadCompiler = async <Compiler>(
  file: string,
  root: string,
  label: string,
  resolve: (require: NodeJS.Require) => string | undefined,
): Promise<Compiler> => {
  const entry = resolve(createRequire(resolvePath(root, 'package.json')));
  if (!entry)
    throw new KeywordError(
      'INVALID_OPTIONS',
      `Install ${label} in the project to generate keyword declarations for this file.`,
      {
        location: { file },
      },
    );
  return (await import(pathToFileURL(entry).href)) as Compiler;
};

interface VueScript {
  content: string;
  lang?: string;
  src?: string;
}

interface VueDescriptor {
  script: VueScript | null;
  scriptSetup: VueScript | null;
  template: VueScript | null;
}

interface VueCompiler {
  parse(
    source: string,
    options: { filename: string },
  ): {
    descriptor: VueDescriptor;
    errors: (Error | string)[];
  };
  compileTemplate(options: {
    source: string;
    filename: string;
    id: string;
    transformAssetUrls: false;
    compilerOptions: {
      inline: true;
      isTS: boolean;
      bindingMetadata: Record<string, 'setup-const'>;
    };
  }): { code: string; errors: (string | Error)[] };
}

const vueComponent = async (file: string, source: string, root: string) => {
  const compiler = await loadCompiler<VueCompiler>(
    file,
    root,
    'Vue',
    (require) =>
      resolveCompiler(require, 'vue/compiler-sfc') ??
      resolveCompiler(require, '@vue/compiler-sfc'),
  );
  const { descriptor, errors } = compiler.parse(source, { filename: file });
  if (errors.length) throw new Error(errors.map(String).join('\n'));

  return { compiler, descriptor };
};

const vueImports = (file: string, { script, scriptSetup }: VueDescriptor) => {
  const outer = script
    ? extractTemplateImports(script.content, `${file}.${script.lang ?? 'js'}`)
    : undefined;
  const setup = scriptSetup
    ? extractTemplateImports(
        scriptSetup.content,
        `${file}.${scriptSetup.lang ?? 'js'}`,
        outer?.declarations,
      )
    : undefined;
  return [outer, setup].filter((part) => part !== undefined);
};

export const inspectVueComponent = async (
  file: string,
  source: string,
  root: string,
) => {
  const { descriptor } = await vueComponent(file, source, root);
  const imports = vueImports(file, descriptor);
  return {
    keys: mergeKeywords(imports.map(({ keywords }) => keywords)),
    bindings: new Map(
      descriptor.scriptSetup
        ? imports.flatMap((item) => [...item.bindings])
        : [],
    ),
  };
};

const vueSources = async (
  file: string,
  source: string,
  mode: Extraction,
  root: string,
): Promise<KeywordSet[]> => {
  const { compiler, descriptor } = await vueComponent(file, source, root);
  const imports = vueImports(file, descriptor);
  const keys = imports.map(({ keywords }) => keywords);
  const { template, scriptSetup } = descriptor;
  if (mode === 'compiled' || !scriptSetup || !template) return keys;

  // Compile only the template. Resolving unrelated Vue script macros would
  // require their type dependencies and can depend on a separate tsconfig.
  const statements = new Set(imports.flatMap((item) => item.statements));
  if (!statements.size) return keys;
  const bindingMetadata = Object.fromEntries(
    imports.flatMap((item) =>
      [...item.bindings.keys()].map((name) => [name, 'setup-const' as const]),
    ),
  );
  if (template.lang && template.lang !== 'html')
    throw new KeywordError(
      'UNSUPPORTED_SYNTAX',
      'Standalone type generation only supports HTML templates. Precompile other template languages.',
      { location: { file } },
    );
  let filename = file;
  if (template.src) {
    const base = await realpath(root);
    filename = await realpath(resolvePath(dirname(file), template.src));
    const path = relative(base, filename);
    if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`))
      throw new KeywordError(
        'INVALID_MODULE',
        'External template must stay inside the component project.',
        { location: { file } },
      );
  }
  const compiled = compiler.compileTemplate({
    source: template.src ? await readText(filename) : template.content,
    filename,
    id: 'keywords',
    transformAssetUrls: false,
    compilerOptions: {
      inline: true,
      isTS: scriptSetup.lang === 'ts' || scriptSetup.lang === 'tsx',
      bindingMetadata,
    },
  });
  if (compiled.errors.length)
    throw new Error(compiled.errors.map(String).join('\n'));
  keys.push(
    await extractSourceKeywords(
      `${[...statements].join('\n')}\nvoid (${compiled.code});`,
      `${file}.tsx`,
    ),
  );
  return keys;
};

interface AstroNode {
  type: string;
  start: number;
  end: number;
  program?: AstroNode;
  expression?: AstroNode;
  name?: AstroNode;
}

interface AstroCompiler {
  parse(source: string): {
    ast: { frontmatter?: AstroNode | null; body: AstroNode[] };
    diagnostics: { severity: string; message: string }[];
  };
  transform(
    source: string,
    options: { filename: string },
  ): {
    scripts: (
      | { type: 'inline'; code: string }
      | { type: 'external'; src: string }
    )[];
  };
}

const fingerprint = (keys: KeywordSet): string =>
  JSON.stringify(namespaces.map((namespace) => [...keys[namespace]].sort()));

const astroSources = async (
  file: string,
  source: string,
  _mode: Extraction,
  root: string,
): Promise<KeywordSet[]> => {
  const compiler = await loadCompiler<AstroCompiler>(
    file,
    root,
    'Astro 7 or @astrojs/compiler-rs',
    (require) =>
      compilerFrom(require, 'astro/package.json', '@astrojs/compiler-rs') ??
      resolveCompiler(require, '@astrojs/compiler-rs'),
  );
  const { ast, diagnostics } = compiler.parse(source);
  const errors = diagnostics.filter(({ severity }) => severity === 'error');
  if (errors.length)
    throw new Error(errors.map(({ message }) => message).join('\n'));

  // The compiler reports UTF-8 offsets, including for embedded TypeScript.
  const bytes = Buffer.from(source);

  const text = ({ start, end }: AstroNode) =>
    bytes.toString('utf8', start, end);

  const frontmatter = ast.frontmatter?.program;
  const template = [frontmatter ? text(frontmatter) : ''];
  const scripts: string[] = [];

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const node = value as AstroNode;
    if (node.type === 'AstroScript' && node.program) {
      scripts.push(text(node.program));
      return;
    }
    if (
      node.type === 'JSXExpressionContainer' &&
      node.expression &&
      node.expression.type !== 'JSXEmptyExpression'
    ) {
      template.push(`;void (${text(node.expression)});`);
      return;
    }
    if (
      node.type === 'JSXOpeningElement' &&
      node.name?.type === 'JSXMemberExpression'
    )
      template.push(`;void (<${text(node.name)} />);`);
    for (const child of Object.values(node)) visit(child);
  };

  visit(ast.body);
  const templateKeys = await extractSourceKeywords(
    template.join('\n'),
    `${file}.tsx`,
  );
  const markedScripts = scripts.filter((script) =>
    keywordCandidate.test(script),
  );
  if (!markedScripts.length) return [templateKeys];

  // Astro decides which scripts enter its bundle. Inline HTML scripts cannot
  // resolve these imports and should not appear as valid in the generated types.
  const bundled = new Map<string, number>();
  for (const script of compiler.transform(source, { filename: file }).scripts) {
    if (script.type !== 'inline' || !keywordCandidate.test(script.code))
      continue;
    const keys = extractKeywords(script.code, `${file}.ts`);
    if (!keys) continue;
    const id = fingerprint(keys);
    bundled.set(id, (bundled.get(id) ?? 0) + 1);
  }
  const scriptKeys: KeywordSet[] = [];
  for (const script of markedScripts) {
    const keys = extractKeywords(script, `${file}.ts`);
    if (!keys) continue;
    const id = fingerprint(keys);
    const count = bundled.get(id) ?? 0;
    if (!count)
      throw new KeywordError(
        'INVALID_MODULE',
        'Astro keyword imports require a bundled script.',
        { location: { file } },
      );
    bundled.set(id, count - 1);
    scriptKeys.push(keys);
  }
  return [templateKeys, ...scriptKeys];
};

interface MdxCompiler {
  compile(
    file: { value: string; path: string },
    options: { jsx: true },
  ): Promise<{ toString(): string }>;
}

interface SvelteCompiler {
  parse(
    source: string,
    options: { modern: true },
  ): Record<
    'module' | 'instance',
    {
      content: { start: number; end: number };
    } | null
  >;
  compile(
    source: string,
    options: { filename: string; generate: 'client' },
  ): { js: { code: string } };
}

const svelteSources = async (
  file: string,
  source: string,
  mode: Extraction,
  root: string,
): Promise<KeywordSet[]> => {
  const compilerModule = await loadCompiler<
    SvelteCompiler & { default?: SvelteCompiler }
  >(file, root, 'Svelte', (require) =>
    resolveCompiler(require, 'svelte/compiler'),
  );
  const compiler = compilerModule.default ?? compilerModule;
  const { module, instance } = compiler.parse(source, { modern: true });

  const scriptCode = ({ content }: NonNullable<typeof instance>) =>
    source.slice(content.start, content.end);

  const outer = module
    ? extractTemplateImports(scriptCode(module), `${file}.ts`)
    : undefined;
  const inner = instance
    ? extractTemplateImports(
        scriptCode(instance),
        `${file}.ts`,
        outer?.declarations,
      )
    : undefined;
  const keys: KeywordSet[] = [];
  if (outer) keys.push(outer.keywords);
  if (inner) keys.push(inner.keywords);
  if (mode === 'source')
    keys.push(
      await extractSourceKeywords(
        compiler.compile(source, { filename: file, generate: 'client' }).js
          .code,
        `${file}.js`,
      ),
    );
  return keys;
};

const extractors = {
  '.vue': vueSources,
  '.astro': astroSources,
  '.svelte': svelteSources,
  '.mdx': async (
    file: string,
    source: string,
    mode: Extraction,
    root: string,
  ): Promise<KeywordSet[]> => {
    if (mode === 'compiled') return [];
    const compiler = await loadCompiler<MdxCompiler>(
      file,
      root,
      '@mdx-js/mdx',
      (require) =>
        resolveCompiler(require, '@mdx-js/mdx') ??
        compilerFrom(require, '@mdx-js/rollup', '@mdx-js/mdx') ??
        compilerFrom(require, '@astrojs/mdx', '@mdx-js/mdx'),
    );
    const compiled = await compiler.compile(
      { value: source, path: file },
      { jsx: true },
    );
    return [await extractSourceKeywords(compiled.toString(), `${file}.jsx`)];
  },
};

export const extractComponentKeywords = async (
  file: string,
  source: string,
  mode: Extraction,
  root: string,
): Promise<KeywordSet> => {
  const extension = extname(file);
  if (!keywordCandidate.test(source)) return emptyKeywords();
  try {
    return mergeKeywords(
      await extractors[extension as keyof typeof extractors](
        resolvePath(file),
        source,
        mode,
        root,
      ),
    );
  } catch (cause) {
    const error = sourceError(cause, file);
    if (error.location?.file === file) throw error;
    throw new KeywordError(error.code, error.detail, {
      cause,
      location: { file },
      ...(error.frame && { frame: error.frame }),
    });
  }
};
