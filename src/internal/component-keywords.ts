/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createRequire } from 'node:module';
import { extname, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { KeywordError, sourceError } from './diagnostics.js';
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
  label: string,
  resolve: (require: NodeJS.Require) => string | undefined,
): Promise<Compiler> => {
  const entry = resolve(createRequire(file));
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
    preprocessLang?: string;
    preprocessCustomRequire: NodeJS.Require;
    compilerOptions: {
      inline: true;
      isTS: boolean;
      bindingMetadata: Record<string, 'setup-const'>;
    };
  }): { code: string; errors: (string | Error)[] };
}

const vueSources = async (
  file: string,
  source: string,
  mode: Extraction,
): Promise<KeywordSet[]> => {
  const compiler = await loadCompiler<VueCompiler>(
    file,
    'Vue',
    (require) =>
      resolveCompiler(require, 'vue/compiler-sfc') ??
      resolveCompiler(require, '@vue/compiler-sfc'),
  );
  const { descriptor, errors } = compiler.parse(source, { filename: file });
  if (errors.length) throw new Error(errors.map(String).join('\n'));

  const scripts = [descriptor.script, descriptor.scriptSetup].filter(
    (script) => script !== null,
  );
  const { template, scriptSetup } = descriptor;
  if (mode === 'compiled' || !scriptSetup || !template || template.src)
    return Promise.all(
      scripts.map(({ content, lang }) =>
        extractSourceKeywords(content, `${file}.${lang ?? 'js'}`),
      ),
    );

  // Compile only the template. Resolving unrelated Vue script macros would
  // require their type dependencies and can depend on a separate tsconfig.
  const imports = scripts.map(({ content, lang }) =>
    extractTemplateImports(content, `${file}.${lang ?? 'js'}`),
  );
  const keys = imports.map(({ keywords }) => keywords);
  const statements = new Set(imports.flatMap((item) => item.statements));
  if (!statements.size) return keys;
  const bindingMetadata = Object.assign(
    Object.create(null) as Record<string, 'setup-const'>,
    ...imports.map((item) => item.bindings),
  );
  const compiled = compiler.compileTemplate({
    source: template.content,
    filename: file,
    id: 'keywords',
    transformAssetUrls: false,
    ...(template.lang &&
      template.lang !== 'html' && {
        preprocessLang: template.lang,
      }),
    preprocessCustomRequire: createRequire(file),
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
): Promise<KeywordSet[]> => {
  const compiler = await loadCompiler<AstroCompiler>(
    file,
    'Astro 7 or @astrojs/compiler-rs',
    (require) =>
      resolveCompiler(require, '@astrojs/compiler-rs') ??
      compilerFrom(require, 'astro/package.json', '@astrojs/compiler-rs'),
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

const extractors = {
  '.vue': vueSources,
  '.astro': astroSources,
  '.mdx': async (
    file: string,
    source: string,
    mode: Extraction,
  ): Promise<KeywordSet[]> => {
    if (mode === 'compiled') return [];
    const compiler = await loadCompiler<MdxCompiler>(
      file,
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
  mode: Extraction = 'source',
): Promise<KeywordSet> => {
  const extension = extname(file);
  if (!keywordCandidate.test(source)) return emptyKeywords();
  try {
    return mergeKeywords(
      await extractors[extension as keyof typeof extractors](
        resolvePath(file),
        source,
        mode,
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
