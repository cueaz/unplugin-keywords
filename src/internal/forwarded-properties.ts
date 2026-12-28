/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type NodePath, types as t, transformSync } from '@babel/core';

import type { KeywordAllocation } from './allocation.js';
import { sourceError } from './diagnostics.js';
import type { ObjectKeyword, ObjectPropertyGraph } from './model.js';
import {
  collectLocalExports,
  collectObjectPropertyChecks,
} from './object-properties.js';
import { staticString } from './static-string.js';
import { bundleParserOptions } from './transform.js';

export type Forwarded = readonly [string, ObjectKeyword][];

export interface ForwardedModule {
  code: string | null;
  importers: readonly string[];
  importedIds: readonly string[] | ReadonlyMap<string, string>;
}

const nameOf = (name: t.Identifier | t.StringLiteral) =>
  t.isIdentifier(name) ? name.name : name.value;

interface Reference {
  target: string;
  name: string;
}

interface Links {
  exports: Map<string, Reference>;
  stars: Set<string>;
  explicit: Set<string>;
  graph?: ObjectPropertyGraph<Reference> | undefined;
}

type Resolve = (
  source: string,
  importer: string,
) => Promise<string | undefined>;

// Record symbolic references once per reachable importer. No AST survives
// this step, even for cyclic barrels that receive bindings in several waves.
const readLinks = async (
  id: string,
  module: ForwardedModule,
  resolve?: Resolve,
): Promise<Links | undefined> => {
  const sources = new Map<string, string | undefined>();
  const exports = new Map<string, Reference>();
  const stars = new Set<string>();
  const code = module.code;
  if (!code) return;
  let program: NodePath<t.Program> | undefined;
  try {
    transformSync(code, {
      babelrc: false,
      configFile: false,
      code: false,
      sourceType: 'module',
      parserOpts: bundleParserOptions,
      plugins: [
        () => ({
          visitor: {
            Program(path: NodePath<t.Program>) {
              program = path;
            },
          },
        }),
      ],
    });
    if (!program) return;
    const body = program.get('body');
    const importsById = module.importedIds;
    const allowed = 'get' in importsById ? undefined : new Set(importsById);
    const imports = new Map<string, Reference>();
    const keys = new Map<t.Node, Reference>();
    const objects: NodePath<t.ObjectExpression>[] = [];
    const classes: NodePath<t.ClassBody>[] = [];
    let directEval = false;
    // Explicit exports take precedence over every star regardless of order.
    const explicit = new Set<string>();
    for (const { node } of body) {
      if (!t.isExportNamedDeclaration(node)) continue;
      if (node.declaration)
        for (const name of Object.keys(
          t.getBindingIdentifiers(node.declaration, false, true),
        ))
          explicit.add(name);
      for (const item of node.specifiers) explicit.add(nameOf(item.exported));
    }
    for (const { node } of body) {
      if (
        !(
          t.isImportDeclaration(node) ||
          t.isExportNamedDeclaration(node) ||
          t.isExportAllDeclaration(node)
        ) ||
        !node.source
      )
        continue;
      const source = node.source.value;
      if (source.startsWith('~keywords-internal/')) continue;
      if (!sources.has(source)) {
        // Native compilers expose the original request and exact resolved
        // target. Rollup-style hosts only expose the set of imported ids.
        if ('get' in importsById) sources.set(source, importsById.get(source));
        else {
          const target =
            importsById.length === 1
              ? importsById[0]
              : await resolve?.(source, id);
          sources.set(
            source,
            target && allowed?.has(target) ? target : undefined,
          );
        }
      }
      const target = sources.get(source);
      if (!target) continue;
      if (t.isExportAllDeclaration(node)) {
        stars.add(target);
        continue;
      }
      for (const item of node.specifiers) {
        if (t.isExportSpecifier(item)) {
          exports.set(nameOf(item.exported), {
            target,
            name: nameOf(item.local),
          });
        } else if (
          t.isImportDefaultSpecifier(item) ||
          t.isImportSpecifier(item)
        ) {
          imports.set(item.local.name, {
            target,
            name: t.isImportSpecifier(item) ? nameOf(item.imported) : 'default',
          });
        } else if (t.isImportNamespaceSpecifier(item)) {
          for (const ref of program.scope.getBinding(item.local.name)
            ?.referencePaths ?? []) {
            const member = ref.parentPath;
            if (!member?.isMemberExpression() || ref.key !== 'object') continue;
            const prop = member.node.property;
            const name = member.node.computed
              ? staticString(prop)
              : t.isIdentifier(prop)
                ? prop.name
                : undefined;
            if (name !== undefined) keys.set(member.node, { target, name });
          }
        }
      }
    }
    for (const [name, key] of imports) {
      for (const ref of program.scope.getBinding(name)?.referencePaths ?? [])
        keys.set(ref.node, key);
    }
    if (!keys.size) return { exports, stars, explicit };
    collectLocalExports(program, keys, (name, key) => exports.set(name, key));
    program.traverse({
      ObjectExpression(path) {
        objects.push(path);
      },
      ClassBody(path) {
        classes.push(path);
      },
      CallExpression(path) {
        if (
          t.isIdentifier(path.node.callee, { name: 'eval' }) &&
          !path.scope.getBinding('eval')
        )
          directEval = true;
      },
    });
    const graph = collectObjectPropertyChecks(
      objects,
      classes,
      keys,
      staticString,
      id,
      directEval,
    );
    return { exports, stars, explicit, graph };
  } catch (error) {
    throw sourceError(error, id);
  }
};

// Follow actual host edges rather than guessing physical paths or treating
// all imports with the same spelling as the same keyword.
export const checkForwardedProperties = async (
  plan: KeywordAllocation,
  roots: ReadonlyMap<string, Forwarded>,
  info: (id: string) => ForwardedModule | null,
  resolve?: Resolve,
) => {
  const bindings = new Map<string, Map<string, ObjectKeyword>>();
  const pending = new Set<string>();
  const changed = new Set<string>();

  const publish = (id: string, name: string, key: ObjectKeyword) => {
    let names = bindings.get(id);
    if (!names) {
      names = new Map();
      bindings.set(id, names);
    }
    if (names.has(name)) return;
    names.set(name, key);
    changed.add(id);
  };

  for (const [id, entries] of roots)
    for (const [name, key] of entries) publish(id, name, key);

  const links = new Map<string, Links | undefined>();

  const lookup = ({ target, name }: Reference) =>
    bindings.get(target)?.get(name);

  while (changed.size || pending.size) {
    for (const source of changed)
      for (const importer of info(source)?.importers ?? [])
        pending.add(importer);
    changed.clear();
    const next = pending.values().next();
    if (next.done) break;
    const id = next.value;
    pending.delete(id);
    if (!links.has(id)) {
      const module = info(id);
      links.set(id, module ? await readLinks(id, module, resolve) : undefined);
    }
    const link = links.get(id);
    if (!link) continue;
    for (const [name, ref] of link.exports) {
      const key = lookup(ref);
      if (key) publish(id, name, key);
    }
    for (const target of link.stars) {
      for (const [name, key] of bindings.get(target) ?? [])
        if (name !== 'default' && !link.explicit.has(name))
          publish(id, name, key);
    }
  }

  for (const [id, link] of links) {
    const graph = link?.graph;
    if (!graph) continue;
    const objects = graph.objects.map((object) => ({
      ...object,
      keywords: object.keywords.flatMap((ref) => lookup(ref) ?? []),
    }));
    if (objects.some((object) => object.keywords.length))
      plan.setObjectChecks(`\0forwarded:${id}`, { file: graph.file, objects });
  }
};
